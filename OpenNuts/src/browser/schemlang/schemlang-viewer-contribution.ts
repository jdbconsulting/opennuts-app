/**
 * Pairing controller for the SchemLang editor <-> schematic viewer
 * relationship. Exact mirror of OpenNutsViewerPairContribution; see that
 * file for the high-level invariants. Duplicating the controller (rather
 * than extracting a shared base class) keeps each language's lifecycle
 * fully independent: changes in OpenNuts pairing semantics never leak
 * into SchemLang and vice versa.
 */

import { injectable, inject, interfaces } from '@theia/core/shared/inversify';
import {
    Command, CommandContribution, CommandRegistry,
    MenuContribution, MenuModelRegistry,
} from '@theia/core/lib/common';
import URI from '@theia/core/lib/common/uri';
import {
    ApplicationShell,
    FrontendApplication,
    FrontendApplicationContribution,
    WidgetFactory,
    WidgetManager,
    CommonMenus,
    KeybindingContribution,
    KeybindingRegistry,
} from '@theia/core/lib/browser';
import { Widget } from '@theia/core/shared/@lumino/widgets';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';

import {
    SchemlangViewerWidget,
    SchemlangViewerOptions,
    SCHEMLANG_VIEWER_FACTORY_ID,
} from './schemlang-viewer-widget';
import { SCHEMLANG_LANGUAGE_ID } from './schemlang-language-contribution';

export const SchemlangViewerCommands = {
    SHOW: <Command>{
        id:       'schemlang.viewer.show',
        label:    'SchemLang: Show Schematic Viewer for Active File',
        category: 'SchemLang',
    },
    RELOAD: <Command>{
        id:       'schemlang.viewer.reload',
        label:    'SchemLang: Reload Schematic Viewer From Active Editor',
        category: 'SchemLang',
    },
};

// ===================================================================
// WidgetFactory: creates one viewer per URI via a child container so
// that ``SchemlangViewerOptions`` is injectable inside the widget.
// ===================================================================
export function createSchemlangViewerFactory(ctx: interfaces.Context): WidgetFactory {
    return {
        id: SCHEMLANG_VIEWER_FACTORY_ID,
        createWidget: (options: SchemlangViewerOptions): Widget => {
            if (!options || !options.uri) {
                throw new Error('SchemLang viewer factory requires { uri } options');
            }
            const child = ctx.container.createChild();
            child.bind(SchemlangViewerOptions).toConstantValue(options);
            child.bind(SchemlangViewerWidget).toSelf().inSingletonScope();
            return child.get(SchemlangViewerWidget);
        },
    };
}

// ===================================================================
// Pair controller.
// ===================================================================

interface Pair {
    uri:      string;
    editor?:  EditorWidget;
    viewer?:  SchemlangViewerWidget;
    closing?: boolean;
    cleanup?: { dispose(): void }[];
}

