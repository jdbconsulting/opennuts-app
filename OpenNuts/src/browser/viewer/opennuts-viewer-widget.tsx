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
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common';
import URI from '@theia/core/lib/common/uri';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { MonacoEditor } from '@theia/monaco/lib/browser/monaco-editor';

import { GmkService } from '../kernel/gmk-service';
import { GmkDiagnostic, MeshResult } from '../../common/gmk-protocol';
import { GridPilotOptions, PickRectangleMode, ProjectionMode, SelectionEntry, WebGLViewer } from './webgl-renderer';
import {
    buttonFromPointerEvent,
    resolveAction,
    resolveBindings,
    ViewerAction,
    ViewerBindings,
    ViewerModifiers,
} from './viewer-controls';
import {
    readViewerPreferences,
    readAxisPilotPreferences,
    readGridPilotPreferences,
    AxisPilotPreferences,
    GridPilotPreferences,
    VIEWER_BINDINGS_PREF,
    VIEWER_PRESET_PREF,
    AXISPILOT_VISIBLE_PREF,
    AXISPILOT_SIZE_PREF,
    AXISPILOT_SNAP_DRAG_PREF,
    AXISPILOT_FACE_PROJECTION_PREF,
    AXISPILOT_FIT_ON_VIEW_PREF,
    GRIDPILOT_XY_PREF,
    GRIDPILOT_YZ_PREF,
    GRIDPILOT_ZX_PREF,
    GRIDPILOT_BOUNDED_PREF,
} from './viewer-preferences';
import {
    Quat,
    Vec3,
    basisToYawPitchRoll,
    pickClosestOrbit,
    quatConjugate,
    quatIdentity,
    quatRotate,
    vec3Cross,
    vec3Dot,
    vec3Len,
    vec3Normalize,
    vec3Rotate,
} from './cube-math';
import {
    AxisPilot,
    CLICK_ANIM_MS,
    CubeClickEvent,
    SNAP_ANIM_MS,
    StepDir,
    RollDir,
    buildCubeOrientation,
    findClosestPresetWorld,
} from './axispilot';

/** Factory id used to register / look up viewer widgets via WidgetManager. */
export const OPENNUTS_VIEWER_FACTORY_ID = 'opennuts-viewer';

/**
 * Climb the DOM from ``el`` to the nearest activatable AxisPilot
 * menu entry: an action button (``.opennuts-axispilot-menu-item``)
 * or a checkbox row (``.opennuts-axispilot-menu-row``). Returns null
 * if the element is outside the menu or sits in non-interactive
 * scaffolding (the menu container, divider, etc.).
 */
function findAxisPilotItem(el: Element): HTMLElement | null {
    const sel = '.opennuts-axispilot-menu-item, .opennuts-axispilot-menu-row';
    const hit = el.closest(sel);
    return (hit instanceof HTMLElement) ? hit : null;
}

/** Same climb as ``findAxisPilotItem`` but for the GridPilot menu. */
function findGridPilotItem(el: Element): HTMLElement | null {
    const sel = '.opennuts-gridpilot-menu-item, .opennuts-gridpilot-menu-row';
    const hit = el.closest(sel);
    return (hit instanceof HTMLElement) ? hit : null;
}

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
    /** Total selection size shown in the status bar. */
    selectionCount: number;
    status: 'loading' | 'building' | 'ready' | 'error' | 'no-editor';
    statusDetail?: string;
    /** Whether the AxisPilot settings popover is open. */
    axisPilotMenuOpen: boolean;
    /** Active AxisPilot preference snapshot, for the toolbar/menu reads. */
    axisPilotPrefs: AxisPilotPreferences;
    /** Whether the GridPilot settings popover is open. */
    gridPilotMenuOpen: boolean;
    /** Active GridPilot preference snapshot, mirrored to the renderer. */
    gridPilotPrefs: GridPilotPreferences;
    /**
     * Monotonically incremented on every camera change so the
     * bounded-grid label overlay re-renders without us having to
     * stuff transient camera state into ``ViewerState``. The
     * actual label positions are recomputed in ``render`` from
     * ``viewer.projectToScreen``.
     */
    cameraTick: number;
    /**
     * In-progress rectangle-select gesture. Set on the first
     * pointer-move past ``CLICK_SLOP_PX`` while the ``select`` action
     * is active, cleared on pointer-up. ``startX/Y`` and ``curX/Y``
     * are in CSS pixels relative to the canvas-host (which positions
     * the overlay div); ``mode`` derives from the sign of
     * ``curX - startX`` and selects the styling + pick semantics.
     */
    selectRect?: {
        startX: number;
        startY: number;
        curX:   number;
        curY:   number;
        mode:   PickRectangleMode;
    };
}

@injectable()
export class OpenNutsViewerWidget extends ReactWidget {

    static readonly FACTORY_ID = OPENNUTS_VIEWER_FACTORY_ID;

    @inject(OpenNutsViewerOptions) protected readonly options!: OpenNutsViewerOptions;
    @inject(GmkService)            protected readonly gmk!: GmkService;
    @inject(EditorManager)         protected readonly editorManager!: EditorManager;
    @inject(ILogger)               protected readonly logger!: ILogger;
    @inject(PreferenceService)     protected readonly preferences!: PreferenceService;

    protected viewer?: WebGLViewer;
    protected canvasNode: HTMLCanvasElement | null = null;
    protected canvasHost: HTMLDivElement | null = null;
    protected editor?: EditorWidget;
    protected editorSubscriptions = new DisposableCollection();
    protected rebuildTimer?: ReturnType<typeof setTimeout>;
    protected rebuildToken = 0;
    protected state: ViewerState = {
        diagnostics: [],
        bodyCount: 0,
        triangleCount: 0,
        selectionCount: 0,
        status: 'no-editor',
        axisPilotMenuOpen: false,
        axisPilotPrefs: {
            visible: true,
            size: 144,
            snapWhileDragging: true,
            faceClickProjection: 'perspective',
            fitOnViewChange: true,
        },
        gridPilotMenuOpen: false,
        gridPilotPrefs: {
            xyEnabled: false,
            yzEnabled: false,
            zxEnabled: false,
            bounded:   false,
        },
        cameraTick: 0,
    };
    /** The AxisPilot overlay; created on first canvas mount, recreated
     * if the canvas is re-mounted (e.g. widget hidden and re-shown). */
    protected axisPilot?: AxisPilot;
    /** Subscription to ``viewer.onCameraChange`` so the AxisPilot
     * redraws in lockstep with the main view. */
    protected cameraChangeSub?: { dispose(): void };
    /** Cube → world rotation. Re-applied to the AxisPilot every time
     * the user invokes "Set current view as Front / Top / Reset". */
    protected cubeToWorldQuat: Quat = quatIdentity();
    /** Document-level mousedown handler for the AxisPilot settings
     * menu, registered lazily when the menu opens. Closes the menu
     * on a press outside the wrapper, and tracks the press target so
     * the matching mouseup can implement drag-release activation. */
    protected axisPilotMenuDocClickHandler: ((e: MouseEvent) => void) | null = null;
    /** Document-level mouseup handler installed alongside the
     * mousedown handler above. Synthesises a click on the menu item
     * under the cursor when the user dragged from somewhere else
     * (button or another row) and released over a fresh item --
     * matches the Windows / Theia menu-bar feel where you can press
     * the menu trigger and slide down onto an item. */
    protected axisPilotMenuDocUpHandler: ((e: MouseEvent) => void) | null = null;
    /** The menu-item DOM element (action button or label-row) under
     * the most recent mousedown anywhere in the document, or null
     * if the press was outside any menu item. The mouseup handler
     * compares to this so it only synthesises a click when press and
     * release happened on different items (otherwise the native
     * click suffices and we'd double-fire actions). */
    protected axisPilotMenuPressedItem: HTMLElement | null = null;
    /** GridPilot menu close-on-outside-click handler (capture). */
    protected gridPilotMenuDocClickHandler: ((e: MouseEvent) => void) | null = null;
    /** GridPilot menu drag-release activation handler (capture). */
    protected gridPilotMenuDocUpHandler:    ((e: MouseEvent) => void) | null = null;
    /** Item under the most recent press inside the GridPilot menu. */
    protected gridPilotMenuPressedItem: HTMLElement | null = null;
    /** Forces a re-render of the bounded-grid label overlay whenever
     * the camera moves. ``cameraTick`` in state is incremented here. */
    protected gridLabelCameraSub?: { dispose(): void };
    /**
     * Authoritative selection list mirrored to the renderer via
     * ``viewer.setSelection``. Entries are keyed by ``bodyIdx:faceIdx``
     * (with ``-1`` for whole-body selections) in ``selectionKeys`` so
     * Ctrl/Shift modifiers can decide membership in O(1).
     */
    protected selection: SelectionEntry[] = [];
    protected selectionKeys: Set<string> = new Set();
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

        this.refreshBindings();
        this.refreshAxisPilotPrefs();
        this.refreshGridPilotPrefs();
        this.disposables.push(this.preferences.onPreferenceChanged(e => {
            if (e.preferenceName === VIEWER_PRESET_PREF
                || e.preferenceName === VIEWER_BINDINGS_PREF) {
                this.refreshBindings();
            } else if (e.preferenceName === AXISPILOT_VISIBLE_PREF
                    || e.preferenceName === AXISPILOT_SIZE_PREF
                    || e.preferenceName === AXISPILOT_SNAP_DRAG_PREF
                    || e.preferenceName === AXISPILOT_FACE_PROJECTION_PREF
                    || e.preferenceName === AXISPILOT_FIT_ON_VIEW_PREF) {
                this.refreshAxisPilotPrefs();
            } else if (e.preferenceName === GRIDPILOT_XY_PREF
                    || e.preferenceName === GRIDPILOT_YZ_PREF
                    || e.preferenceName === GRIDPILOT_ZX_PREF
                    || e.preferenceName === GRIDPILOT_BOUNDED_PREF) {
                this.refreshGridPilotPrefs();
            }
        }));

