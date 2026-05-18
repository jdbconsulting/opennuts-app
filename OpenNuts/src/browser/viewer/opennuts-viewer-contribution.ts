/**
 * Pairing controller for the OpenNuts editor <-> 3D viewer relationship.
 *
 * Invariants (per .opennuts file URI):
 *
 *   1. When an .opennuts editor opens, a viewer with the same URI is
 *      created (if missing) and docked to its immediate right. The
 *      editor keeps focus.
 *   2. When a viewer is created (including layout-restored at startup),
 *      its paired editor is opened. The viewer never lives without an
 *      editor.
 *   3. When either widget is disposed, the other follows. We treat
 *      editor disposal as the source of truth (hard-dispose the viewer)
 *      and viewer disposal as a "user wants this file gone" intent
 *      (soft-close the editor so save dialogs etc. still work).
 *
 * In addition the contribution registers user-facing commands /
 * menus / keybindings for manually summoning a viewer for the active
 * editor.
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
    OpenNutsViewerWidget,
    OpenNutsViewerOptions,
    OPENNUTS_VIEWER_FACTORY_ID,
} from './opennuts-viewer-widget';
import { OPENNUTS_LANGUAGE_ID } from '../language/opennuts-language-contribution';

export const OpenNutsViewerCommands = {
    SHOW: <Command>{
        id:       'opennuts.viewer.show',
        label:    'OpenNuts: Show 3D Viewer for Active File',
        category: 'OpenNuts',
    },
    FRAME: <Command>{
        id:       'opennuts.viewer.frame',
        label:    'OpenNuts: Frame Scene in Viewer',
        category: 'OpenNuts',
    },
    RELOAD: <Command>{
        id:       'opennuts.viewer.reload',
        label:    'OpenNuts: Reload Viewer From Active Editor',
        category: 'OpenNuts',
    },
};

// ===================================================================
// WidgetFactory: creates one viewer per URI via a child container so
// that ``OpenNutsViewerOptions`` is injectable inside the widget.
//
// The factory is registered as a ``toDynamicValue`` binding (see
// OpenNuts-frontend-module.ts) rather than a class, because inversify
// does not bind ``Container`` as an injectable service by default.
// ``toDynamicValue`` hands us the inversify context directly, which is
// what Theia's own per-options factories do (terminal, problems,
// preferences -- see node_modules/@theia/terminal/.../terminal-
// frontend-module.ts for the canonical example).
// ===================================================================
export function createOpenNutsViewerFactory(ctx: interfaces.Context): WidgetFactory {
    return {
        id: OPENNUTS_VIEWER_FACTORY_ID,
        createWidget: (options: OpenNutsViewerOptions): Widget => {
            if (!options || !options.uri) {
                throw new Error('OpenNuts viewer factory requires { uri } options');
            }
            const child = ctx.container.createChild();
            child.bind(OpenNutsViewerOptions).toConstantValue(options);
            child.bind(OpenNutsViewerWidget).toSelf().inSingletonScope();
            return child.get(OpenNutsViewerWidget);
        },
    };
}

// ===================================================================
// Pair controller.
// ===================================================================

interface Pair {
    uri:      string;
    editor?:  EditorWidget;
    viewer?:  OpenNutsViewerWidget;
    /** Set while one widget's disposal is propagating to its partner. */
    closing?: boolean;
    /** Per-widget unsubscribers, cleared on dispose. */
    cleanup?: { dispose(): void }[];
}