@injectable()
export class SchemlangViewerPairContribution implements
    FrontendApplicationContribution,
    CommandContribution,
    MenuContribution,
    KeybindingContribution {

    @inject(EditorManager)    protected readonly editorManager!: EditorManager;
    @inject(WidgetManager)    protected readonly widgetManager!: WidgetManager;
    @inject(ApplicationShell) protected readonly shell!: ApplicationShell;

    protected readonly pairs = new Map<string, Pair>();

    onStart(_app: FrontendApplication): void {
        for (const editor of this.editorManager.all) {
            if (this.isSchemlang(editor)) void this.adoptEditor(editor);
        }
        for (const w of this.widgetManager.getWidgets(SCHEMLANG_VIEWER_FACTORY_ID)) {
            this.adoptViewer(w as SchemlangViewerWidget);
        }
        this.editorManager.onCreated(editor => {
            if (this.isSchemlang(editor)) void this.adoptEditor(editor);
        });
        this.widgetManager.onDidCreateWidget(e => {
            if (e.factoryId === SCHEMLANG_VIEWER_FACTORY_ID) {
                void this.adoptViewer(e.widget as SchemlangViewerWidget);
            }
        });
    }

    protected async adoptEditor(editor: EditorWidget): Promise<void> {
        const uri = editor.editor.uri.toString();
        const pair = this.pairFor(uri);
        if (pair.editor && pair.editor !== editor) {
            this.detachEditor(pair, pair.editor);
        }
        pair.editor = editor;
        this.attachEditorWatcher(pair, editor);

        if (!pair.viewer) {
            const viewer = await this.widgetManager.getOrCreateWidget<SchemlangViewerWidget>(
                SCHEMLANG_VIEWER_FACTORY_ID, { uri });
            if (pair.viewer !== viewer) {
                pair.viewer = viewer;
                this.attachViewerWatcher(pair, viewer);
            }
        }

        await this.ensureLayout(pair);
    }

    protected async adoptViewer(viewer: SchemlangViewerWidget): Promise<void> {
        const uri = viewer.fileUri;
        const pair = this.pairFor(uri);
        if (pair.viewer && pair.viewer !== viewer) {
            this.detachViewer(pair, pair.viewer);
        }
        pair.viewer = viewer;
        this.attachViewerWatcher(pair, viewer);

        if (!pair.editor) {
            try {
                const editor = await this.editorManager.getOrCreateByUri(new URI(uri));
                pair.editor = editor;
                this.attachEditorWatcher(pair, editor);
                await this.editorManager.open(new URI(uri), { mode: 'open' });
            } catch (err) {
                console.warn('SchemLang pair: failed to open editor for ' + uri, err);
                if (!viewer.isDisposed) viewer.dispose();
                this.pairs.delete(uri);
                return;
            }
        }

        await this.ensureLayout(pair);
    }

    protected async ensureLayout(pair: Pair): Promise<void> {
        const { editor, viewer } = pair;
        if (!editor || !viewer) return;
        if (viewer.isAttached || viewer.isDisposed || editor.isDisposed) return;

        // Wait for the editor to actually attach before docking the
        // viewer next to it -- see OpenNuts pairing for the rationale.
        const maxFrames = 60;
        let frames = 0;
        while (!editor.isAttached && !editor.isDisposed
               && !viewer.isAttached && !viewer.isDisposed
               && frames < maxFrames) {
            await new Promise<void>(r => requestAnimationFrame(() => r()));
            ++frames;
        }
        if (viewer.isAttached || viewer.isDisposed || editor.isDisposed) return;

        try {
            await this.shell.addWidget(viewer, {
                ref:  editor,
                area: 'main',
                mode: 'split-right',
            });
        } catch (err) {
            if (!viewer.isAttached && !viewer.isDisposed) {
                try {
                    await this.shell.addWidget(viewer, { area: 'main', mode: 'split-right' });
                } catch (innerErr) {
                    console.warn('SchemLang pair: could not dock viewer', innerErr);
                }
            }
            void err;
        }
    }

    // ---------------------------------------------------------------
    // Disposal pairing.
    // ---------------------------------------------------------------
    protected attachEditorWatcher(pair: Pair, editor: EditorWidget): void {
        pair.cleanup = pair.cleanup ?? [];
        if (!editor.isDisposed) {
            pair.cleanup.push(editor.onDidDispose(() => this.onEditorDisposed(pair)));
        }
    }
    protected attachViewerWatcher(pair: Pair, viewer: SchemlangViewerWidget): void {
        pair.cleanup = pair.cleanup ?? [];
        if (!viewer.isDisposed) {
            pair.cleanup.push(viewer.onDidDispose(() => this.onViewerDisposed(pair)));
        }
    }

    protected onEditorDisposed(pair: Pair): void {
        if (pair.closing) return;
        pair.closing = true;
        const v = pair.viewer;
        this.cleanup(pair);
        this.pairs.delete(pair.uri);
        if (v && !v.isDisposed) v.dispose();
    }
    protected onViewerDisposed(pair: Pair): void {
        if (pair.closing) return;
        pair.closing = true;
        const e = pair.editor;
        this.cleanup(pair);
        this.pairs.delete(pair.uri);
        if (e && !e.isDisposed) {
            e.close();
            const editor = e;
            const uri = pair.uri;
            setTimeout(() => {
                if (!editor.isDisposed && editor.isAttached) {
                    void this.adoptEditor(editor).catch(() => {
                        // Best-effort recovery.
                    });
                }
                void uri;
            }, 0);
        }
    }

    protected cleanup(pair: Pair): void {
        for (const d of pair.cleanup ?? []) {
            try { d.dispose(); } catch { /* ignore */ }
        }
        pair.cleanup = [];
    }

    protected detachEditor(_pair: Pair, _editor: EditorWidget): void {
        void _editor;
        void _pair;
    }
    protected detachViewer(_pair: Pair, _viewer: SchemlangViewerWidget): void {
        void _viewer;
        void _pair;
    }

    // ---------------------------------------------------------------
    // Commands / menus / keybindings.
    // ---------------------------------------------------------------
    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand(SchemlangViewerCommands.SHOW, {
            execute: () => this.showForActiveEditor(),
            isEnabled: () => this.activeSchemlangEditor() !== undefined,
        });
        registry.registerCommand(SchemlangViewerCommands.RELOAD, {
            execute: () => this.viewerForActiveEditor()?.forceRebuild(),
            isEnabled: () => this.viewerForActiveEditor() !== undefined,
        });
    }
    registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(CommonMenus.VIEW_VIEWS, {
            commandId: SchemlangViewerCommands.SHOW.id,
            label:     'SchemLang Schematic Viewer',
        });
    }
    registerKeybindings(keybindings: KeybindingRegistry): void {
        keybindings.registerKeybinding({
            command: SchemlangViewerCommands.SHOW.id,
            keybinding: 'ctrlcmd+alt+s',
        });
    }

    // ---------------------------------------------------------------
    // Helpers.
    // ---------------------------------------------------------------
    protected pairFor(uri: string): Pair {
        let pair = this.pairs.get(uri);
        if (!pair) {
            pair = { uri };
            this.pairs.set(uri, pair);
        }
        return pair;
    }

    protected isSchemlang(editor: EditorWidget): boolean {
        const uri = editor.editor.uri?.toString() ?? '';
        if (uri.endsWith('.schemlang')) return true;
        return editor.editor.document.languageId === SCHEMLANG_LANGUAGE_ID;
    }

    protected activeSchemlangEditor(): EditorWidget | undefined {
        const active = this.editorManager.activeEditor ?? this.editorManager.currentEditor;
        return active && this.isSchemlang(active) ? active : undefined;
    }

    protected viewerForActiveEditor(): SchemlangViewerWidget | undefined {
        const editor = this.activeSchemlangEditor();
        if (!editor) return undefined;
        const pair = this.pairs.get(editor.editor.uri.toString());
        return pair?.viewer;
    }

    protected async showForActiveEditor(): Promise<void> {
        const editor = this.activeSchemlangEditor();
        if (!editor) return;
        await this.adoptEditor(editor);
        const viewer = this.pairs.get(editor.editor.uri.toString())?.viewer;
        if (viewer) await this.shell.activateWidget(viewer.id);
    }
}