        this.bindToEditor();
    }

    /**
     * Re-read the AxisPilot preferences and apply visible/size to the
     * live overlay (if any). Other prefs (snap, fit-on-view) are read
     * at click-time so they pick up the latest values without
     * re-wiring callbacks. ``faceClickProjection`` also feeds into
     * ``syncProjectionToPref`` so disabling it while the camera is
     * mid-ortho immediately drops back to perspective.
     */
    protected refreshAxisPilotPrefs(): void {
        const prefs = readAxisPilotPreferences(this.preferences);
        this.setState({ axisPilotPrefs: prefs });
        if (this.axisPilot) {
            this.axisPilot.setVisible(prefs.visible);
            this.axisPilot.setSize(prefs.size);
        }
        this.syncProjectionToPref(prefs);
    }

    /**
     * Re-read the GridPilot preferences and push them down to the
     * renderer. Called both from ``init`` (initial load) and from
     * the preference-changed listener so external edits (e.g. via
     * Theia's settings UI) reflect immediately. The widget also
     * writes back through this path: ``setGridPilotPref`` updates
     * the Theia preference, which fires onPreferenceChanged, which
     * lands here. We tolerate the round-trip rather than mutating
     * twice, so the renderer / widget never disagree.
     */
    protected refreshGridPilotPrefs(): void {
        const prefs = readGridPilotPreferences(this.preferences);
        this.setState({ gridPilotPrefs: prefs });
        if (this.viewer) {
            this.viewer.setGridOptions(prefs as GridPilotOptions);
        }
    }

    /**
     * Bring the renderer's projection into line with the current
     * "ortho on face click" preference, in both directions:
     *
     *   - Pref off, camera in (or animating toward) ortho:
     *     drop back to perspective.
     *   - Pref on, camera in perspective AND already sitting on an
     *     axis-aligned face view: switch up to ortho. We don't fire
     *     for non-face views because ortho is only meaningful at a
     *     face -- the preference's literal name says "on face click",
     *     and toggling it on is treated as "I want ortho whenever the
     *     view is on a face", which includes right now if it happens
     *     to be one.
     */
    protected syncProjectionToPref(prefs: AxisPilotPreferences): void {
        if (!this.viewer) return;
        const viewer = this.viewer;
        const wantOrtho = prefs.faceClickProjection === 'orthographic';
        const targetMode: ProjectionMode = wantOrtho ? 'orthographic' : 'perspective';
        // First retarget any in-flight animation so the camera ends
        // up in the right projection without having to interrupt the
        // orbit interpolation that animation is running.
        const overrode = viewer.overrideAnimationProjection(targetMode);
        if (overrode) return;

        if (!wantOrtho && viewer.getProjectionMode() === 'orthographic') {
            // Pref off, sitting in ortho -- drop to perspective.
            viewer.animateTo({ projection: 'perspective', durationMs: 240 });
            return;
        }

        if (wantOrtho && viewer.getProjectionMode() === 'perspective') {
            // Pref on, sitting in perspective -- switch to ortho only
            // if we're currently looking square at a face (which is
            // the situation where ortho is geometrically meaningful).
            const snap = viewer.getCameraSnapshot();
            if (this.classifyOrbit({ yaw: snap.yaw, pitch: snap.pitch, roll: snap.roll }) === 'face') {
                viewer.animateTo({ projection: 'orthographic', durationMs: 240 });
            }
        }
    }

    /**
     * Effective ``[action] = preset[binding] ?? override[binding]`` map for
     * the 3D viewer, recomputed whenever either preference fires. Cached
     * because resolution touches the schema service on every read.
     */
    protected bindings: ViewerBindings = {};

    protected refreshBindings(): void {
        const { preset, bindings } = readViewerPreferences(this.preferences);
        this.bindings = resolveBindings(preset, bindings);
    }

    protected actionFor(button: 'lmb' | 'mmb' | 'rmb' | 'wheel', e: { altKey: boolean; ctrlKey: boolean; shiftKey: boolean }): ViewerAction {
        const mods: ViewerModifiers = { alt: e.altKey, ctrl: e.ctrlKey, shift: e.shiftKey };
        return resolveAction(this.bindings, button, mods);
    }

    /** The .opennuts URI this viewer is bound to. */
    get fileUri(): string { return this.options.uri; }

    override dispose(): void {
        this.disposables.dispose();
        this.editorSubscriptions.dispose();
        if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
        this.closeAxisPilotMenu();
        this.closeGridPilotMenu();
        if (this.cameraChangeSub) { this.cameraChangeSub.dispose(); this.cameraChangeSub = undefined; }
        if (this.gridLabelCameraSub) { this.gridLabelCameraSub.dispose(); this.gridLabelCameraSub = undefined; }
        if (this.axisPilot) { this.axisPilot.dispose(); this.axisPilot = undefined; }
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
                    <button
                        className="theia-button secondary"
                        onClick={() => this.goHome()}
                        title="Go to the saved home view">
                        Home
                    </button>
                    {this.renderAxisPilotMenu()}
                    {this.renderGridPilotMenu()}
                    <span className="opennuts-viewer-status">{this.statusText()}</span>
                </div>
                <div className="opennuts-viewer-canvas-host" ref={this.mountCanvasHost}>
                    <canvas
                        ref={this.mountCanvas}
                        onPointerDown={this.onPointerDown}
                        onPointerMove={this.onPointerMove}
                        onPointerUp={this.onPointerUp}
                        onPointerCancel={this.onPointerUp}
                        onContextMenu={(e) => e.preventDefault()}
                    />
                    {this.renderSelectRect()}
                    {this.renderGridLabels()}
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

    /**
     * The "AxisPilot ▾" toolbar dropdown. Opens a popover that holds
     * the AxisPilot's behavioural settings (visibility, snap,
     * projection, fit-on-view) plus the "Set current view as Home /
     * Front / Top / Reset cube orientation" actions. The visibility
     * toggle now lives inside this menu so the toolbar stays compact.
     */
    protected renderAxisPilotMenu(): React.ReactNode {
        const { axisPilotPrefs, axisPilotMenuOpen } = this.state;
        return (
            <div className="opennuts-axispilot-menu-wrap">
                <button
                    className="theia-button secondary opennuts-axispilot-button"
                    // ``onMouseDown`` (rather than ``onClick``) so the
                    // menu opens immediately on press and the user can
                    // drag straight from the trigger onto a menu item,
                    // releasing to activate it -- the standard
                    // Windows / Theia menu-bar behaviour.
                    onMouseDown={(e) => { e.stopPropagation(); this.toggleAxisPilotMenu(); }}
                    title="AxisPilot settings"
                    aria-haspopup="menu"
                    aria-expanded={axisPilotMenuOpen}>
                    <span>AxisPilot</span>
                    <span className="opennuts-axispilot-button-chevron">{'\u25BE'}</span>
                </button>
                {axisPilotMenuOpen && (
                    <div
                        className="opennuts-axispilot-menu"
                        role="menu"
                        ref={this.mountAxisPilotMenu}
                        onClick={(e) => e.stopPropagation()}>
                        <div className="opennuts-axispilot-menu-section">
                            <label className="opennuts-axispilot-menu-row">
                                <input
                                    type="checkbox"
                                    checked={axisPilotPrefs.visible}
                                    onChange={() => this.setAxisPilotPrefBool(AXISPILOT_VISIBLE_PREF, !axisPilotPrefs.visible)}
                                />
                                <span>Show AxisPilot</span>
                            </label>
                            <label className="opennuts-axispilot-menu-row">
                                <input
                                    type="checkbox"
                                    checked={axisPilotPrefs.snapWhileDragging}
                                    onChange={() => this.setAxisPilotPrefBool(AXISPILOT_SNAP_DRAG_PREF, !axisPilotPrefs.snapWhileDragging)}
                                />
                                <span>Snap to nearest view on drag release</span>
                            </label>
                            <label className="opennuts-axispilot-menu-row">
                                <input
                                    type="checkbox"
                                    checked={axisPilotPrefs.faceClickProjection === 'orthographic'}
                                    onChange={() => this.setAxisPilotPrefString(
                                        AXISPILOT_FACE_PROJECTION_PREF,
                                        axisPilotPrefs.faceClickProjection === 'orthographic' ? 'perspective' : 'orthographic')}
                                />
                                <span>Use orthographic projection on face click</span>
                            </label>
                            <label className="opennuts-axispilot-menu-row">
                                <input
                                    type="checkbox"
                                    checked={axisPilotPrefs.fitOnViewChange}
                                    onChange={() => this.setAxisPilotPrefBool(AXISPILOT_FIT_ON_VIEW_PREF, !axisPilotPrefs.fitOnViewChange)}
                                />
                                <span>Re-frame after each view change</span>
                            </label>
                        </div>
                        <div className="opennuts-axispilot-menu-divider" />
                        <div className="opennuts-axispilot-menu-section">
                            <button
                                className="opennuts-axispilot-menu-item"
                                onClick={() => { this.saveCurrentAsHome(); this.closeAxisPilotMenu(); }}>
                                Set current view as Home
                            </button>
                            <button
                                className="opennuts-axispilot-menu-item"
                                onClick={() => { this.setCurrentAsFront(); this.closeAxisPilotMenu(); }}>
                                Set current view as Front
                            </button>
                            <button
                                className="opennuts-axispilot-menu-item"
                                onClick={() => { this.setCurrentAsTop(); this.closeAxisPilotMenu(); }}>
                                Set current view as Top
                            </button>
                            <button
                                className="opennuts-axispilot-menu-item"
                                onClick={() => { this.resetCubeOrientation(); this.closeAxisPilotMenu(); }}>
                                Reset cube orientation
                            </button>
                        </div>
                    </div>
                )}
            </div>
        );
    }

    /**
     * The "GridPilot ▾" toolbar dropdown. Mirrors the AxisPilot
     * menu's structure (drag-release-from-trigger ergonomics,
     * outside-click dismissal) and exposes the world-grid options:
     * per-plane enable/disable plus the infinite vs bounded mode
     * switch. Each checkbox writes through to a Theia preference;
     * the preference-changed listener pushes the snapshot back to
     * the renderer, so the menu is purely a display layer.
     */
    protected renderGridPilotMenu(): React.ReactNode {
        const { gridPilotPrefs, gridPilotMenuOpen } = this.state;
        return (
            <div className="opennuts-gridpilot-menu-wrap">
                <button
                    className="theia-button secondary opennuts-gridpilot-button"
                    onMouseDown={(e) => { e.stopPropagation(); this.toggleGridPilotMenu(); }}
                    title="GridPilot settings"
                    aria-haspopup="menu"
                    aria-expanded={gridPilotMenuOpen}>
                    <span>GridPilot</span>
                    <span className="opennuts-gridpilot-button-chevron">{'\u25BE'}</span>
                </button>
                {gridPilotMenuOpen && (
                    <div
                        className="opennuts-gridpilot-menu"
                        role="menu"
                        onClick={(e) => e.stopPropagation()}>
                        <div className="opennuts-gridpilot-menu-section">
                            <label className="opennuts-gridpilot-menu-row">
                                <input
                                    type="checkbox"
                                    checked={gridPilotPrefs.xyEnabled}
                                    onChange={() => this.setGridPilotPrefBool(GRIDPILOT_XY_PREF, !gridPilotPrefs.xyEnabled)}
                                />
                                <span>Show X-Y grid (Z = 0)</span>
                            </label>
                            <label className="opennuts-gridpilot-menu-row">
                                <input
                                    type="checkbox"
                                    checked={gridPilotPrefs.yzEnabled}
                                    onChange={() => this.setGridPilotPrefBool(GRIDPILOT_YZ_PREF, !gridPilotPrefs.yzEnabled)}
                                />
                                <span>Show Y-Z grid (X = 0)</span>
                            </label>
                            <label className="opennuts-gridpilot-menu-row">
                                <input
                                    type="checkbox"
                                    checked={gridPilotPrefs.zxEnabled}
                                    onChange={() => this.setGridPilotPrefBool(GRIDPILOT_ZX_PREF, !gridPilotPrefs.zxEnabled)}
                                />
                                <span>Show Z-X grid (Y = 0)</span>
                            </label>
                        </div>
                        <div className="opennuts-gridpilot-menu-divider" />
                        <div className="opennuts-gridpilot-menu-section">
                            <label className="opennuts-gridpilot-menu-row">
                                <input
                                    type="checkbox"
                                    checked={gridPilotPrefs.bounded}
                                    onChange={() => this.setGridPilotPrefBool(GRIDPILOT_BOUNDED_PREF, !gridPilotPrefs.bounded)}
                                />
                                <span>Bounded mode (clip to scene, show labels)</span>
                            </label>
                        </div>
                    </div>
                )}
            </div>
        );
    }

    /**
     * HTML overlay with one ``<div>`` per major-axis tick on each
     * bounded grid plane. Positions come from ``viewer.projectToScreen``
     * so labels track the camera exactly; tick spacing matches the
     * shader's ``majorStep``. Skips entirely in infinite mode (no
     * extent to label against) and on an empty scene (the grid
     * falls back to a default unit box that's not user-meaningful).
     *
     * Re-runs every ``cameraTick`` because the projected anchor
     * points change with every camera move. Coordinate is in CSS
     * pixels relative to the canvas-host; off-screen labels are
     * dropped at the project step so we don't paint into negative
     * space.
     */
    protected renderGridLabels(): React.ReactNode {
        if (!this.viewer) return null;
        const prefs = this.state.gridPilotPrefs;
        if (!prefs.bounded) return null;
        const bounds = this.viewer.getSceneBounds();
        if (!bounds.hasBounds) return null;
        const majorStep = this.viewer.getGridMajorStep();
        if (!Number.isFinite(majorStep) || majorStep <= 0) return null;

        const planeIds: Array<'xy' | 'yz' | 'zx'> = [];
        if (prefs.xyEnabled) planeIds.push('xy');
        if (prefs.yzEnabled) planeIds.push('yz');
        if (prefs.zxEnabled) planeIds.push('zx');
        if (planeIds.length === 0) return null;

        const labels: React.ReactNode[] = [];
        for (const id of planeIds) {
            const geom = this.viewer.getBoundedPlane(id);
            if (!geom) continue;
            // Each label sits ``offset`` world-units beyond the grid
            // edge along the opposite in-plane axis -- enough to
            // clear the darker border, scaled to the grid size so
            // it doesn't grow microscopic when zoomed out.
            const offsetU = Math.max(geom.halfU * 0.04, majorStep * 0.5);
            const offsetV = Math.max(geom.halfV * 0.04, majorStep * 0.5);

            // Walk the U-axis ticks, label along v = -halfV edge.
            const uTicks = this.gridTicksAlong(geom.center, geom.uAxis, geom.halfU, majorStep);
            for (const tick of uTicks) {
                const worldPos: Vec3 = [geom.center[0], geom.center[1], geom.center[2]];
                worldPos[geom.uAxis] += tick;
                worldPos[geom.vAxis] -= geom.halfV + offsetV;
                const screen = this.viewer.projectToScreen(worldPos);
                if (!screen) continue;
                const value = this.formatGridLabel(geom.center[geom.uAxis] + tick, majorStep);
                labels.push(
                    <div
                        key={`${id}-u-${tick}`}
                        className={`opennuts-gridpilot-label opennuts-gridpilot-label-axis-${this.axisName(geom.uAxis)}`}
                        style={{ left: screen[0], top: screen[1] }}>
                        {value}
                    </div>
                );
            }
            // V-axis ticks along u = -halfU edge.
            const vTicks = this.gridTicksAlong(geom.center, geom.vAxis, geom.halfV, majorStep);
            for (const tick of vTicks) {
                const worldPos: Vec3 = [geom.center[0], geom.center[1], geom.center[2]];
                worldPos[geom.vAxis] += tick;
                worldPos[geom.uAxis] -= geom.halfU + offsetU;
                const screen = this.viewer.projectToScreen(worldPos);
                if (!screen) continue;
                const value = this.formatGridLabel(geom.center[geom.vAxis] + tick, majorStep);
                labels.push(
                    <div
                        key={`${id}-v-${tick}`}
                        className={`opennuts-gridpilot-label opennuts-gridpilot-label-axis-${this.axisName(geom.vAxis)}`}
                        style={{ left: screen[0], top: screen[1] }}>
                        {value}
                    </div>
                );
            }
        }
        return <div className="opennuts-gridpilot-labels">{labels}</div>;
    }

    /**
     * Tick offsets from the plane centre that should carry a label,
     * one per major step inside ``[-halfExtent, +halfExtent]``. The
     * AABB-centre origin is rarely an integer multiple of the step,
     * so we snap to "world-grid" ticks: pick the nearest multiple
     * of ``majorStep`` to ``center + 0`` and walk outward by step.
     */
    protected gridTicksAlong(center: Vec3, axis: 0 | 1 | 2, halfExtent: number, majorStep: number): number[] {
        const result: number[] = [];
        const centerOnAxis = center[axis];
        const firstWorld = Math.ceil((centerOnAxis - halfExtent) / majorStep) * majorStep;
        const lastWorld  = Math.floor((centerOnAxis + halfExtent) / majorStep) * majorStep;
        // Cap at ~30 ticks per axis to avoid pathological frame
        // counts on very wide bounded boxes -- the user can re-frame
        // before the labels become useful at that density anyway.
        const maxTicks = 30;
        const count = Math.round((lastWorld - firstWorld) / majorStep) + 1;
        if (count > maxTicks) {
            const stride = Math.ceil(count / maxTicks);
            for (let i = 0; i < count; i += stride) {
                const w = firstWorld + i * majorStep;
                result.push(w - centerOnAxis);
            }
        } else {
            for (let i = 0; i < count; ++i) {
                const w = firstWorld + i * majorStep;
                result.push(w - centerOnAxis);
            }
        }
        return result;
    }

    /** Convert an AABB index to ``'x'`` / ``'y'`` / ``'z'`` for the
     * label's CSS class (so it can be coloured to match the in-grid
     * axis line). */
    protected axisName(axis: 0 | 1 | 2): 'x' | 'y' | 'z' {
        return axis === 0 ? 'x' : axis === 1 ? 'y' : 'z';
    }

    /**
     * Format a tick value for display. The step drives the precision:
     * step=1 → integer, step=0.1 → one decimal, etc. Strips trailing
     * zeros so "10.0" reads as "10" but "10.5" stays "10.5".
     */
    protected formatGridLabel(value: number, step: number): string {
        if (Math.abs(value) < step * 0.01) return '0';
        const digits = step >= 1 ? 0 : Math.max(0, -Math.floor(Math.log10(step)));
        return value.toFixed(digits);
    }

    /**
     * Visual feedback for an in-progress rectangle drag. Positioned
     * inside the canvas-host (which has ``position: relative``) so
     * the offsets are canvas-local CSS pixels. ``mode`` switches
     * between window-style (solid border, blue fill) and crossing-
     * style (dotted border, green fill) classes -- the stylesheet
     * owns the actual colours and line patterns.
     */
    protected renderSelectRect(): React.ReactNode {
        const r = this.state.selectRect;
        if (!r) return null;
        const left   = Math.min(r.startX, r.curX);
        const top    = Math.min(r.startY, r.curY);
        const width  = Math.abs(r.curX - r.startX);
        const height = Math.abs(r.curY - r.startY);
        const klass  = `opennuts-viewer-select-rect opennuts-viewer-select-rect-${r.mode}`;
        return (
            <div
                className={klass}
                style={{ left, top, width, height }}
            />
        );
    }

    protected statusText(): string {
        const { bodyCount, triangleCount, selectionCount, status, statusDetail } = this.state;
        if (status === 'error')     return `error: ${statusDetail ?? 'unknown'}`;
        if (status === 'loading')   return 'loading kernel...';
        if (status === 'building')  return 'tessellating...';
        if (status === 'no-editor') return 'waiting for editor';
        const base = `${bodyCount} bod${bodyCount === 1 ? 'y' : 'ies'}, ${triangleCount} triangles`;
        return selectionCount > 0 ? `${base}  -  ${selectionCount} selected` : base;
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
    protected pointerActive: {
        id:     number;
        action: ViewerAction;
        lastX:  number;
        lastY:  number;
        downX:  number;
        downY:  number;
        // Canvas bounding-client-rect at press time. Captured once so
        // ``onPointerMove`` / ``onPointerUp`` can map ``e.clientX/Y``
        // to canvas-local CSS pixels without recomputing the layout
        // each event (and so the rectangle overlay anchors stay
        // stable while the cursor is captured outside the canvas).
        canvasLeft: number;
        canvasTop:  number;
        // World-space point under the cursor at pointer-down (if any).
        // For orbit it becomes the rotation centre passed to
        // ``viewer.rotate``; for pan it pins the 1:1 depth so the
        // dragged point tracks the cursor exactly.
        anchor?: [number, number, number];
        // Modifier flags captured at press time, so ``select`` can
        // still see Ctrl/Shift/Alt as they were when the gesture
        // started (modifier release between down and up shouldn't
        // change selection semantics mid-click).
        alt:    boolean;
        ctrl:   boolean;
        shift:  boolean;
    } | null = null;

    /** Pixel distance above which a press+release stops counting as a click. */
    protected static readonly CLICK_SLOP_PX = 4;

    protected onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!this.viewer) return;
        const button = buttonFromPointerEvent(e.button);
        if (!button) return;
        const action = this.actionFor(button, e);
        const rect = e.currentTarget.getBoundingClientRect();
        // PickPoint is run for every gesture (even 'none') so a passive
        // LMB click can still capture the rotate pivot / pan anchor that
        // the *next* gesture will use. We deliberately do *not* mutate
        // the camera here: the renderer treats the picked point as a
        // rotation centre passed into ``rotate`` per-frame, which keeps
        // the click pixel pinned to the model without changing the
        // look direction (the "jump on click" bug fixed in this commit).
        const hit = this.viewer.pickPoint(e.clientX - rect.left, e.clientY - rect.top);
        this.pointerActive = {
            id:     e.pointerId,
            action,
            lastX:  e.clientX,
            lastY:  e.clientY,
            downX:  e.clientX,
            downY:  e.clientY,
            canvasLeft: rect.left,
            canvasTop:  rect.top,
            anchor: hit,
            alt:    e.altKey,
            ctrl:   e.ctrlKey,
            shift:  e.shiftKey,
        };
        (e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId);
    };

    protected onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (!this.viewer || !this.pointerActive || e.pointerId !== this.pointerActive.id) return;
        const dx = e.clientX - this.pointerActive.lastX;
        const dy = e.clientY - this.pointerActive.lastY;
        this.pointerActive.lastX = e.clientX;
        this.pointerActive.lastY = e.clientY;
        switch (this.pointerActive.action) {
            case 'orbit':  this.viewer.rotate(dx, dy, this.pointerActive.anchor); break;
            case 'pan':    this.viewer.pan(dx, dy, this.pointerActive.anchor); break;
            case 'zoom':   this.viewer.zoomByDrag(dy, this.pointerActive.anchor); break;
            case 'select': this.updateSelectRect(e); break;
            case 'none':   break;
        }
    };

    /**
     * While the user drags with the ``select`` action, paint a
     * rectangle overlay between press and current cursor positions
     * once the total movement exceeds ``CLICK_SLOP_PX`` (so a small
     * jitter on a real click doesn't pop a stray rectangle into
     * view). The rectangle's ``mode`` -- and so its style + the pick
     * semantics that will run on release -- comes from the sign of
     * the horizontal delta: dragging left-to-right gives a window
     * (full-containment) select, right-to-left gives a crossing
     * (any-touch) select. The mode is recomputed on every move so
     * the user can flip semantics mid-drag by reversing direction.
     */
    protected updateSelectRect(e: React.PointerEvent<HTMLCanvasElement>): void {
        const p = this.pointerActive;
        if (!p) return;
        const dxClient = e.clientX - p.downX;
        const dyClient = e.clientY - p.downY;
        if (!this.state.selectRect && Math.hypot(dxClient, dyClient) <= OpenNutsViewerWidget.CLICK_SLOP_PX) {
            return;
        }
        const startX = p.downX - p.canvasLeft;
        const startY = p.downY - p.canvasTop;
        const curX   = e.clientX - p.canvasLeft;
        const curY   = e.clientY - p.canvasTop;
        // Sign of horizontal drag picks the mode. Pure vertical
        // drags (dxClient == 0) default to window -- matches
        // SolidWorks et al.
        const mode: PickRectangleMode = (curX < startX) ? 'crossing' : 'window';
        this.setState({ selectRect: { startX, startY, curX, curY, mode } });
    }

    protected onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (this.pointerActive && e.pointerId === this.pointerActive.id) {
            (e.currentTarget as HTMLCanvasElement).releasePointerCapture(e.pointerId);
            const p = this.pointerActive;
            this.pointerActive = null;
            if (p.action === 'select' && this.viewer) {
                const dx = e.clientX - p.downX;
                const dy = e.clientY - p.downY;
                const dist = Math.hypot(dx, dy);
                if (dist <= OpenNutsViewerWidget.CLICK_SLOP_PX) {
                    // Near-stationary release: treat as a click.
                    const hit = this.viewer.pickEntity(e.clientX - p.canvasLeft, e.clientY - p.canvasTop);
                    this.applySelectClick(hit, p);
                } else {
                    // Genuine drag: rectangle pick at body granularity.
                    const startX = p.downX - p.canvasLeft;
                    const startY = p.downY - p.canvasTop;
                    const curX   = e.clientX - p.canvasLeft;
                    const curY   = e.clientY - p.canvasTop;
                    const mode: PickRectangleMode = (curX < startX) ? 'crossing' : 'window';
                    const hits = this.viewer.pickRectangle(startX, startY, curX, curY, mode);
                    this.applyRectangleSelect(hits, p);
                }
            }
            if (this.state.selectRect) this.setState({ selectRect: undefined });
        }
    };

    /**
     * Apply a select-click. ``hit`` is the (body, face) under the
     * cursor, or undefined for a miss. The modifiers captured at press
     * time determine the effect:
     *
     *   - no modifier  -> replace selection with ``[hit]``  (miss = clear)
     *   - Ctrl         -> toggle ``hit`` into/out of selection
     *   - Shift        -> add ``hit`` to selection
     *   - Alt          -> ``hit`` is reinterpreted as the face under the
     *                     cursor (the picker returns both; bare LMB
     *                     drops the face index, Alt+LMB keeps it).
     */
    protected applySelectClick(
        hit: SelectionEntry | undefined,
        mods: { alt: boolean; ctrl: boolean; shift: boolean },
    ): void {
        if (!this.viewer) return;
        // Alt selects faces; bare LMB selects whole objects.
        let entry: SelectionEntry | undefined;
        if (hit) {
            entry = mods.alt
                ? { bodyIdx: hit.bodyIdx, faceIdx: hit.faceIdx }
                : { bodyIdx: hit.bodyIdx };
        }
        if (!entry) {
            // Miss in non-additive mode clears the selection. Ctrl/Shift
            // misses are no-ops (the user was trying to extend, not
            // destroy what they had).
            if (!mods.ctrl && !mods.shift) this.setSelection([]);
            return;
        }
        const key = this.selectionKey(entry);
        const next = this.selection.slice();
        const nextKeys = new Set(this.selectionKeys);
        if (mods.ctrl) {
            if (nextKeys.has(key)) {
                const i = next.findIndex(s => this.selectionKey(s) === key);
                if (i >= 0) next.splice(i, 1);
                nextKeys.delete(key);
            } else {
                next.push(entry);
                nextKeys.add(key);
            }
        } else if (mods.shift) {
            if (!nextKeys.has(key)) {
                next.push(entry);
                nextKeys.add(key);
            }
        } else {
            // Plain click: replace.
            next.length = 0;
            nextKeys.clear();
            next.push(entry);
            nextKeys.add(key);
        }
        this.selection = next;
        this.selectionKeys = nextKeys;
        this.viewer.setSelection(this.selection);
        this.setState({ selectionCount: this.selection.length });
    }

    /**
     * Apply a rectangle-pick result. The rectangle picker only ever
     * returns body-level entries (faces are intentionally not
     * granular here -- standard CAD window/crossing semantics are
     * body-level). Modifiers behave the same as for click-select:
     *
     *   - no modifier  -> replace selection with ``hits``
     *   - Ctrl         -> toggle each hit (each body that's already
     *                     selected is removed; each new one added)
     *   - Shift        -> union with existing selection
     */
    protected applyRectangleSelect(
        hits: SelectionEntry[],
        mods: { alt: boolean; ctrl: boolean; shift: boolean },
    ): void {
        if (!this.viewer) return;
        let next: SelectionEntry[];
        let nextKeys: Set<string>;
        if (mods.ctrl) {
            next     = this.selection.slice();
            nextKeys = new Set(this.selectionKeys);
            for (const h of hits) {
                const key = this.selectionKey(h);
                if (nextKeys.has(key)) {
                    const i = next.findIndex(s => this.selectionKey(s) === key);
                    if (i >= 0) next.splice(i, 1);
                    nextKeys.delete(key);
                } else {
                    next.push(h);
                    nextKeys.add(key);
                }
            }
        } else if (mods.shift) {
            next     = this.selection.slice();
            nextKeys = new Set(this.selectionKeys);
            for (const h of hits) {
                const key = this.selectionKey(h);
                if (!nextKeys.has(key)) {
                    next.push(h);
                    nextKeys.add(key);
                }
            }
        } else {
            next     = hits.slice();
            nextKeys = new Set(next.map(s => this.selectionKey(s)));
        }
        this.selection = next;
        this.selectionKeys = nextKeys;
        this.viewer.setSelection(this.selection);
        this.setState({ selectionCount: this.selection.length });
    }

    protected setSelection(sel: SelectionEntry[]): void {
        if (!this.viewer) return;
        this.selection = sel.slice();
        this.selectionKeys = new Set(this.selection.map(s => this.selectionKey(s)));
        this.viewer.setSelection(this.selection);
        this.setState({ selectionCount: this.selection.length });
    }

    protected selectionKey(s: SelectionEntry): string {
        return `${s.bodyIdx}:${s.faceIdx ?? -1}`;
    }

    /**
     * Native ``wheel`` handler. We attach it via ``addEventListener`` with
     * ``{ passive: false }`` in ``mountCanvas`` because React 17+ binds
     * its synthetic ``onWheel`` as a passive listener -- under that
     * regime ``preventDefault()`` is a no-op (and emits the "Unable to
     * preventDefault inside passive event listener" warning), which
     * means the page would scroll behind the viewer while the user
     * tries to zoom.
     */
    protected onWheel = (e: WheelEvent): void => {
        if (!this.viewer) return;
        const action = this.actionFor('wheel', e);
        if (action === 'none') return;
        e.preventDefault();
        if (action === 'zoom') {
            // Cursor-anchored zoom: pickPoint at the wheel position so
            // the world-space feature under the cursor stays pinned to
            // its pixel as ``camera.distance`` scales. ``undefined`` on
            // a miss falls the renderer back to its centre-of-view
            // dolly, which is the right behaviour over empty space.
            const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
            const pivot = this.viewer.pickPoint(e.clientX - rect.left, e.clientY - rect.top);
            this.viewer.zoom(e.deltaY, pivot);
        }
        // 'orbit' and 'pan' aren't meaningful for a discrete wheel tick
        // in a 3D viewer -- the wheel only has scalar magnitude, no
        // direction we can map onto an orbit / pan vector. The binding
        // schema still permits them so users can write a custom map and
        // experiment, but the dispatch here is a deliberate no-op.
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
     *
     * NOTE: child refs (this one) commit *before* parent refs in React
     * (bottom-up commit ordering), so when ``mountCanvas`` runs the
     * canvas-host div's ref hasn't been called yet. We therefore call
     * ``maybeAttachAxisPilot`` from BOTH refs; whichever runs last with
     * both pieces in place actually attaches the cube. The function
     * is idempotent.
     */
    protected mountCanvas = (canvas: HTMLCanvasElement | null): void => {
        if (canvas && canvas !== this.canvasNode) {
            if (this.canvasNode) {
                this.canvasNode.removeEventListener('wheel', this.onWheel);
            }
            this.canvasNode = canvas;
            canvas.addEventListener('wheel', this.onWheel, { passive: false });
            if (this.cameraChangeSub) { this.cameraChangeSub.dispose(); this.cameraChangeSub = undefined; }
            if (this.axisPilot) { this.axisPilot.dispose(); this.axisPilot = undefined; }
            if (this.viewer) {
                this.viewer.dispose();
                this.viewer = undefined;
            }
            try {
                this.viewer = new WebGLViewer(canvas);
                this.viewer.resize();
                // Push the current preference snapshot to the new
                // renderer so the grid appears immediately if any
                // planes are enabled (otherwise the user would have
                // to toggle the menu to trigger the first push).
                this.viewer.setGridOptions(this.state.gridPilotPrefs as GridPilotOptions);
                this.attachGridLabelCameraSub();
                this.maybeAttachAxisPilot();
                void this.rebuild(true);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                this.setState({ status: 'error', statusDetail: message });
            }
        } else if (!canvas && this.canvasNode) {
            this.canvasNode.removeEventListener('wheel', this.onWheel);
            this.canvasNode = null;
            if (this.cameraChangeSub) { this.cameraChangeSub.dispose(); this.cameraChangeSub = undefined; }
            if (this.gridLabelCameraSub) { this.gridLabelCameraSub.dispose(); this.gridLabelCameraSub = undefined; }
            if (this.axisPilot) { this.axisPilot.dispose(); this.axisPilot = undefined; }
            if (this.viewer) {
                this.viewer.dispose();
                this.viewer = undefined;
            }
        }
    };

    /**
     * Subscribe to camera-change events so the bounded-grid label
     * overlay re-projects its world-space anchor points on every
     * orbit/pan/zoom. The grid lines themselves redraw inside the
     * renderer's RAF loop without our help; this only feeds the
     * HTML overlay that paints axis tick numbers on top. We
     * coalesce updates via ``setState`` (React debounces) so the
     * RAF-driven camera animation doesn't fire one React render
     * per frame.
     */
    protected attachGridLabelCameraSub(): void {
        if (this.gridLabelCameraSub || !this.viewer) return;
        this.gridLabelCameraSub = this.viewer.onCameraChange(() => {
            // Read the latest tick at fire time so concurrent
            // updates (rare but possible during animations) still
            // produce a monotonically-increasing value.
            this.setState({ cameraTick: this.state.cameraTick + 1 });
        });
    }

    /**
     * React callback ref for the canvas-host div. Recorded so
     * ``attachAxisPilot`` can append the cube canvas as an overlay
     * sibling. The host's ``position: relative`` keeps the cube
     * absolutely positioned within the viewer's bounds.
     *
     * Triggers ``maybeAttachAxisPilot`` because in React's bottom-up
     * commit ordering this fires AFTER ``mountCanvas`` -- at the point
     * where ``mountCanvas`` ran, ``canvasHost`` was still null and the
     * cube couldn't be attached yet. We finish that work here.
     *
     * On host removal we tear the cube down too -- React would
     * otherwise leave the cube canvas attached to a now-detached
     * parent and its RAF loop running invisibly.
     */
    protected mountCanvasHost = (host: HTMLDivElement | null): void => {
        if (host) {
            this.canvasHost = host;
            this.maybeAttachAxisPilot();
        } else {
            this.canvasHost = null;
            if (this.cameraChangeSub) { this.cameraChangeSub.dispose(); this.cameraChangeSub = undefined; }
            if (this.axisPilot) { this.axisPilot.dispose(); this.axisPilot = undefined; }
        }
    };

    /**
     * Attach the cube if both ``viewer`` and ``canvasHost`` are
     * available and a cube isn't already attached. Idempotent: safe
     * to call from either ref callback or any later code path.
     */
    protected maybeAttachAxisPilot(): void {
        if (this.axisPilot) return;
        if (!this.viewer || !this.canvasHost) return;
        this.attachAxisPilot();
    }

    /**
     * Construct the AxisPilot for the current main viewer + canvas
     * host. Called from ``mountCanvas`` after the WebGLViewer is
     * available and after ``mountCanvasHost`` has set ``canvasHost``.
     * Wires every AxisPilot event into the matching viewer /
     * preference action.
     */
    protected attachAxisPilot(): void {
        if (!this.viewer || !this.canvasHost) return;
        const prefs = this.state.axisPilotPrefs;
        const viewer = this.viewer;
        const pilot = new AxisPilot({
            host: this.canvasHost,
            size: prefs.size,
            mainView: () => {
                // ``getCameraSnapshot`` is cheap (no GL calls) so
                // calling it once per frame is fine.
                const s = viewer.getCameraSnapshot();
                return { yaw: s.yaw, pitch: s.pitch, roll: s.roll };
            },
        });
        pilot.setVisible(prefs.visible);
        pilot.setCubeOrientation(this.cubeToWorldQuat);

        pilot.onClickRegion = (e) => this.onCubeRegionClick(e);
        pilot.onClickArrow  = (dir) => this.onCubeArrowClick(dir);
        pilot.onClickRoll   = (dir) => this.onCubeRollClick(dir);
        pilot.onClickHome   = () => this.goHome();
        pilot.onOrbitDelta  = (dy, dp) => viewer.orbitDelta(dy, dp, 0);
        pilot.onOrbitDragEnd = () => this.onCubeDragEnd();

        // Subscribe so the AxisPilot redraws whenever the main camera
        // changes (animation, manual orbit, etc.).
        this.cameraChangeSub = viewer.onCameraChange(() => pilot.markDirty());

        // Forward wheel events from the AxisPilot canvas into the
        // main viewer's zoom so the user can scroll-zoom even when
        // the cursor is over the overlay. We can't rely on
        // pointer-events: none (which would break click/drag) so we
        // manually re-aim the wheel delta at the main viewer.
        const onWheel = (e: WheelEvent): void => {
            if (!this.viewer) return;
            e.preventDefault();
            this.viewer.zoom(e.deltaY);
        };
        pilot.canvas.addEventListener('wheel', onWheel, { passive: false });
        this.disposables.push({
            dispose: () => pilot.canvas.removeEventListener('wheel', onWheel),
        });

        this.axisPilot = pilot;
    }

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
            // ``setMeshes`` drops the renderer-side selection because
            // mesh indices may no longer mean what they did; keep our
            // mirror in sync so the status bar reads "0 selected" too.
            this.selection = [];
            this.selectionKeys.clear();
            const triangleCount = meshes.reduce((sum, m) => sum + (m.mesh.triangles.length / 3), 0);
            this.setState({
                diagnostics,
                bodyCount: bodies.length,
                triangleCount,
                selectionCount: 0,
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
    // AxisPilot interaction.
    // ===============================================================

    /**
     * Animate the camera to the given world-space view direction
     * (target → eye unit vector) with consistent options shared by
     * all cube-driven view changes:
     *
     *   - Yaw / pitch derived from the world direction.
     *   - Roll is restored to 0 (the cube's preset views are the
     *     "canonical" upright views; rolls applied via the roll
     *     arrows persist independently and are reset on a face/edge/
     *     corner click). Pure roll-arrow clicks bypass this helper.
     *   - Projection: faces optionally switch to ortho when the
     *     ``faceClickProjection`` preference is set; edges / corners
     *     always use perspective.
     *   - Optional re-frame around the current selection (or full
     *     scene) so the chosen view is always meaningful, configured
     *     by ``fitOnViewChange``.
     */
    protected animateToWorldDir(opts: {
        worldDir: Vec3;
        kind:     'face' | 'edge' | 'corner';
        durationMs?: number;
    }): void {
        if (!this.viewer) return;
        const viewer = this.viewer;
        const prefs = this.state.axisPilotPrefs;
        // Compose against the camera's *target* state and basis, not
        // the live (mid-animation) one, so a click during a still-
        // running animation moves the camera to a clean orthogonal
        // destination relative to where it was heading.
        const cur   = viewer.getCameraTarget();
        const basis = viewer.getCameraTargetBasis();
        const forward: Vec3 = [basis.forward[0], basis.forward[1], basis.forward[2]];
        const right:   Vec3 = [basis.right[0],   basis.right[1],   basis.right[2]];
        const up:      Vec3 = [basis.up[0],      basis.up[1],      basis.up[2]];

        // Target forward direction. The clicked region's outward
        // direction (in world) is the *eye* side relative to the
        // target, so the camera "forward" is its negation.
        const wd = vec3Normalize(opts.worldDir);
        const forwardTarget: Vec3 = [-wd[0], -wd[1], -wd[2]];

        // Minimum (geodesic) rotation taking forward → forwardTarget.
        // Applying the same rotation to (right, up) yields a basis
        // where the clicked region is in-plane with the viewport and
        // the camera has rotated by the shortest possible arc to get
        // there.
        const cross    = vec3Cross(forward, forwardTarget);
        const crossLen = vec3Len(cross);
        const dot      = vec3Dot(forward, forwardTarget);
        let axis: Vec3;
        let angle: number;
        if (crossLen < 1e-6) {
            if (dot > 0) {
                // Already aligned: identity rotation.
                axis  = up;
                angle = 0;
            } else {
                // 180° flip: rotate around current up so the
                // animation yaws around vertical rather than rolling
                // upside-down to land on the opposite face.
                axis  = up;
                angle = Math.PI;
            }
        } else {
            axis  = vec3Normalize(cross);
            angle = Math.atan2(crossLen, dot);
        }

        const newForward = vec3Rotate(forward, axis, angle);
        const newRight   = vec3Rotate(right,   axis, angle);
        const newUp      = vec3Rotate(up,      axis, angle);

        // Decompose into the orbit triple, then snap to the nearest
        // "natural" screen orientation for this view kind:
        //
        //   - face / edge clicks: 90° (4-fold symmetry of the
        //     viewport for a face-aligned view).
        //   - corner clicks:     120° (3-fold symmetry of the cube
        //     about its body diagonal -- the three isometric
        //     orientations).
        //
        // Off-pole, ``roll`` is the screen rotation relative to the
        // no-roll basis at (yaw, pitch); snap it to the chosen step.
        // At a pole (|pitch| ≈ π/2) ``basisToYawPitchRoll`` collapses
        // its yaw/roll degeneracy by always returning ``roll = 0``
        // and absorbing the entire screen rotation into ``yaw``, so
        // we snap *yaw* in that case -- otherwise TOP / BOTTOM
        // clicks from a rolled corner could land at e.g. yaw = 3π/4
        // and the user would see the cube tilted 45° (which reads
        // as "30° / 60° off, not at a clean π/2 step").
        const primary = basisToYawPitchRoll(newForward, newRight, newUp);
        const HALF_PI = Math.PI / 2;
        const stepRad = (opts.kind === 'corner') ? (2 * Math.PI / 3) : HALF_PI;
        const atPole  = Math.abs(Math.cos(primary.pitch)) < 1e-3;
        const snapped = {
            yaw:   atPole ? Math.round(primary.yaw  / HALF_PI) * HALF_PI : primary.yaw,
            pitch: primary.pitch,
            roll:  atPole ? primary.roll : Math.round(primary.roll / stepRad) * stepRad,
        };
        const target = pickClosestOrbit(cur, snapped);

        let projection: ProjectionMode | undefined;
        if (opts.kind === 'face') {
            projection = prefs.faceClickProjection;
        } else {
            projection = 'perspective';
        }

        const targetSnap = this.computeFitTarget();
        viewer.animateTo({
            yaw:        target.yaw,
            pitch:      target.pitch,
            roll:       target.roll,
            distance:   targetSnap?.distance,
            target:     targetSnap?.target,
            projection,
            durationMs: opts.durationMs ?? CLICK_ANIM_MS,
        });
    }

    /**
     * If "Re-frame after each view change" is on, compute the new
     * orbit target / distance:
     *
     *   - With a non-empty selection, frame the selected bodies.
     *   - With an empty selection, frame the entire scene.
     *
     * Returns ``undefined`` when re-framing is disabled (preserves
     * the camera's current target / distance).
     */
    protected computeFitTarget(): { target: Vec3; distance: number } | undefined {
        if (!this.viewer) return undefined;
        if (!this.state.axisPilotPrefs.fitOnViewChange) return undefined;
        const bodyIndices: number[] = [];
        const seen = new Set<number>();
        for (const s of this.selection) {
            if (!seen.has(s.bodyIdx)) { seen.add(s.bodyIdx); bodyIndices.push(s.bodyIdx); }
        }
        const fit = this.viewer.computeFitTarget(bodyIndices);
        return { target: fit.target, distance: fit.distance };
    }

    /** Cube clicked a face / edge / corner. Animate to its world dir. */
    protected onCubeRegionClick(e: CubeClickEvent): void {
        const worldDir = vec3Normalize(quatRotate(this.cubeToWorldQuat, e.info.direction));
        this.animateToWorldDir({ worldDir, kind: e.info.kind });
    }

    /**
     * Cube clicked a face-adjacent arrow. Step the view by 90° in the
     * indicated screen direction:
     *
     *   - up / down  ⇒ rotate the camera basis ±90° around its
     *     screen-right axis (camera tips up or down in view).
     *   - left / right ⇒ rotate the basis ±90° around its screen-up
     *     axis (camera orbits sideways in view).
     *
     * Computing the new camera state as a basis rotation -- rather
     * than as "find the named neighbour face and look at it" --
     * preserves the screen orientation across the step. From back
     * view, pressing down lands at bottom *with the camera not flipped
     * 180°*, so pressing down again continues forward to front; the
     * older approach used ``orbitFromDirection`` on the destination
     * face's outward normal, which discarded the rolling history and
     * jumped to the destination's canonical (yaw, pitch, 0) view.
     *
     * The basis rotation works at face *and* edge views (where the
     * rotation axis is a cube principal axis, so the step lands on
     * another face / edge); at corner views the destination is not a
     * preset, but the indicator visibility logic in axispilot.ts hides
     * the arrows there to avoid the surprise.
     */
    protected onCubeArrowClick(dir: StepDir): void {
        if (!this.viewer) return;
        const viewer = this.viewer;
        // Compose against the camera's *target* state, not its live
        // (possibly mid-animation) state. Without this, mashing the
        // arrows faster than the animation can finish would have
        // each click read a partial basis and the cumulative rotation
        // would not equal "n × 90°" -- the camera could end up at a
        // garbled in-between orientation.
        const cur   = viewer.getCameraTarget();
        const basis = viewer.getCameraTargetBasis();
        const forward: Vec3 = [basis.forward[0], basis.forward[1], basis.forward[2]];
        const right:   Vec3 = [basis.right[0],   basis.right[1],   basis.right[2]];
        const up:      Vec3 = [basis.up[0],      basis.up[1],      basis.up[2]];

        // Pick rotation axis + signed angle. Sign convention: a
        // positive rotation around ``right`` takes screen-up toward
        // screen-forward (i.e. the camera looks downward), which is
        // what "down arrow" should do (the model's bottom face moves
        // up into view).
        let axis: Vec3;
        let angle: number;
        if      (dir === 'down')  { axis = right; angle = +Math.PI / 2; }
        else if (dir === 'up')    { axis = right; angle = -Math.PI / 2; }
        else if (dir === 'right') { axis = up;    angle = +Math.PI / 2; }
        else                      { axis = up;    angle = -Math.PI / 2; }

        // Apply the rotation to the full basis (forward, right, up).
        // Only two of the three are strictly needed (the third is the
        // cross product), but rotating all three keeps numerical drift
        // out of the basis we feed back into ``basisToYawPitchRoll``.
        const newForward = vec3Rotate(forward, axis, angle);
        const newRight   = vec3Rotate(right,   axis, angle);
        const newUp      = vec3Rotate(up,      axis, angle);

        // Decompose the rotated basis into the orbit triple, then
        // pick the equivalent representation closest to the current
        // (yaw, pitch, roll) so the animation is a clean 90° single-
        // axis rotation rather than a yaw + pitch + roll spin.
        const primary = basisToYawPitchRoll(newForward, newRight, newUp);
        const target  = pickClosestOrbit(cur, primary);

        const fitSnap = this.computeFitTarget();
        const prefs   = this.state.axisPilotPrefs;
        // Stepping from a face view inherits the face-projection
        // preference; from an edge view we always use perspective
        // (matching the face-click and edge-click behaviour). The
        // arrow doesn't change projection mid-chain otherwise -- if
        // the user is already in ortho on a face and presses an
        // arrow that lands on an edge, switch back to perspective.
        const wasFaceAligned = cur.projection === 'orthographic';
        let projection: 'perspective' | 'orthographic' | undefined;
        const newKind = this.classifyOrbit(target);
        if (newKind === 'face') {
            projection = prefs.faceClickProjection;
        } else if (wasFaceAligned) {
            projection = 'perspective';
        }

        viewer.animateTo({
            yaw:        target.yaw,
            pitch:      target.pitch,
            roll:       target.roll,
            distance:   fitSnap?.distance,
            target:     fitSnap?.target,
            projection,
            durationMs: CLICK_ANIM_MS,
        });
    }

    /**
     * Classify a target orbit (yaw, pitch, roll) by what kind of
     * preset view it represents in cube-local space (``face``,
     * ``edge``, ``corner``, or ``oblique``). Used by ``onCubeArrowClick``
     * to pick the right projection mode for the destination.
     */
    protected classifyOrbit(o: { yaw: number; pitch: number; roll: number }): 'face' | 'edge' | 'corner' | 'oblique' {
        // Reconstruct the camera direction (target → eye) in world,
        // then transform to cube-local space.
        const cy = Math.cos(o.yaw), sy = Math.sin(o.yaw);
        const cp = Math.cos(o.pitch), sp = Math.sin(o.pitch);
        const dirWorld: Vec3 = [cp*sy, sp, cp*cy];
        const dirCube  = quatRotate(quatConjugate(this.cubeToWorldQuat), dirWorld);
        const ax = Math.abs(dirCube[0]), ay = Math.abs(dirCube[1]), az = Math.abs(dirCube[2]);
        const eps = 0.05;
        const nearAxis  = (a: number, b: number): boolean => Math.abs(a - b) < eps;
        const big       = (a: number): boolean => a > 1 - eps;
        const small     = (a: number): boolean => a < eps;
        // Face view: one component ≈ 1, others ≈ 0.
        if ((big(ax) && small(ay) && small(az)) ||
            (big(ay) && small(ax) && small(az)) ||
            (big(az) && small(ax) && small(ay))) return 'face';
        // Corner view: all three components ≈ 1/√3.
        if (nearAxis(ax, ay) && nearAxis(ay, az) && ax > 0.5) return 'corner';
        // Edge view: two components ≈ 1/√2, third ≈ 0.
        const sorted = [ax, ay, az].sort((a, b) => b - a);
        if (Math.abs(sorted[0] - sorted[1]) < eps && sorted[2] < eps) return 'edge';
        return 'oblique';
    }

    /** Cube clicked a roll arrow. Roll the camera 90° in screen plane. */
    protected onCubeRollClick(dir: RollDir): void {
        if (!this.viewer) return;
        // Stack against the in-flight target's roll, not the live
        // mid-animation roll, so rapid clicks always sum to clean
        // 90° (or 120° for corners) steps even when the user mashes
        // the button faster than the animation can finish.
        const cur = this.viewer.getCameraTarget();
        const sign = (dir === 'cw') ? 1 : -1;
        // On corner (isometric) views, step by 120° so the camera
        // cycles through the three other isometric orientations
        // around the cube's body diagonal -- 90° would land on a
        // non-isometric tilt that reads as a glitch on what is
        // otherwise a "perfect" isometric view. Every other view
        // (face / edge / oblique) keeps the standard 90° step.
        const stepRad = (this.classifyOrbit(cur) === 'corner')
            ? (2 * Math.PI / 3)
            : (Math.PI / 2);
        const targetRoll = cur.roll + sign * stepRad;
        this.viewer.animateTo({
            roll:       targetRoll,
            durationMs: CLICK_ANIM_MS,
        });
    }

    /**
     * Pointer-up on the cube while orbit-dragging it. If "snap to
     * nearest view" is on, animate to the closest preset view in
     * world space; otherwise leave the camera at its freely-orbited
     * orientation.
     */
    protected onCubeDragEnd(): void {
        if (!this.viewer) return;
        if (!this.state.axisPilotPrefs.snapWhileDragging) return;
        const camDir = this.viewer.getCameraDirWorld();
        const closest = findClosestPresetWorld(camDir, this.cubeToWorldQuat);
        // Don't snap if we're already very close (within ~1.5°) -- the
        // jitter of a near-no-op animation reads as a glitch.
        if (closest.cosAngle > 0.9997) return;
        this.animateToWorldDir({
            worldDir:   closest.worldDir,
            kind:       closest.info.kind,
            durationMs: SNAP_ANIM_MS,
        });
    }

    // ---------------------------------------------------------------
    // Cube settings menu plumbing.
    // ---------------------------------------------------------------

    protected toggleAxisPilotMenu(): void {
        if (this.state.axisPilotMenuOpen) this.closeAxisPilotMenu();
        else this.openAxisPilotMenu();
    }

    protected openAxisPilotMenu(): void {
        if (this.state.axisPilotMenuOpen) return;

        // Capture-phase mousedown handler. Two responsibilities:
        //   1. If the press lands outside the wrapper, close the menu
        //      (the standard "click somewhere else dismisses popovers"
        //      behaviour).
        //   2. If the press lands on a menu item inside the wrapper,
        //      remember which one so the matching mouseup can decide
        //      whether to synthesise a click for drag-release
        //      activation.
        const downHandler = (e: MouseEvent): void => {
            if (!this.state.axisPilotMenuOpen) {
                this.axisPilotMenuPressedItem = null;
                return;
            }
            const t = e.target as Element | null;
            if (!t || !this.axisPilotMenuContains(t)) {
                this.axisPilotMenuPressedItem = null;
                this.closeAxisPilotMenu();
                return;
            }
            this.axisPilotMenuPressedItem = findAxisPilotItem(t);
        };
        // Capture-phase mouseup handler implements the drag-release
        // path: if the user pressed somewhere (button, blank menu
        // background, or another item) and released over a different
        // menu item, fire that item's click. When press and release
        // share the same item we let the browser's own click event
        // run -- otherwise we'd double-trigger the action.
        const upHandler = (e: MouseEvent): void => {
            const downItem = this.axisPilotMenuPressedItem;
            this.axisPilotMenuPressedItem = null;
            if (!this.state.axisPilotMenuOpen) return;
            const upRoot = document.elementFromPoint(e.clientX, e.clientY);
            const upItem = upRoot ? findAxisPilotItem(upRoot) : null;
            if (!upItem) return;
            if (upItem === downItem) return;
            if (!this.axisPilotMenuContains(upItem)) return;
            // Calling .click() on a <label> activates the wrapped
            // checkbox (toggling it and firing onChange); on an
            // action <button> it fires its onClick. Either way we
            // get the same effect as a real click on that item.
            upItem.click();
        };
        this.axisPilotMenuDocClickHandler = downHandler;
        this.axisPilotMenuDocUpHandler    = upHandler;
        // Defer registration to next microtask so the press that
        // opened the menu doesn't immediately close it.
        setTimeout(() => {
            if (this.axisPilotMenuDocClickHandler === downHandler) {
                document.addEventListener('mousedown', downHandler, true);
            }
            if (this.axisPilotMenuDocUpHandler === upHandler) {
                document.addEventListener('mouseup',   upHandler,   true);
            }
        }, 0);
        this.setState({ axisPilotMenuOpen: true });
    }

    protected closeAxisPilotMenu(): void {
        if (this.axisPilotMenuDocClickHandler) {
            document.removeEventListener('mousedown', this.axisPilotMenuDocClickHandler, true);
            this.axisPilotMenuDocClickHandler = null;
        }
        if (this.axisPilotMenuDocUpHandler) {
            document.removeEventListener('mouseup', this.axisPilotMenuDocUpHandler, true);
            this.axisPilotMenuDocUpHandler = null;
        }
        this.axisPilotMenuPressedItem = null;
        if (this.state.axisPilotMenuOpen) this.setState({ axisPilotMenuOpen: false });
    }

    /** True if ``node`` is inside the open AxisPilot menu or its trigger. */
    protected axisPilotMenuContains(node: Node): boolean {
        const el = (node instanceof HTMLElement) ? node : node.parentElement;
        return !!(el && el.closest('.opennuts-axispilot-menu-wrap'));
    }

    /** Reference to the AxisPilot menu element, captured for click-outside detection. */
    protected mountAxisPilotMenu = (_el: HTMLDivElement | null): void => {
        // No-op for now; the closest('.opennuts-axispilot-menu-wrap')
        // check in the document-level mousedown handler is sufficient.
        // Keeping the ref so future accessibility / focus management
        // can hook in here.
    };

    // ---------------------------------------------------------------
    // GridPilot settings menu plumbing. Same shape as the AxisPilot
    // menu (drag-release activation, capture-phase doc handlers,
    // outside-click dismissal); duplicated rather than parameterised
    // because the handlers reach into class fields by name and the
    // refactor cost outweighs the duplication for two menus.
    // ---------------------------------------------------------------

    protected toggleGridPilotMenu(): void {
        if (this.state.gridPilotMenuOpen) this.closeGridPilotMenu();
        else this.openGridPilotMenu();
    }

    protected openGridPilotMenu(): void {
        if (this.state.gridPilotMenuOpen) return;

        const downHandler = (e: MouseEvent): void => {
            if (!this.state.gridPilotMenuOpen) {
                this.gridPilotMenuPressedItem = null;
                return;
            }
            const t = e.target as Element | null;
            if (!t || !this.gridPilotMenuContains(t)) {
                this.gridPilotMenuPressedItem = null;
                this.closeGridPilotMenu();
                return;
            }
            this.gridPilotMenuPressedItem = findGridPilotItem(t);
        };
        const upHandler = (e: MouseEvent): void => {
            const downItem = this.gridPilotMenuPressedItem;
            this.gridPilotMenuPressedItem = null;
            if (!this.state.gridPilotMenuOpen) return;
            const upRoot = document.elementFromPoint(e.clientX, e.clientY);
            const upItem = upRoot ? findGridPilotItem(upRoot) : null;
            if (!upItem) return;
            if (upItem === downItem) return;
            if (!this.gridPilotMenuContains(upItem)) return;
            upItem.click();
        };
        this.gridPilotMenuDocClickHandler = downHandler;
        this.gridPilotMenuDocUpHandler    = upHandler;
        setTimeout(() => {
            if (this.gridPilotMenuDocClickHandler === downHandler) {
                document.addEventListener('mousedown', downHandler, true);
            }
            if (this.gridPilotMenuDocUpHandler === upHandler) {
                document.addEventListener('mouseup',   upHandler,   true);
            }
        }, 0);
        // Opening GridPilot dismisses any open AxisPilot popover so
        // only one toolbar dropdown is on-screen at a time.
        this.closeAxisPilotMenu();
        this.setState({ gridPilotMenuOpen: true });
    }

    protected closeGridPilotMenu(): void {
        if (this.gridPilotMenuDocClickHandler) {
            document.removeEventListener('mousedown', this.gridPilotMenuDocClickHandler, true);
            this.gridPilotMenuDocClickHandler = null;
        }
        if (this.gridPilotMenuDocUpHandler) {
            document.removeEventListener('mouseup', this.gridPilotMenuDocUpHandler, true);
            this.gridPilotMenuDocUpHandler = null;
        }
        this.gridPilotMenuPressedItem = null;
        if (this.state.gridPilotMenuOpen) this.setState({ gridPilotMenuOpen: false });
    }

    /** True if ``node`` is inside the open GridPilot menu or its trigger. */
    protected gridPilotMenuContains(node: Node): boolean {
        const el = (node instanceof HTMLElement) ? node : node.parentElement;
        return !!(el && el.closest('.opennuts-gridpilot-menu-wrap'));
    }

    /**
     * Persist a GridPilot preference. Same scope policy as the
     * AxisPilot writer -- default to ``User`` so the write succeeds
     * even with no workspace folder open. The matching
     * onPreferenceChanged listener will push the new value into the
     * renderer; we don't mutate the state optimistically.
     */
    protected writeGridPilotPref(key: string, value: unknown): void {
        this.preferences.set(key, value, PreferenceScope.User).catch(err => {
            this.logger.warn('OpenNuts viewer: failed to persist ' + key, err);
        });
    }

    protected setGridPilotPrefBool(key: string, value: boolean): void {
        this.writeGridPilotPref(key, value);
        // Optimistic local update so the checkbox flips immediately
        // without waiting for Theia's preference-changed round-trip.
        const next = { ...this.state.gridPilotPrefs };
        if (key === GRIDPILOT_XY_PREF)      next.xyEnabled = value;
        if (key === GRIDPILOT_YZ_PREF)      next.yzEnabled = value;
        if (key === GRIDPILOT_ZX_PREF)      next.zxEnabled = value;
        if (key === GRIDPILOT_BOUNDED_PREF) next.bounded   = value;
        this.setState({ gridPilotPrefs: next });
        if (this.viewer) this.viewer.setGridOptions(next as GridPilotOptions);
    }

    /**
     * Persist an AxisPilot preference. We default to ``User`` scope so
     * the write succeeds even when no workspace folder is open (the
     * default ``Workspace`` scope rejects with "Unable to write to
     * Workspace Settings" in that case, which is the common no-folder
     * OpenNuts launch path).
     */
    protected writeAxisPilotPref(key: string, value: unknown): void {
        this.preferences.set(key, value, PreferenceScope.User).catch(err => {
            this.logger.warn('OpenNuts viewer: failed to persist ' + key, err);
        });
    }

    protected setAxisPilotPrefBool(key: string, value: boolean): void {
        this.writeAxisPilotPref(key, value);
        const next = { ...this.state.axisPilotPrefs };
        if (key === AXISPILOT_VISIBLE_PREF)        next.visible = value;
        if (key === AXISPILOT_SNAP_DRAG_PREF)      next.snapWhileDragging = value;
        if (key === AXISPILOT_FIT_ON_VIEW_PREF)    next.fitOnViewChange = value;
        this.setState({ axisPilotPrefs: next });
        if (this.axisPilot && key === AXISPILOT_VISIBLE_PREF) this.axisPilot.setVisible(value);
    }

    protected setAxisPilotPrefString(key: string, value: string): void {
        this.writeAxisPilotPref(key, value);
        const next = { ...this.state.axisPilotPrefs };
        if (key === AXISPILOT_FACE_PROJECTION_PREF) {
            next.faceClickProjection = value as 'perspective' | 'orthographic';
        }
        this.setState({ axisPilotPrefs: next });
        // Apply projection sync immediately rather than waiting for
        // the (async) preference-changed event -- otherwise unticking
        // the box leaves the camera in ortho until Theia gets around
        // to firing onPreferenceChanged, which feels laggy.
        if (key === AXISPILOT_FACE_PROJECTION_PREF) this.syncProjectionToPref(next);
    }

    /** Save the current camera as the home view. */
    protected saveCurrentAsHome(): void {
        if (!this.viewer) return;
        this.viewer.snapshotHome();
    }

    /** Animate to the saved home view. */
    protected goHome(): void {
        if (!this.viewer) return;
        this.viewer.goHome();
    }

    /**
     * Re-orient the cube so its FRONT face matches the current view
     * direction. The cube's TOP follows the camera's screen-up so
     * the result reads naturally.
     */
    protected setCurrentAsFront(): void {
        if (!this.viewer) return;
        const dir = this.viewer.getCameraDirWorld();
        const up  = this.viewer.getCameraScreenUpWorld();
        const q = buildCubeOrientation('front', dir, up);
        this.applyCubeOrientation(q);
    }

    /**
     * Re-orient the cube so its TOP face matches the current view
     * direction. The cube's FRONT follows the camera's screen-DOWN so
     * the natural "Front of cube reads at bottom of screen" relation
     * holds when the user later clicks the top face from any view.
     */
    protected setCurrentAsTop(): void {
        if (!this.viewer) return;
        const dir = this.viewer.getCameraDirWorld();
        const up  = this.viewer.getCameraScreenUpWorld();
        // Secondary axis = screen-down, in world.
        const screenDown: Vec3 = [-up[0], -up[1], -up[2]];
        const q = buildCubeOrientation('top', dir, screenDown);
        this.applyCubeOrientation(q);
    }

    /** Reset the cube → world rotation to identity (default labels). */
    protected resetCubeOrientation(): void {
        this.applyCubeOrientation(quatIdentity());
    }

    protected applyCubeOrientation(q: Quat): void {
        this.cubeToWorldQuat = q;
        if (this.axisPilot) this.axisPilot.setCubeOrientation(q);
    }

    // ===============================================================
    // Helpers for the contribution.
    // ===============================================================
    static placeholderMesh(): MeshResult {
        return { positions: [], normals: [], triangles: [], vertex_count: 0, faces: [] };
    }
}
