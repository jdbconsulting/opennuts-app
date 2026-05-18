/**
 * The SchemLang schematic viewer widget.
 *
 * Each instance is bound to a *single* .schemlang file URI: the widget
 * is created via the WidgetFactory with ``{ uri }`` options. Once bound
 * the widget exclusively watches that URI's editor (regardless of which
 * editor currently has focus), tokenizes its source on every edit, and
 * renders the resulting SchematicModel as vector art via
 * ``SchematicRenderer``.
 *
 * Lifecycle pairing with the editor is enforced by
 * SchemlangViewerPairContribution -- this widget just disposes cleanly
 * if its paired editor disappears.
 */

import * as React from '@theia/core/shared/react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { ILogger } from '@theia/core/lib/common/logger';
import URI from '@theia/core/lib/common/uri';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { MonacoEditor } from '@theia/monaco/lib/browser/monaco-editor';

import { SchemlangService } from './schemlang-service';
import {
    SchemlangDiagnostic,
    SchematicModel,
} from '../../common/schemlang-protocol';
import { SchematicRenderer } from './schemlang-schematic-renderer';

/** Factory id used to register / look up viewer widgets via WidgetManager. */
export const SCHEMLANG_VIEWER_FACTORY_ID = 'schemlang-viewer';

/** Options consumed by the WidgetFactory. */
export interface SchemlangViewerOptions {
    readonly uri: string;
}
export const SchemlangViewerOptions = Symbol('SchemlangViewerOptions');

interface ViewerState {
    diagnostics: SchemlangDiagnostic[];
    model:       SchematicModel;
    status:      'loading' | 'building' | 'ready' | 'error' | 'no-editor';
    statusDetail?: string;
    /** Display-only zoom factor for the SVG. */
    zoom:        number;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 1.15;

@injectable()
export class SchemlangViewerWidget extends ReactWidget {

    static readonly FACTORY_ID = SCHEMLANG_VIEWER_FACTORY_ID;

    @inject(SchemlangViewerOptions) protected readonly options!: SchemlangViewerOptions;
    @inject(SchemlangService)       protected readonly schemlang!: SchemlangService;
    @inject(EditorManager)          protected readonly editorManager!: EditorManager;
    @inject(ILogger)                protected readonly logger!: ILogger;

    protected editor?: EditorWidget;
    protected editorSubscriptions = new DisposableCollection();
    protected rebuildTimer?: ReturnType<typeof setTimeout>;
    protected rebuildToken = 0;
    protected lastBuiltSource?: string;
    protected state: ViewerState = {
        diagnostics: [],
        model:       { blocks: [] },
        status:      'no-editor',
        zoom:        1,
    };
    protected disposables = new DisposableCollection();

    @postConstruct()
    protected init(): void {
        const uri = this.options.uri;
        const name = this.deriveName(uri);
        this.id = `${SCHEMLANG_VIEWER_FACTORY_ID}:${uri}`;
        this.title.label   = `${name} \u00b7 Schematic`;
        this.title.caption = `SchemLang schematic viewer for ${uri}`;
        this.title.iconClass = 'codicon codicon-circuit-board';
        this.title.closable  = true;
        this.addClass('schemlang-viewer');

        this.bindToEditor();
    }

    /** The .schemlang URI this viewer is bound to. */
    get fileUri(): string { return this.options.uri; }

    override dispose(): void {
        this.disposables.dispose();
        this.editorSubscriptions.dispose();
        if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
        super.dispose();
    }

    // ===============================================================
    // React rendering.
    // ===============================================================
    protected render(): React.ReactNode {
        return (
            <div className="schemlang-viewer-root">
                <div className="schemlang-viewer-toolbar">
                    <button
                        className="theia-button secondary"
                        onClick={() => this.zoomIn()}
                        title="Zoom in">+</button>
                    <button
                        className="theia-button secondary"
                        onClick={() => this.zoomOut()}
                        title="Zoom out">-</button>
                    <button
                        className="theia-button secondary"
                        onClick={() => this.resetZoom()}
                        title="Reset zoom to 100%">Fit</button>
                    <button
                        className="theia-button secondary"
                        onClick={() => this.forceRebuild()}
                        title="Force a rebuild from the editor's source">Reload</button>
                    <span className="schemlang-viewer-status">{this.statusText()}</span>
                </div>
                <div className="schemlang-viewer-canvas-host"
                     onWheel={this.onWheel}>
                    <SchematicRenderer
                        model={this.state.model}
                        zoom={this.state.zoom}
                        onJumpTo={(line) => this.revealEditorLine(line)}
                    />
                    {this.shouldShowOverlay() && (
                        <div className="schemlang-viewer-overlay">{this.overlayText()}</div>
                    )}
                </div>
                {this.state.diagnostics.length > 0 && (
                    <div className="schemlang-viewer-diags">
                        {this.state.diagnostics.slice(0, 5).map((d, i) => (
                            <div key={i} className={`schemlang-diag schemlang-diag-${this.severityClass(d.severity)}`}>
                                <strong>{this.severityLabel(d.severity)}</strong>
                                <span className="schemlang-diag-pos">{d.line}:{d.column}</span>
                                <span>{d.message}</span>
                            </div>
                        ))}
                        {this.state.diagnostics.length > 5 && (
                            <div className="schemlang-diag schemlang-diag-info">
                                ... and {this.state.diagnostics.length - 5} more
                            </div>
                        )}
                    </div>
                )}
            </div>
        );
    }