@injectable()
export class OpenNutsViewerPairContribution implements
    FrontendApplicationContribution,
    CommandContribution,
    MenuContribution,
    KeybindingContribution {

    @inject(EditorManager)    protected readonly editorManager!: EditorManager;
    @inject(WidgetManager)    protected readonly widgetManager!: WidgetManager;
    @inject(ApplicationShell) protected readonly shell!: ApplicationShell;

    protected readonly pairs = new Map<string, Pair>();

    // ---------------------------------------------------------------
    // Lifecycle entry points.
    // ---------------------------------------------------------------
    onStart(_app: FrontendApplication): void {
        // 1. Pick up any editors / viewers that already exist (this
        //    handles the layout-restore case where Theia recreated
        //    widgets before our onStart fired).
        for (const editor of this.editorManager.all) {
            if (this.isOpenNuts(editor)) void this.adoptEditor(editor);
        }
        for (const w of this.widgetManager.getWidgets(OPENNUTS_VIEWER_FACTORY_ID)) {
            this.adoptViewer(w as OpenNutsViewerWidget);
        }

        // 2. React to future widget creations.
        this.editorManager.onCreated(editor => {
            if (this.isOpenNuts(editor)) void this.adoptEditor(editor);
        });
        this.widgetManager.onDidCreateWidget(e => {
            if (e.factoryId === OPENNUTS_VIEWER_FACTORY_ID) {
                void this.adoptViewer(e.widget as OpenNutsViewerWidget);
            }
        });
    }

    // ---------------------------------------------------------------
    // Adoption.
    // ---------------------------------------------------------------

    /** Called when a fresh .opennuts editor exists. Ensures viewer + pairing. */
    protected async adoptEditor(editor: EditorWidget): Promise<void> {
        const uri = editor.editor.uri.toString();
        const pair = this.pairFor(uri);
        if (pair.editor && pair.editor !== editor) {
            // An old editor for the same URI is being replaced.
            this.detachEditor(pair, pair.editor);
        }
        pair.editor = editor;
        this.attachEditorWatcher(pair, editor);

        if (!pair.viewer) {
            const viewer = await this.widgetManager.getOrCreateWidget<OpenNutsViewerWidget>(
                OPENNUTS_VIEWER_FACTORY_ID, { uri });
            // adoptViewer is invoked via onDidCreateWidget if it was a
            // fresh widget; if it was already cached the event won't
            // fire so we register here too.
            if (pair.viewer !== viewer) {
                pair.viewer = viewer;
                this.attachViewerWatcher(pair, viewer);
            }
        }

        await this.ensureLayout(pair);
    }

    /**
     * Called when a viewer widget is created (manually or restored from
     * layout state). Ensures the matching editor is open and paired.
     */
    protected async adoptViewer(viewer: OpenNutsViewerWidget): Promise<void> {
        const uri = viewer.fileUri;
        const pair = this.pairFor(uri);
        if (pair.viewer && pair.viewer !== viewer) {
            // Theia can hand us a fresh viewer instance for the same
            // URI (e.g. after a previous dispose chain). Replace.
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
                // If we can't open the editor (file missing, permission,
                // etc.) tear the viewer down so the invariant holds.
                console.warn('OpenNuts pair: failed to open editor for ' + uri, err);
                if (!viewer.isDisposed) viewer.dispose();
                this.pairs.delete(uri);
                return;
            }
        }

        await this.ensureLayout(pair);
    }

    // ---------------------------------------------------------------
    // Layout.
    // ---------------------------------------------------------------
    protected async ensureLayout(pair: Pair): Promise<void> {
        const { editor, viewer } = pair;
        if (!editor || !viewer) return;
        if (viewer.isAttached || viewer.isDisposed || editor.isDisposed) return;

        // EditorManager.onCreated fires inside WidgetOpenHandler.
        // getOrCreateWidget, before WidgetOpenHandler.doOpen attaches
        // the widget to the shell. Calling addWidget with a still-
        // detached ref makes Lumino's DockLayout throw "Reference
        // widget is not in the layout". Poll on RAF for the editor to
        // land before docking the viewer next to it.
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
            // Editor disappeared in the meantime, or the ref is still
            // unknown to the layout (e.g. layout-state restoration is
            // racing us). Fall back to a free-floating split.
            if (!viewer.isAttached && !viewer.isDisposed) {
                try {
                    await this.shell.addWidget(viewer, { area: 'main', mode: 'split-right' });
                } catch (innerErr) {
                    console.warn('OpenNuts pair: could not dock viewer', innerErr);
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
    protected attachViewerWatcher(pair: Pair, viewer: OpenNutsViewerWidget): void {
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
            // Use the close protocol so the user gets save dialogs.
            e.close();
            // If the user cancelled the close, the editor is still alive.
            // Re-pair on the next tick so a viewer reappears.
            const editor = e;
            const uri = pair.uri;
            setTimeout(() => {
                if (!editor.isDisposed && editor.isAttached) {
                    void this.adoptEditor(editor).catch(() => {
                        // Ignored: best-effort recovery.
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

    protected detachEditor(pair: Pair, _editor: EditorWidget): void {
        // We don't actually drop subscriptions here -- the editor's
        // onDidDispose handler will clean up. Replacing the reference
        // happens in adoptEditor.
        void _editor;
        void pair;
    }
    protected detachViewer(pair: Pair, _viewer: OpenNutsViewerWidget): void {
        void _viewer;
        void pair;
    }

    // ---------------------------------------------------------------
    // Commands / menus / keybindings.
    // ---------------------------------------------------------------
    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand(OpenNutsViewerCommands.SHOW, {
            execute: () => this.showForActiveEditor(),
            isEnabled: () => this.activeOpenNutsEditor() !== undefined,
        });
        registry.registerCommand(OpenNutsViewerCommands.FRAME, {
            execute: () => this.viewerForActiveEditor()?.frame(),
            isEnabled: () => this.viewerForActiveEditor() !== undefined,
        });
        registry.registerCommand(OpenNutsViewerCommands.RELOAD, {
            execute: () => this.viewerForActiveEditor()?.forceRebuild(),
            isEnabled: () => this.viewerForActiveEditor() !== undefined,
        });
    }
    registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(CommonMenus.VIEW_VIEWS, {
            commandId: OpenNutsViewerCommands.SHOW.id,
            label:     'OpenNuts 3D Viewer',
        });
    }
    registerKeybindings(keybindings: KeybindingRegistry): void {
        keybindings.registerKeybinding({
            command: OpenNutsViewerCommands.SHOW.id,
            keybinding: 'ctrlcmd+alt+v',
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

    protected isOpenNuts(editor: EditorWidget): boolean {
        const uri = editor.editor.uri?.toString() ?? '';
        if (uri.endsWith('.opennuts')) return true;
        return editor.editor.document.languageId === OPENNUTS_LANGUAGE_ID;
    }

    protected activeOpenNutsEditor(): EditorWidget | undefined {
        const active = this.editorManager.activeEditor ?? this.editorManager.currentEditor;
        return active && this.isOpenNuts(active) ? active : undefined;
    }

    protected viewerForActiveEditor(): OpenNutsViewerWidget | undefined {
        const editor = this.activeOpenNutsEditor();
        if (!editor) return undefined;
        const pair = this.pairs.get(editor.editor.uri.toString());
        return pair?.viewer;
    }

    protected async showForActiveEditor(): Promise<void> {
        const editor = this.activeOpenNutsEditor();
        if (!editor) return;
        await this.adoptEditor(editor);
        const viewer = this.pairs.get(editor.editor.uri.toString())?.viewer;
        if (viewer) await this.shell.activateWidget(viewer.id);
    }
}
