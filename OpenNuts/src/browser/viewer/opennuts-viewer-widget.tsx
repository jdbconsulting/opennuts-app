/**
 * The OpenNuts 3D viewer widget.
 *
 * Each instance is bound to a *single* .opennuts file URI: the widget is
 * created via the WidgetFactory with ``{ uri }`` options. Once bound the
 * widget exclusively watches that URI's editor (regardless of which
 * editor currently has focus), tessellates its source on every edit, and
 * renders the resulting triangle meshes with the WebGLViewer.
 *
 * Lifecycle pairing with the editor is enforced by
 * OpenNutsViewerPairContribution -- this widget just disposes cleanly if
 * its paired editor disappears.
 */

import * as React from '@theia/core/shared/react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget, Message } from '@theia/core/lib/browser';
import { Widget } from '@theia/core/shared/@lumino/widgets';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { ILogger } from '@theia/core/lib/common/logger';
import URI from '@theia/core/lib/common/uri';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { MonacoEditor } from '@theia/monaco/lib/browser/monaco-editor';

import { GmkService } from '../kernel/gmk-service';
import { GmkDiagnostic, MeshResult } from '../../common/gmk-protocol';
import { WebGLViewer } from './webgl-renderer';

/** Factory id used to register / look up viewer widgets via WidgetManager. */
export const OPENNUTS_VIEWER_FACTORY_ID = 'opennuts-viewer';

/** Options consumed by the WidgetFactory. */
export interface OpenNutsViewerOptions {
    /** Stringified URI of the .opennuts file this viewer renders. */
    readonly uri: string;
}

/** Inversify binding key for the per-widget options. */
export const OpenNutsViewerOptions = Symbol('OpenNutsViewerOptions');

interface ViewerState {
    diagnostics: GmkDiagnostic[];
    bodyCount:   number;
    triangleCount: number;
    status: 'loading' | 'building' | 'ready' | 'error' | 'no-editor';
    statusDetail?: string;
}

@injectable()
export class OpenNutsViewerWidget extends ReactWidget {

    static readonly FACTORY_ID = OPENNUTS_VIEWER_FACTORY_ID;

    @inject(OpenNutsViewerOptions) protected readonly options!: OpenNutsViewerOptions;
    @inject(GmkService)            protected readonly gmk!: GmkService;
    @inject(EditorManager)         protected readonly editorManager!: EditorManager;
    @inject(ILogger)               protected readonly logger!: ILogger;

    protected viewer?: WebGLViewer;
    protected canvasNode: HTMLCanvasElement | null = null;
    protected editor?: EditorWidget;
    protected editorSubscriptions = new DisposableCollection();
    protected rebuildTimer?: ReturnType<typeof setTimeout>;
    protected rebuildToken = 0;
    protected state: ViewerState = {
        diagnostics: [],
        bodyCount: 0,
        triangleCount: 0,
        status: 'no-editor',
    };
    protected disposables = new DisposableCollection();

    @postConstruct()
    protected init(): void {
        const uri = this.options.uri;
        const name = this.deriveName(uri);
        // Widget id must be stable for layout state restoration. The
        // WidgetManager uses (factoryId, JSON.stringify(options)) to key
        // widgets, so we just need a unique DOM id here.
        this.id = `${OPENNUTS_VIEWER_FACTORY_ID}:${uri}`;
        this.title.label   = `${name} \u00b7 3D`;
        this.title.caption = `OpenNuts 3D viewer for ${uri}`;
        this.title.iconClass = 'codicon codicon-symbol-shape';
        this.title.closable  = true;
        this.addClass('opennuts-viewer');

        this.bindToEditor();
    }

    /** The .opennuts URI this viewer is bound to. */
    get fileUri(): string { return this.options.uri; }

    override dispose(): void {
        this.disposables.dispose();
        this.editorSubscriptions.dispose();
        if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
        if (this.viewer) { this.viewer.dispose(); this.viewer = undefined; }
        super.dispose();
    }