    protected statusText(): string {
        const { model, status, statusDetail } = this.state;
        if (status === 'error')     return `error: ${statusDetail ?? 'unknown'}`;
        if (status === 'loading')   return 'loading kernel...';
        if (status === 'building')  return 'tokenizing...';
        if (status === 'no-editor') return 'waiting for editor';
        const blocks = model.blocks.length;
        const lanes = model.blocks.reduce((sum, b) => sum + b.lanes.length, 0);
        return `${blocks} block${blocks === 1 ? '' : 's'}, ${lanes} lane${lanes === 1 ? '' : 's'}`;
    }
    protected shouldShowOverlay(): boolean {
        return this.state.status === 'loading'
            || this.state.status === 'no-editor'
            || this.state.status === 'error';
    }
    protected overlayText(): string {
        switch (this.state.status) {
            case 'no-editor': return `Waiting for editor for ${this.deriveName(this.options.uri)}...`;
            case 'loading':   return 'Loading the SchemLang LSP WASM...';
            case 'error':     return this.state.statusDetail ?? 'Something went wrong.';
            default:          return '';
        }
    }
    protected severityClass(s: SchemlangDiagnostic['severity']): string {
        switch (s) {
            case 1: return 'error';
            case 2: return 'warning';
            case 3: return 'info';
        }
    }
    protected severityLabel(s: SchemlangDiagnostic['severity']): string {
        switch (s) {
            case 1: return 'error';
            case 2: return 'warning';
            case 3: return 'info';
        }
    }

    protected deriveName(uri: string): string {
        if (!uri) return 'untitled';
        try {
            return new URI(uri).path.base || uri;
        } catch {
            const slash = uri.lastIndexOf('/');
            return slash >= 0 ? uri.substring(slash + 1) : uri;
        }
    }

    // ===============================================================
    // Toolbar / wheel handlers.
    // ===============================================================
    zoomIn():  void { this.setZoom(this.state.zoom * ZOOM_STEP); }
    zoomOut(): void { this.setZoom(this.state.zoom / ZOOM_STEP); }
    resetZoom(): void { this.setZoom(1); }
    setZoom(z: number): void {
        const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
        if (Math.abs(clamped - this.state.zoom) < 1e-3) return;
        this.setState({ zoom: clamped });
    }
    protected onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        if (e.deltaY < 0) this.zoomIn(); else this.zoomOut();
    };

    /** Force a tokenize pass even if the source hasn't changed. */
    forceRebuild(): void { void this.rebuild(true); }

    /**
     * Move the editor cursor to ``line`` and reveal it. Called when the
     * user clicks a block title in the schematic.
     */
    revealEditorLine(line: number): void {
        if (!this.editor || this.editor.isDisposed) return;
        const monacoEditor = MonacoEditor.get(this.editor);
        const ctrl = monacoEditor?.getControl();
        if (!ctrl) return;
        ctrl.revealLineInCenter(line);
        ctrl.setPosition({ lineNumber: line, column: 1 });
        ctrl.focus();
    }

    // ===============================================================
    // Editor binding.
    // ===============================================================

    protected bindToEditor(): void {
        const uri = this.options.uri;
        const existing = this.editorManager.all.find(w => w.editor.uri.toString() === uri);
        if (existing) {
            this.attachEditor(existing);
        }
        this.disposables.push(this.editorManager.onCreated(w => {
            if (this.editor) return;
            if (w.editor.uri.toString() === uri) this.attachEditor(w);
        }));
    }

    protected attachEditor(widget: EditorWidget): void {
        if (this.editor === widget) return;
        this.detachEditor();
        this.editor = widget;
        const monacoEditor = MonacoEditor.get(widget);
        const model = monacoEditor?.getControl().getModel() ?? undefined;
        if (model) {
            this.editorSubscriptions.push(model.onDidChangeContent(() => this.scheduleRebuild()));
        } else {
            this.editorSubscriptions.push(widget.editor.onDocumentContentChanged(() => this.scheduleRebuild()));
        }
        if (!widget.isDisposed) {
            this.editorSubscriptions.push(widget.onDidDispose(() => this.detachEditor()));
        }
        void this.rebuild(true);
    }

    protected detachEditor(): void {
        this.editorSubscriptions.dispose();
        this.editorSubscriptions = new DisposableCollection();
        this.editor = undefined;
        // Keep the previous schematic visible so the user can still
        // navigate; only the status string updates.
        this.setState({ status: 'no-editor', statusDetail: undefined });
    }

    // ===============================================================
    // Rebuild pipeline.
    // ===============================================================
    protected scheduleRebuild(): void {
        if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
        this.rebuildTimer = setTimeout(() => {
            this.rebuildTimer = undefined;
            void this.rebuild();
        }, 220);
    }

    protected async rebuild(force = false): Promise<void> {
        if (!this.editor) return;
        const source = this.editor.editor.document.getText();
        if (!force && this.lastBuiltSource === source && this.state.status === 'ready') return;
        this.lastBuiltSource = source;

        const myToken = ++this.rebuildToken;
        if (!this.schemlang.state.ready) this.setState({ status: 'loading' });
        else                              this.setState({ status: 'building' });

        try {
            const filename = this.deriveName(this.options.uri);
            const { model, diagnostics } = await this.schemlang.buildModel(source, filename);
            if (myToken !== this.rebuildToken) return;
            this.setState({
                model,
                diagnostics,
                status: 'ready',
                statusDetail: undefined,
            });
        } catch (err) {
            if (myToken !== this.rebuildToken) return;
            const message = err instanceof Error ? err.message : String(err);
            this.setState({ status: 'error', statusDetail: message, diagnostics: [] });
            this.logger.warn('SchemLang viewer rebuild failed', err as Error);
        }
    }

    protected setState(patch: Partial<ViewerState>): void {
        this.state = { ...this.state, ...patch };
        this.update();
    }
}