    // ===============================================================
    // Lifecycle.
    // ===============================================================
    // Note: we do NOT spin up the WebGLViewer from onAfterAttach because
    // ReactWidget uses React 18's concurrent renderer; the canvas DOM
    // node isn't necessarily committed by the time onAfterAttach fires.
    // Instead the WebGLViewer is created when React's callback ref runs
    // (see mountCanvas below), which is guaranteed to be called with a
    // real DOM node.

    protected override onResize(msg: Widget.ResizeMessage): void {
        super.onResize(msg);
        if (this.viewer) this.viewer.resize();
    }

    protected override onAfterShow(msg: Message): void {
        super.onAfterShow(msg);
        if (this.viewer) {
            this.viewer.resize();
            this.viewer.markDirty();
        }
    }

    // ===============================================================
    // React rendering.
    // ===============================================================
    protected render(): React.ReactNode {
        return (
            <div className="opennuts-viewer-root">
                <div className="opennuts-viewer-toolbar">
                    <button
                        className="theia-button secondary"
                        onClick={() => this.frame()}
                        title="Re-fit the camera to the current scene">
                        Frame
                    </button>
                    <button
                        className="theia-button secondary"
                        onClick={() => this.forceRebuild()}
                        title="Force a rebuild from the editor's source">
                        Reload
                    </button>
                    <span className="opennuts-viewer-status">{this.statusText()}</span>
                </div>
                <div className="opennuts-viewer-canvas-host">
                    <canvas
                        ref={this.mountCanvas}
                        onPointerDown={this.onPointerDown}
                        onPointerMove={this.onPointerMove}
                        onPointerUp={this.onPointerUp}
                        onPointerCancel={this.onPointerUp}
                        onWheel={this.onWheel}
                        onContextMenu={(e) => e.preventDefault()}
                    />
                    {this.shouldShowOverlay() && (
                        <div className="opennuts-viewer-overlay">{this.overlayText()}</div>
                    )}
                </div>
                {this.state.diagnostics.length > 0 && (
                    <div className="opennuts-viewer-diags">
                        {this.state.diagnostics.slice(0, 5).map((d, i) => (
                            <div key={i} className={`opennuts-diag opennuts-diag-${d.severity}`}>
                                <strong>{d.severity}</strong>
                                <span className="opennuts-diag-pos">{d.line}:{d.column}</span>
                                <span>{d.message}</span>
                            </div>
                        ))}
                        {this.state.diagnostics.length > 5 && (
                            <div className="opennuts-diag opennuts-diag-info">
                                ... and {this.state.diagnostics.length - 5} more
                            </div>
                        )}
                    </div>
                )}
            </div>
        );
    }

    protected statusText(): string {
        const { bodyCount, triangleCount, status, statusDetail } = this.state;
        if (status === 'error')     return `error: ${statusDetail ?? 'unknown'}`;
        if (status === 'loading')   return 'loading kernel...';
        if (status === 'building')  return 'tessellating...';
        if (status === 'no-editor') return 'waiting for editor';
        return `${bodyCount} bod${bodyCount === 1 ? 'y' : 'ies'}, ${triangleCount} triangles`;
    }
    protected shouldShowOverlay(): boolean {
        return this.state.status === 'loading'
            || this.state.status === 'no-editor'
            || this.state.status === 'error';
    }
    protected overlayText(): string {
        switch (this.state.status) {
            case 'no-editor': return `Waiting for editor for ${this.deriveName(this.options.uri)}...`;
            case 'loading':   return 'Loading the GMK WASM kernel...';
            case 'error':     return this.state.statusDetail ?? 'Something went wrong.';
            default:          return '';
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
    // Camera interaction.
    // ===============================================================
    protected pointerActive: { id: number; mode: 'rotate' | 'pan'; lastX: number; lastY: number } | null = null;

    protected onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!this.viewer) return;
        const isPan = e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey);
        this.pointerActive = {
            id:    e.pointerId,
            mode:  isPan ? 'pan' : 'rotate',
            lastX: e.clientX,
            lastY: e.clientY,
        };
        (e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
    };

    protected onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!this.viewer || !this.pointerActive || e.pointerId !== this.pointerActive.id) return;
        const dx = e.clientX - this.pointerActive.lastX;
        const dy = e.clientY - this.pointerActive.lastY;
        this.pointerActive.lastX = e.clientX;
        this.pointerActive.lastY = e.clientY;
        if (this.pointerActive.mode === 'rotate') this.viewer.rotate(dx, dy);
        else this.viewer.pan(dx, dy);
    };

    protected onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (this.pointerActive && e.pointerId === this.pointerActive.id) {
            (e.currentTarget as HTMLCanvasElement).releasePointerCapture(e.pointerId);
            this.pointerActive = null;
        }
    };

    protected onWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
        if (!this.viewer) return;
        e.preventDefault();
        this.viewer.zoom(e.deltaY);
    };

    /** Re-frame the orbit camera around the loaded scene. */
    frame(): void {
        if (!this.viewer) return;
        this.viewer.frameAll();
        this.viewer.markDirty();
    }

    /** Force a tessellation pass even if the source hasn't changed. */
    forceRebuild(): void { void this.rebuild(true); }

    // ===============================================================
    // Editor binding.
    // ===============================================================

    /**
     * React callback ref. Fires when the canvas element is committed to
     * the DOM (or removed). This is the only safe place to construct
     * the WebGLViewer because ReactWidget uses React 18's concurrent
     * renderer; onAfterAttach is not synchronized with React's commit.
     */
    protected mountCanvas = (canvas: HTMLCanvasElement | null): void => {
        if (canvas && canvas !== this.canvasNode) {
            this.canvasNode = canvas;
            if (this.viewer) {
                // Defensive: tear down any stale viewer attached to an
                // older canvas node before rebuilding.
                this.viewer.dispose();
                this.viewer = undefined;
            }
            try {
                this.viewer = new WebGLViewer(canvas);
                // Run an initial size sync; the RAF loop will pick up
                // any later layout-driven size changes.
                this.viewer.resize();
                void this.rebuild(true);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                this.setState({ status: 'error', statusDetail: message });
            }
        } else if (!canvas && this.canvasNode) {
            // React unmounted our canvas (the widget is being torn down
            // or re-rendered without it). Drop the WebGL state.
            this.canvasNode = null;
            if (this.viewer) {
                this.viewer.dispose();
                this.viewer = undefined;
            }
        }
    };

    /**
     * Locate the editor matching ``options.uri``, subscribe to its
     * model changes, and (re)trigger an initial rebuild. If the editor
     * isn't open yet, we wait via EditorManager.onCreated.
     */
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
        void this.rebuild();
    }

    protected detachEditor(): void {
        this.editorSubscriptions.dispose();
        this.editorSubscriptions = new DisposableCollection();
        this.editor = undefined;
        // Keep the previous mesh visible so the user can still navigate
        // the scene. Only the status string updates.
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
        if (!this.gmk.state.ready) this.setState({ status: 'loading' });
        else                       this.setState({ status: 'building' });

        try {
            const { bodies, diagnostics } = await this.gmk.evalAndTessellate(source);
            if (myToken !== this.rebuildToken) return;
            const meshes = bodies.map(b => ({ name: b.name, mesh: b.mesh }));
            if (this.viewer) this.viewer.setMeshes(meshes);
            const triangleCount = meshes.reduce((sum, m) => sum + (m.mesh.triangles.length / 3), 0);
            this.setState({
                diagnostics,
                bodyCount: bodies.length,
                triangleCount,
                status: 'ready',
            });
        } catch (err) {
            if (myToken !== this.rebuildToken) return;
            const message = err instanceof Error ? err.message : String(err);
            this.setState({ status: 'error', statusDetail: message, diagnostics: [] });
            this.logger.warn('OpenNuts viewer rebuild failed', err as Error);
        }
    }

    protected lastBuiltSource?: string;

    protected setState(patch: Partial<ViewerState>): void {
        this.state = { ...this.state, ...patch };
        this.update();
    }

    // ===============================================================
    // Helpers for the contribution.
    // ===============================================================
    static placeholderMesh(): MeshResult {
        return { positions: [], normals: [], triangles: [], vertex_count: 0 };
    }
}
