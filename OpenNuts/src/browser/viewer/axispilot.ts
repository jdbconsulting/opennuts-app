/**
 * The OpenNuts AxisPilot overlay.
 *
 * A self-contained WebGL2 renderer that paints a beveled, labeled
 * navigation cube into a transparent canvas overlaid on top of the
 * main 3D viewer. Behaviourally modelled on Autodesk Fusion 360's
 * ViewCube control (faces / edges / corners are clickable presets,
 * step arrows, roll arrows, drag to orbit, etc.) but renamed to
 * AxisPilot to keep clear of Autodesk's ViewCube trademark.
 *
 *   - Faces / edges / corners are pickable and click-animate the main
 *     camera to the matching orthographic / two-axis / isometric view.
 *   - At a face view, four arrows around the cube step to the four
 *     adjacent faces, and two curved arrows roll the camera 90° in
 *     the screen plane.
 *   - A small home icon at top-left returns to the saved home view.
 *   - The cube can be click-dragged to orbit the main camera; with
 *     "snap while dragging" enabled the camera then animates to the
 *     nearest preset view on release.
 *
 * The cube renders into its own WebGL2 context (a sibling canvas to
 * the main viewer's canvas) so it has zero risk of corrupting the
 * main scene's GL state. It mirrors the main camera's orientation by
 * sampling the renderer's (yaw, pitch, roll) every frame and
 * synthesising a matching small-camera view of an origin-centred
 * cube.
 *
 * Custom orientation: the cube's labels can be re-mapped to any
 * world axis system via ``cubeToWorldQuat`` (a unit quaternion that
 * rotates cube-local outward normals to world directions). The host
 * widget calls ``setCubeOrientation`` after the user invokes
 * "Set current view as Front / Top".
 */

import {
    Mat4,
    Quat,
    Vec3,
    mat4LookAt,
    mat4Perspective,
    quatConjugate,
    quatFromBasis,
    quatIdentity,
    quatRotate,
    vec3Cross,
    vec3Dot,
    vec3Len,
    vec3Normalize,
    vec3Scale,
    vec3Sub,
} from './cube-math';
import {
    BorderEdges,
    CubeGeometry,
    FACE_BASES,
    IndicatorShape,
    REGION,
    Region,
    RegionInfo,
    allCubeRegions,
    buildBorderEdges,
    buildCubeGeometry,
    buildIndicators,
    regionInfo,
} from './axispilot-geometry';
import {
    LabelRenderOptions,
    buildLabelTextureArray,
    updateLabelTextureArray,
} from './axispilot-labels';
import {
    BACKPLATE_FRAG,
    BACKPLATE_VERT,
    BORDER_FRAG,
    BORDER_VERT,
    CUBE_DISPLAY_FRAG,
    CUBE_DISPLAY_VERT,
    CUBE_PICK_FRAG,
    CUBE_PICK_VERT,
    INDICATOR_DISPLAY_FRAG,
    INDICATOR_DISPLAY_VERT,
    INDICATOR_PICK_FRAG,
    INDICATOR_PICK_VERT,
} from './axispilot-shaders';

// ===================================================================
// Public types.
// ===================================================================

/** Minimal main-camera state the cube needs each frame. */
export interface MainViewState {
    yaw:   number;
    pitch: number;
    roll:  number;
}

/**
 * Click target reported back to the host widget. ``regionInfo``
 * resolves the region id to its kind ('face' / 'edge' / 'corner') and
 * outward direction in cube-local space; the widget transforms that
 * direction by ``cubeToWorldQuat`` to obtain a world-space target
 * direction for the camera animation.
 */
export interface CubeClickEvent {
    region:    Region;
    info:      RegionInfo;
}

/** Direction of a face-adjacent step or roll. */
export type StepDir = 'up' | 'down' | 'left' | 'right';
export type RollDir = 'cw' | 'ccw';

/** Constructor options for the AxisPilot. */
export interface AxisPilotOptions {
    /** Element to attach the cube canvas to. The canvas fills the host. */
    host:       HTMLElement;
    /** CSS-pixel size of the cube canvas (square). Default 144. */
    size?:      number;
    /** Provider for the main camera state (called every frame). */
    mainView:   () => MainViewState;
    /** Theme colours; safe defaults provided. */
    theme?:     Partial<AxisPilotTheme>;
}

/**
 * Colour palette for the AxisPilot. Every channel is RGB in [0, 1].
 * ``label`` is the colour of the central face name (FRONT/TOP/...).
 * ``axisX`` / ``axisY`` / ``axisZ`` colour the per-face world-axis
 * compass arms baked into the label texture; ``arrow`` / ``home``
 * tints style the 2D indicator overlay. ``faceAlpha`` is the alpha
 * applied to the cube body (labels stay opaque), and ``border``
 * is the colour of the seam lines drawn between regions.
 */
export interface AxisPilotTheme {
    background:     [number, number, number, number]; // backplate fill (RGBA)
    backplateRadius: number;                          // 0..1, fraction of half min(w,h)
    face:           Vec3;
    edge:           Vec3;
    corner:         Vec3;
    hover:          Vec3;
    label:          Vec3;
    axisX:          Vec3;
    axisY:          Vec3;
    axisZ:          Vec3;
    arrow:          Vec3;
    arrowHover:     Vec3;
    homeBody:       Vec3;
    homeRoof:       Vec3;
    homeHover:      Vec3;
    /** Cube body alpha, 0..1. 1 = opaque, ~0.7 = nicely translucent. */
    faceAlpha:      number;
    /** Seam line colour drawn between face / chamfer / corner regions. */
    border:         [number, number, number, number]; // RGBA
}

const DEFAULT_THEME: AxisPilotTheme = {
    background:      [0.95, 0.96, 0.98, 0.85],
    backplateRadius: 0.92,
    face:            [0.86, 0.88, 0.92],
    edge:            [0.74, 0.78, 0.84],
    corner:          [0.62, 0.68, 0.76],
    hover:           [0.30, 0.62, 0.95],
    label:           [0.18, 0.22, 0.30],
    // CAD-style axis palette. Vivid enough to stand out against the
    // light face fill, but not pure 100% saturation so the cube still
    // reads as the dominant element.
    axisX:           [0.84, 0.18, 0.18],
    axisY:           [0.18, 0.62, 0.22],
    axisZ:           [0.18, 0.42, 0.92],
    arrow:           [0.42, 0.46, 0.55],
    arrowHover:      [0.20, 0.55, 0.95],
    homeBody:        [0.42, 0.46, 0.55],
    homeRoof:        [0.30, 0.34, 0.42],
    homeHover:       [0.20, 0.55, 0.95],
    faceAlpha:       0.78,
    border:          [0.18, 0.20, 0.26, 1.0],
};

// ===================================================================
// Constants.
// ===================================================================

/**
 * Cosine threshold above which the camera direction (in cube-local
 * space) is considered "aligned with this face's outward normal".
 * Inside this cone we show the face-adjacent arrows; outside, only
 * the cube, home and roll arrows are visible. cos(22°) ≈ 0.927 is
 * a forgiving threshold: small drifts off a snapped face view still
 * show the arrows, but oblique / corner / edge views correctly hide
 * them (since stepping "to the next face" doesn't make sense from
 * those views).
 */
const FACE_ALIGN_COS = Math.cos((22 * Math.PI) / 180);

/** Pixel slop above which a press+release is treated as a drag, not a click. */
const CLICK_SLOP_PX = 4;

/**
 * CSS-pixel side length used for each layer of the per-face label
 * texture array. The ``axispilot-labels`` module multiplies this by
 * the device pixel ratio internally so labels stay sharp on hi-DPI.
 */
const LABEL_TEXTURE_SIZE = 256;

/** Minimum pixels between two pointer-move events for orbit gain to apply. */
const ORBIT_GAIN = (Math.PI * 2.5) / 180;  // radians per pixel

/**
 * Cube-driven animation durations consumed by the host widget. Kept
 * here so the cube's "feel" is tweakable in one place; the widget
 * imports them when calling ``viewer.animateTo``.
 */
export const CLICK_ANIM_MS = 480;
export const SNAP_ANIM_MS  = 320;

// ===================================================================
// Small private helpers.
// ===================================================================

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
    const s = gl.createShader(type);
    if (!s) throw new Error('axispilot: createShader returned null');
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error('axispilot: shader compile failed: ' + (log ?? '<no log>'));
    }
    return s;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    const p = gl.createProgram();
    if (!p) throw new Error('axispilot: createProgram returned null');
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(p);
        gl.deleteProgram(p);
        throw new Error('axispilot: program link failed: ' + (log ?? '<no log>'));
    }
    return p;
}

function uniform(gl: WebGL2RenderingContext, p: WebGLProgram, name: string): WebGLUniformLocation {
    const u = gl.getUniformLocation(p, name);
    if (!u) throw new Error('axispilot: uniform ' + name + ' missing');
    return u;
}

/**
 * Convert an orbit (yaw, pitch, roll) triple into the camera's
 * (forward, right, up) basis in world space. Mirrors the main
 * renderer's ``cameraFrame`` so the cube and the main view stay
 * in lockstep through pole crossings + rolls.
 */
function viewBasis(yaw: number, pitch: number, roll: number): { forward: Vec3; right: Vec3; up: Vec3 } {
    const cy = Math.cos(yaw),   sy = Math.sin(yaw);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const dir: Vec3 = [cp * sy, sp, cp * cy];
    const forward: Vec3 = vec3Normalize([-dir[0], -dir[1], -dir[2]]);
    const worldUp: Vec3 = cp >= 0 ? [0, 1, 0] : [0, -1, 0];
    let right = vec3Cross(forward, worldUp);
    if (vec3Len(right) < 1e-9) right = [cy, 0, -sy];
    right = vec3Normalize(right);
    let up = vec3Normalize(vec3Cross(right, forward));
    if (roll !== 0) {
        const cr = Math.cos(roll), sr = Math.sin(roll);
        const newRight: Vec3 = [
            right[0]*cr + up[0]*sr, right[1]*cr + up[1]*sr, right[2]*cr + up[2]*sr,
        ];
        const newUp: Vec3 = [
            -right[0]*sr + up[0]*cr, -right[1]*sr + up[1]*cr, -right[2]*sr + up[2]*cr,
        ];
        right = newRight;
        up    = newUp;
    }
    return { forward, right, up };
}

/**
 * 3x3 rotation matrix → mat4 (column-major). Used to apply the
 * cubeToWorldQuat as a model transform on the cube.
 */
function quatToMat4(q: Quat): Mat4 {
    const x = q[0], y = q[1], z = q[2], w = q[3];
    const xx = x*x, yy = y*y, zz = z*z;
    const xy = x*y, xz = x*z, yz = y*z;
    const wx = w*x, wy = w*y, wz = w*z;
    const m = new Float32Array(16);
    m[0]  = 1 - 2*(yy + zz); m[1]  =     2*(xy + wz); m[2]  =     2*(xz - wy); m[3]  = 0;
    m[4]  =     2*(xy - wz); m[5]  = 1 - 2*(xx + zz); m[6]  =     2*(yz + wx); m[7]  = 0;
    m[8]  =     2*(xz + wy); m[9]  =     2*(yz - wx); m[10] = 1 - 2*(xx + yy); m[11] = 0;
    m[12] = 0;               m[13] = 0;               m[14] = 0;               m[15] = 1;
    return m;
}

/** Construct a 3x3 normal-matrix uniform from a model rotation (the
 * cube has no scaling so the model matrix's upper 3x3 IS the normal
 * matrix; we just unpack column-major into a packed 9-float array). */
function normalMatFromModel(m: Mat4): Float32Array {
    const out = new Float32Array(9);
    out[0] = m[0]; out[1] = m[1]; out[2] = m[2];
    out[3] = m[4]; out[4] = m[5]; out[5] = m[6];
    out[6] = m[8]; out[7] = m[9]; out[8] = m[10];
    return out;
}

// ===================================================================
// AxisPilot.
// ===================================================================

export class AxisPilot {
    /** The cube's transparent overlay canvas. Public so the host can
     * style it / measure it (size, position) without poking at the
     * internals. */
    readonly canvas: HTMLCanvasElement;

    protected readonly gl: WebGL2RenderingContext;
    protected readonly mainView: () => MainViewState;
    protected theme: AxisPilotTheme;
    protected sizePx: number;

    // ---- Programs ------------------------------------------------------
    protected cubeDispProgram!: WebGLProgram;
    protected cubePickProgram!: WebGLProgram;
    protected indDispProgram!:  WebGLProgram;
    protected indPickProgram!:  WebGLProgram;
    protected backplateProgram!: WebGLProgram;
    protected borderProgram!:   WebGLProgram;

    // Cube uniform locations.
    protected u_cube_view!:        WebGLUniformLocation;
    protected u_cube_proj!:        WebGLUniformLocation;
    protected u_cube_model!:       WebGLUniformLocation;
    protected u_cube_normal_mat!:  WebGLUniformLocation;
    protected u_cube_camera_pos!:  WebGLUniformLocation;
    protected u_cube_labels!:      WebGLUniformLocation;
    protected u_cube_hover_region!:WebGLUniformLocation;
    protected u_cube_face_color!:  WebGLUniformLocation;
    protected u_cube_edge_color!:  WebGLUniformLocation;
    protected u_cube_corner_color!:WebGLUniformLocation;
    protected u_cube_hover_color!: WebGLUniformLocation;
    protected u_cube_face_alpha!:  WebGLUniformLocation;

    // Cube pick uniforms.
    protected u_pick_view!:  WebGLUniformLocation;
    protected u_pick_proj!:  WebGLUniformLocation;
    protected u_pick_model!: WebGLUniformLocation;

    // Border line uniforms.
    protected u_border_view!:   WebGLUniformLocation;
    protected u_border_proj!:   WebGLUniformLocation;
    protected u_border_model!:  WebGLUniformLocation;
    protected u_border_color!:  WebGLUniformLocation;
    protected u_border_z_bias!: WebGLUniformLocation;

    // Indicator display uniforms.
    protected u_ind_canvas_size!:       WebGLUniformLocation;
    protected u_ind_hover_region!:      WebGLUniformLocation;
    protected u_ind_arrow_color!:       WebGLUniformLocation;
    protected u_ind_arrow_hover_color!: WebGLUniformLocation;
    protected u_ind_home_body_color!:   WebGLUniformLocation;
    protected u_ind_home_roof_color!:   WebGLUniformLocation;
    protected u_ind_home_hover_color!:  WebGLUniformLocation;

    // Indicator pick uniforms.
    protected u_ind_pick_canvas_size!:  WebGLUniformLocation;

    // Backplate uniforms.
    protected u_bp_color!:    WebGLUniformLocation;
    protected u_bp_radius!:   WebGLUniformLocation;
    protected u_bp_softness!: WebGLUniformLocation;

    // ---- Geometry ------------------------------------------------------
    //
    // A single beveled-cube mesh drives both display and picking. Every
    // face fragment carries its face region, every edge chamfer its
    // edge region, every corner triangle its corner region -- so the
    // pick rule is just "you select whatever region's pixel is under
    // the cursor". The visible chamfer width is what makes the edge
    // and corner targets large enough to hit; ``DISPLAY_BEVEL`` is
    // tuned so they read as deliberate beveled regions rather than
    // thin slivers even at face views.
    protected cubeGeo!: CubeGeometry;
    protected cubeVao!: WebGLVertexArrayObject;
    protected cubeVbo!: WebGLBuffer;
    protected cubeIbo!: WebGLBuffer;
    /** Region-border line VAO + VBO + segment count. Same model
     *  matrix as the cube; rendered after the cube body so the
     *  seams sit visually on top of the (semi-transparent) faces. */
    protected borderVao!:    WebGLVertexArrayObject;
    protected borderVbo!:    WebGLBuffer;
    protected borderCount = 0;
    protected indVao!:  WebGLVertexArrayObject;
    protected indVbo!:  WebGLBuffer;
    protected indIbo!:  WebGLBuffer;
    protected indShapes: IndicatorShape[] = [];
    /** Per-indicator-shape index ranges so the renderer can skip
     * shapes whose ``visibleAt`` predicate returns false. */
    protected indRanges: Array<{ region: Region; start: number; count: number }> = [];
    /** Empty VAO used by the backplate fullscreen-triangle shader. */
    protected emptyVao!: WebGLVertexArrayObject;

    // ---- Pick FBO ------------------------------------------------------
    protected pickFb?:    WebGLFramebuffer;
    protected pickColor?: WebGLTexture;
    protected pickDepth?: WebGLRenderbuffer;
    protected pickW = 0;
    protected pickH = 0;

    // ---- Labels --------------------------------------------------------
    protected labelTex!: WebGLTexture;

    // ---- State ---------------------------------------------------------
    /** Cube-local-to-world rotation for label remapping. */
    protected cubeToWorld: Quat = quatIdentity();
    protected hoverRegion: Region = REGION.NONE;
    protected visible = true;
    protected disposed = false;
    protected rafHandle = 0;
    protected dirty = true;

    // ---- Pointer interaction ------------------------------------------
    protected pointer: {
        id: number;
        downX: number; downY: number;
        lastX: number; lastY: number;
        downRegion: Region;
        dragging: boolean;
    } | null = null;

    // ---- Event callbacks (set by the host widget) ---------------------
    onClickRegion: ((e: CubeClickEvent) => void) | null = null;
    onClickArrow:  ((dir: StepDir) => void) | null = null;
    onClickRoll:   ((dir: RollDir) => void) | null = null;
    onClickHome:   (() => void) | null = null;
    onOrbitDelta:  ((yawRad: number, pitchRad: number) => void) | null = null;
    onOrbitDragEnd: (() => void) | null = null;

    constructor(opts: AxisPilotOptions) {
        const size = opts.size ?? 144;
        this.sizePx   = size;
        this.mainView = opts.mainView;
        this.theme    = { ...DEFAULT_THEME, ...(opts.theme ?? {}) };

        const canvas = document.createElement('canvas');
        canvas.className = 'opennuts-axispilot-canvas';
        canvas.style.width  = size + 'px';
        canvas.style.height = size + 'px';
        canvas.style.position = 'absolute';
        canvas.style.top    = '8px';
        canvas.style.right  = '8px';
        canvas.style.pointerEvents = 'auto';
        canvas.style.touchAction   = 'none';
        canvas.tabIndex = -1;
        const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, premultipliedAlpha: true });
        if (!gl) throw new Error('axispilot: WebGL2 unavailable');
        this.canvas = canvas;
        this.gl     = gl;

        opts.host.appendChild(canvas);

        this.initGl();
        this.attachPointerEvents();
        this.startLoop();
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        cancelAnimationFrame(this.rafHandle);
        this.detachPointerEvents();
        const gl = this.gl;
        if (this.cubeVao) gl.deleteVertexArray(this.cubeVao);
        if (this.cubeVbo) gl.deleteBuffer(this.cubeVbo);
        if (this.cubeIbo) gl.deleteBuffer(this.cubeIbo);
        if (this.borderVao) gl.deleteVertexArray(this.borderVao);
        if (this.borderVbo) gl.deleteBuffer(this.borderVbo);
        if (this.indVao)  gl.deleteVertexArray(this.indVao);
        if (this.indVbo)  gl.deleteBuffer(this.indVbo);
        if (this.indIbo)  gl.deleteBuffer(this.indIbo);
        if (this.emptyVao) gl.deleteVertexArray(this.emptyVao);
        if (this.labelTex) gl.deleteTexture(this.labelTex);
        if (this.cubeDispProgram)  gl.deleteProgram(this.cubeDispProgram);
        if (this.cubePickProgram)  gl.deleteProgram(this.cubePickProgram);
        if (this.indDispProgram)   gl.deleteProgram(this.indDispProgram);
        if (this.indPickProgram)   gl.deleteProgram(this.indPickProgram);
        if (this.backplateProgram) gl.deleteProgram(this.backplateProgram);
        if (this.borderProgram)    gl.deleteProgram(this.borderProgram);
        if (this.pickFb)    gl.deleteFramebuffer(this.pickFb);
        if (this.pickColor) gl.deleteTexture(this.pickColor);
        if (this.pickDepth) gl.deleteRenderbuffer(this.pickDepth);
        if (this.canvas.parentElement) this.canvas.parentElement.removeChild(this.canvas);
    }

    /** Show or hide the cube. The canvas keeps its position regardless. */
    setVisible(v: boolean): void {
        if (this.visible === v) return;
        this.visible = v;
        this.canvas.style.display = v ? 'block' : 'none';
        this.dirty = true;
    }

    isVisible(): boolean { return this.visible; }

    /** Re-size the cube canvas. Regenerates indicator geometry to match. */
    setSize(px: number): void {
        if (this.sizePx === px) return;
        this.sizePx = px;
        this.canvas.style.width  = px + 'px';
        this.canvas.style.height = px + 'px';
        this.rebuildIndicators();
        this.dirty = true;
    }

    /** Currently configured cube size in CSS pixels. */
    getSize(): number { return this.sizePx; }

    /**
     * Replace the cube → world rotation. Default identity. Also
     * regenerates the per-face label texture so the world-axis
     * compass on each face stays correct after a remap (e.g. the
     * user invokes "Set Current view as Front" / "Set Current view
     * as Top"). The face *names* don't move -- they're tied to
     * cube-local faces -- but the X/Y/Z arrows do.
     */
    setCubeOrientation(q: Quat): void {
        this.cubeToWorld = [q[0], q[1], q[2], q[3]];
        this.rebuildLabelTexture();
        this.dirty = true;
    }

    getCubeOrientation(): Quat {
        return [this.cubeToWorld[0], this.cubeToWorld[1], this.cubeToWorld[2], this.cubeToWorld[3]];
    }

    /** Force a redraw on the next RAF tick. */
    markDirty(): void { this.dirty = true; }

    /**
     * Re-rasterise every face label layer using the current
     * ``cubeToWorld`` orientation and theme. Cheap (six small
     * Canvas2D draws) and only triggered on orientation changes,
     * so we don't bother caching.
     */
    protected rebuildLabelTexture(): void {
        if (!this.labelTex) return;
        updateLabelTextureArray(this.gl, this.labelTex, LABEL_TEXTURE_SIZE, this.labelOptions());
    }

    /** Snapshot of the inputs ``axispilot-labels`` needs to render. */
    protected labelOptions(): LabelRenderOptions {
        return {
            cubeToWorld: this.cubeToWorld,
            nameColor:   this.theme.label,
            axisX:       this.theme.axisX,
            axisY:       this.theme.axisY,
            axisZ:       this.theme.axisZ,
        };
    }

    // ===============================================================
    // GL initialisation.
    // ===============================================================

    protected initGl(): void {
        const gl = this.gl;
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
        gl.frontFace(gl.CCW);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

        // Programs.
        this.cubeDispProgram = linkProgram(gl, CUBE_DISPLAY_VERT, CUBE_DISPLAY_FRAG);
        this.cubePickProgram = linkProgram(gl, CUBE_PICK_VERT, CUBE_PICK_FRAG);
        this.indDispProgram  = linkProgram(gl, INDICATOR_DISPLAY_VERT, INDICATOR_DISPLAY_FRAG);
        this.indPickProgram  = linkProgram(gl, INDICATOR_PICK_VERT, INDICATOR_PICK_FRAG);
        this.backplateProgram = linkProgram(gl, BACKPLATE_VERT, BACKPLATE_FRAG);
        this.borderProgram   = linkProgram(gl, BORDER_VERT, BORDER_FRAG);

        this.u_cube_view         = uniform(gl, this.cubeDispProgram, 'u_view');
        this.u_cube_proj         = uniform(gl, this.cubeDispProgram, 'u_proj');
        this.u_cube_model        = uniform(gl, this.cubeDispProgram, 'u_model');
        this.u_cube_normal_mat   = uniform(gl, this.cubeDispProgram, 'u_normal_mat');
        this.u_cube_camera_pos   = uniform(gl, this.cubeDispProgram, 'u_camera_pos');
        this.u_cube_labels       = uniform(gl, this.cubeDispProgram, 'u_labels');
        this.u_cube_hover_region = uniform(gl, this.cubeDispProgram, 'u_hover_region');
        this.u_cube_face_color   = uniform(gl, this.cubeDispProgram, 'u_face_color');
        this.u_cube_edge_color   = uniform(gl, this.cubeDispProgram, 'u_edge_color');
        this.u_cube_corner_color = uniform(gl, this.cubeDispProgram, 'u_corner_color');
        this.u_cube_hover_color  = uniform(gl, this.cubeDispProgram, 'u_hover_color');
        this.u_cube_face_alpha   = uniform(gl, this.cubeDispProgram, 'u_face_alpha');

        this.u_pick_view  = uniform(gl, this.cubePickProgram, 'u_view');
        this.u_pick_proj  = uniform(gl, this.cubePickProgram, 'u_proj');
        this.u_pick_model = uniform(gl, this.cubePickProgram, 'u_model');

        this.u_border_view   = uniform(gl, this.borderProgram, 'u_view');
        this.u_border_proj   = uniform(gl, this.borderProgram, 'u_proj');
        this.u_border_model  = uniform(gl, this.borderProgram, 'u_model');
        this.u_border_color  = uniform(gl, this.borderProgram, 'u_color');
        this.u_border_z_bias = uniform(gl, this.borderProgram, 'u_z_bias');

        this.u_ind_canvas_size       = uniform(gl, this.indDispProgram, 'u_canvas_size');
        this.u_ind_hover_region      = uniform(gl, this.indDispProgram, 'u_hover_region');
        this.u_ind_arrow_color       = uniform(gl, this.indDispProgram, 'u_arrow_color');
        this.u_ind_arrow_hover_color = uniform(gl, this.indDispProgram, 'u_arrow_hover_color');
        this.u_ind_home_body_color   = uniform(gl, this.indDispProgram, 'u_home_body_color');
        this.u_ind_home_roof_color   = uniform(gl, this.indDispProgram, 'u_home_roof_color');
        this.u_ind_home_hover_color  = uniform(gl, this.indDispProgram, 'u_home_hover_color');

        this.u_ind_pick_canvas_size = uniform(gl, this.indPickProgram, 'u_canvas_size');

        this.u_bp_color    = uniform(gl, this.backplateProgram, 'u_color');
        this.u_bp_radius   = uniform(gl, this.backplateProgram, 'u_radius');
        this.u_bp_softness = uniform(gl, this.backplateProgram, 'u_softness');

        // Chunky chamfers so corners and edges have meaningful screen
        // area at every view angle. The face quad is correspondingly
        // smaller (each face spans ``[-(s-b), +(s-b)]`` in face-plane
        // coordinates) but still dominates the silhouette -- corners
        // and edges read as deliberate, hittable beveled regions.
        const DISPLAY_BEVEL = 0.35;
        this.cubeGeo = buildCubeGeometry(1.0, DISPLAY_BEVEL);
        const dispBufs = this.uploadCubeGeometryInto(this.cubeGeo);
        this.cubeVao = dispBufs.vao;
        this.cubeVbo = dispBufs.vbo;
        this.cubeIbo = dispBufs.ibo;
        this.uploadBorderEdges(buildBorderEdges(this.cubeGeo));
        this.rebuildIndicators();

        const empty = gl.createVertexArray();
        if (!empty) throw new Error('axispilot: createVertexArray returned null');
        this.emptyVao = empty;

        this.labelTex = buildLabelTextureArray(gl, LABEL_TEXTURE_SIZE, this.labelOptions());
    }

    /**
     * Upload one ``CubeGeometry`` into a fresh VAO/VBO/IBO triple
     * with the cube vertex layout the cube + pick programs expect.
     * Used twice: once for the display mesh and once for the (more
     * chamfered) pick mesh.
     */
    protected uploadCubeGeometryInto(geo: CubeGeometry): {
        vao: WebGLVertexArrayObject;
        vbo: WebGLBuffer;
        ibo: WebGLBuffer;
    } {
        const gl = this.gl;
        const vao = gl.createVertexArray();
        const vbo = gl.createBuffer();
        const ibo = gl.createBuffer();
        if (!vao || !vbo || !ibo) throw new Error('axispilot: GL alloc failed');

        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, geo.vertices, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, geo.stride, geo.offsetPosition);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 3, gl.FLOAT, false, geo.stride, geo.offsetNormal);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 2, gl.FLOAT, false, geo.stride, geo.offsetUv);
        gl.enableVertexAttribArray(3);
        gl.vertexAttribPointer(3, 1, gl.FLOAT, false, geo.stride, geo.offsetRegion);
        gl.enableVertexAttribArray(4);
        gl.vertexAttribPointer(4, 1, gl.FLOAT, false, geo.stride, geo.offsetFaceIdx);

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geo.indices, gl.STATIC_DRAW);
        gl.bindVertexArray(null);
        return { vao, vbo, ibo };
    }

    /**
     * Upload region-border line geometry into a dedicated VAO+VBO so
     * the seam draw call uses a tiny vertex format (``a_position``
     * only) instead of stepping through the full cube vertex layout.
     */
    protected uploadBorderEdges(edges: BorderEdges): void {
        const gl = this.gl;
        const vao = gl.createVertexArray();
        const vbo = gl.createBuffer();
        if (!vao || !vbo) throw new Error('axispilot: border GL alloc failed');

        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, edges.positions, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
        gl.bindVertexArray(null);

        this.borderVao   = vao;
        this.borderVbo   = vbo;
        this.borderCount = edges.segmentCount;
    }

    /**
     * Rebuild the indicator VAO + buffers for the current cube size.
     * Each indicator's shape vertex coords are in CSS pixels relative
     * to the canvas centre; the vertex shader maps to NDC using the
     * uniform ``u_canvas_size``.
     */
    protected rebuildIndicators(): void {
        const gl = this.gl;
        this.indShapes = buildIndicators(this.sizePx);

        // Pack all indicator vertices into one VBO; collect the
        // (start, count) ranges so the renderer can skip shapes whose
        // ``visibleAt`` returns false (we do that by re-uploading the
        // indices each frame, which is cheap because the buffer is small).
        const verts: number[] = [];
        const indices: number[] = [];
        this.indRanges = [];
        let baseVert = 0;
        for (const s of this.indShapes) {
            const start = indices.length;
            for (const v of s.vertices) {
                verts.push(v.px, v.py, v.region, v.palette);
            }
            for (const i of s.indices) {
                indices.push(baseVert + i);
            }
            baseVert += s.vertices.length;
            this.indRanges.push({ region: s.region, start, count: s.indices.length });
        }

        if (this.indVao) gl.deleteVertexArray(this.indVao);
        if (this.indVbo) gl.deleteBuffer(this.indVbo);
        if (this.indIbo) gl.deleteBuffer(this.indIbo);

        const vao = gl.createVertexArray();
        const vbo = gl.createBuffer();
        const ibo = gl.createBuffer();
        if (!vao || !vbo || !ibo) throw new Error('axispilot: GL alloc failed');
        this.indVao = vao;
        this.indVbo = vbo;
        this.indIbo = ibo;

        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
        const stride = 4 * 4;
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 1, gl.FLOAT, false, stride, 8);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 12);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
        gl.bindVertexArray(null);

        // Cache the full index list so the visibility filter can pick
        // out which slices to draw without rebuilding.
        this.indAllIndices = new Uint16Array(indices);
    }
    protected indAllIndices: Uint16Array = new Uint16Array(0);

    // ===============================================================
    // Render loop.
    // ===============================================================

    protected startLoop(): void {
        const tick = () => {
            if (this.disposed) return;
            this.syncSize();
            // Always redraw: the cube tracks the main camera's
            // (yaw,pitch,roll) which can change between frames without
            // a dirty flag flip. Rendering cost is tiny (44 tris + a
            // handful of indicators), so the simple path wins.
            if (this.visible) this.draw();
            this.dirty = false;
            this.rafHandle = requestAnimationFrame(tick);
        };
        this.rafHandle = requestAnimationFrame(tick);
    }

    /** Sync the canvas's drawing buffer size with its CSS size. */
    protected syncSize(): boolean {
        const cssW = this.canvas.clientWidth | 0;
        const cssH = this.canvas.clientHeight | 0;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.floor(cssW * dpr));
        const h = Math.max(1, Math.floor(cssH * dpr));
        if (this.canvas.width === w && this.canvas.height === h) return false;
        this.canvas.width  = w;
        this.canvas.height = h;
        return true;
    }

    /**
     * Compute the cube's frontal-face index (0..5) given the current
     * main view. Returns -1 if no face is within ``FACE_ALIGN_COS`` of
     * the camera direction (so the indicator visibility predicate
     * hides arrows + roll on oblique views).
     *
     * The check is done in cube-local space so a custom
     * ``cubeToWorld`` rotates the labels correctly: the camera dir
     * (target → eye) in world is transformed by the inverse of
     * ``cubeToWorld`` to get its cube-local direction; the closest
     * cube-local face normal then identifies the visible face.
     */
    protected frontalFaceIndex(view: MainViewState): number {
        const basis = viewBasis(view.yaw, view.pitch, view.roll);
        // Camera direction (target → eye) is opposite of forward.
        const camDirWorld: Vec3 = [
            -basis.forward[0], -basis.forward[1], -basis.forward[2],
        ];
        const camDirCube = quatRotate(quatConjugate(this.cubeToWorld), camDirWorld);
        let bestI = -1;
        let bestDot = FACE_ALIGN_COS;
        for (let i = 0; i < FACE_BASES.length; ++i) {
            const d = vec3Dot(FACE_BASES[i].normal, camDirCube);
            if (d > bestDot) { bestDot = d; bestI = i; }
        }
        return bestI;
    }

    protected draw(): void {
        const gl = this.gl;
        const w = this.canvas.width, h = this.canvas.height;
        const cssW = this.canvas.clientWidth, cssH = this.canvas.clientHeight;
        const view = this.mainView();

        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, w, h);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

        // ---- Backplate (no depth test) ---------------------------------
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        gl.useProgram(this.backplateProgram);
        gl.uniform4f(this.u_bp_color,
            this.theme.background[0], this.theme.background[1],
            this.theme.background[2], this.theme.background[3]);
        gl.uniform1f(this.u_bp_radius,   this.theme.backplateRadius);
        gl.uniform1f(this.u_bp_softness, 0.018);
        gl.bindVertexArray(this.emptyVao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.CULL_FACE);
        gl.clear(gl.DEPTH_BUFFER_BIT);

        // ---- Cube ------------------------------------------------------
        const { proj, viewMat, modelMat, eyeWorld } = this.buildMatrices(view);
        gl.useProgram(this.cubeDispProgram);
        gl.uniformMatrix4fv(this.u_cube_proj,  false, proj);
        gl.uniformMatrix4fv(this.u_cube_view,  false, viewMat);
        gl.uniformMatrix4fv(this.u_cube_model, false, modelMat);
        gl.uniformMatrix3fv(this.u_cube_normal_mat, false, normalMatFromModel(modelMat));
        gl.uniform3f(this.u_cube_camera_pos, eyeWorld[0], eyeWorld[1], eyeWorld[2]);
        gl.uniform1f(this.u_cube_hover_region, this.hoverRegion);
        gl.uniform3f(this.u_cube_face_color,   this.theme.face[0],   this.theme.face[1],   this.theme.face[2]);
        gl.uniform3f(this.u_cube_edge_color,   this.theme.edge[0],   this.theme.edge[1],   this.theme.edge[2]);
        gl.uniform3f(this.u_cube_corner_color, this.theme.corner[0], this.theme.corner[1], this.theme.corner[2]);
        gl.uniform3f(this.u_cube_hover_color,  this.theme.hover[0],  this.theme.hover[1],  this.theme.hover[2]);
        gl.uniform1f(this.u_cube_face_alpha,   this.theme.faceAlpha);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.labelTex);
        gl.uniform1i(this.u_cube_labels, 0);
        gl.bindVertexArray(this.cubeVao);
        gl.drawElements(gl.TRIANGLES, this.cubeGeo.indices.length, gl.UNSIGNED_SHORT, 0);
        gl.bindVertexArray(null);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);

        // ---- Region borders --------------------------------------------
        //
        // Drawn after the cube body so they sit on top, with a tiny
        // camera-side z-bias so they win the depth test against the
        // face fragments at the same screen position. Hidden seams
        // (back of cube) still fail the depth test and don't show,
        // matching the cube's silhouette without an extra HSR pass.
        if (this.borderCount > 0) {
            gl.useProgram(this.borderProgram);
            gl.uniformMatrix4fv(this.u_border_proj,  false, proj);
            gl.uniformMatrix4fv(this.u_border_view,  false, viewMat);
            gl.uniformMatrix4fv(this.u_border_model, false, modelMat);
            gl.uniform4f(this.u_border_color,
                this.theme.border[0], this.theme.border[1],
                this.theme.border[2], this.theme.border[3]);
            gl.uniform1f(this.u_border_z_bias, 0.0008);
            gl.bindVertexArray(this.borderVao);
            gl.lineWidth(1);
            gl.drawArrays(gl.LINES, 0, this.borderCount * 2);
            gl.bindVertexArray(null);
        }

        // ---- Indicators (2D NDC; depth off) ----------------------------
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        const indState = this.computeIndicatorState(view);
        const visibleIndices = this.collectVisibleIndicatorIndices(indState);
        if (visibleIndices.length > 0) {
            gl.bindVertexArray(this.indVao);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indIbo);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, visibleIndices, gl.DYNAMIC_DRAW);

            gl.useProgram(this.indDispProgram);
            gl.uniform2f(this.u_ind_canvas_size, cssW, cssH);
            gl.uniform1f(this.u_ind_hover_region, this.hoverRegion);
            gl.uniform3f(this.u_ind_arrow_color,       this.theme.arrow[0],      this.theme.arrow[1],      this.theme.arrow[2]);
            gl.uniform3f(this.u_ind_arrow_hover_color, this.theme.arrowHover[0], this.theme.arrowHover[1], this.theme.arrowHover[2]);
            gl.uniform3f(this.u_ind_home_body_color,   this.theme.homeBody[0],   this.theme.homeBody[1],   this.theme.homeBody[2]);
            gl.uniform3f(this.u_ind_home_roof_color,   this.theme.homeRoof[0],   this.theme.homeRoof[1],   this.theme.homeRoof[2]);
            gl.uniform3f(this.u_ind_home_hover_color,  this.theme.homeHover[0],  this.theme.homeHover[1],  this.theme.homeHover[2]);
            gl.drawElements(gl.TRIANGLES, visibleIndices.length, gl.UNSIGNED_SHORT, 0);
            gl.bindVertexArray(null);
        }
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.CULL_FACE);
    }

    /**
     * Collect the indicator index buffer slice for shapes whose
     * ``visibleAt`` predicate returns true. Uses ``indAllIndices`` as
     * the source so we never have to re-walk the per-shape arrays at
     * frame time.
     */
    protected collectVisibleIndicatorIndices(state: {
        frontalFace: number;
        horizontalAxisAligned: boolean;
        verticalAxisAligned:   boolean;
    }): Uint16Array {
        let total = 0;
        for (let i = 0; i < this.indShapes.length; ++i) {
            if (this.indShapes[i].visibleAt(state)) total += this.indRanges[i].count;
        }
        const out = new Uint16Array(total);
        let dst = 0;
        for (let i = 0; i < this.indShapes.length; ++i) {
            if (!this.indShapes[i].visibleAt(state)) continue;
            const r = this.indRanges[i];
            out.set(this.indAllIndices.subarray(r.start, r.start + r.count), dst);
            dst += r.count;
        }
        return out;
    }

    /**
     * Compute the indicator-state flags for the current view: which
     * face (if any) is most-frontal, plus whether the camera's
     * screen-right / screen-up axes are aligned with a cube principal
     * axis (in cube-local space). The face-step arrow visibility
     * predicates use these flags to light up at face *and* edge views.
     */
    protected computeIndicatorState(view: MainViewState): {
        frontalFace: number;
        horizontalAxisAligned: boolean;
        verticalAxisAligned:   boolean;
    } {
        const basis = viewBasis(view.yaw, view.pitch, view.roll);
        const inv   = quatConjugate(this.cubeToWorld);
        const rightCube = quatRotate(inv, basis.right);
        const upCube    = quatRotate(inv, basis.up);
        // "Aligned with a cube principal axis" means one component is
        // ≈±1 and the other two are ≈0. cos(8°) ≈ 0.99 is forgiving
        // enough that drifts off a snapped face / edge view still
        // count, but oblique / corner views are correctly rejected.
        const AXIS_DOT_THRESH = 0.99;
        const isAxisAligned = (v: Vec3): boolean =>
            Math.max(Math.abs(v[0]), Math.abs(v[1]), Math.abs(v[2])) > AXIS_DOT_THRESH;
        return {
            frontalFace:           this.frontalFaceIndex(view),
            horizontalAxisAligned: isAxisAligned(rightCube),
            verticalAxisAligned:   isAxisAligned(upCube),
        };
    }

    /**
     * Compose the cube's view + projection + model matrices from the
     * current main view state. The cube camera mirrors the main
     * camera's (forward, up) basis but at a fixed cube-canvas
     * distance so the cube fills its viewport regardless of zoom.
     */
    protected buildMatrices(view: MainViewState): {
        proj: Mat4; viewMat: Mat4; modelMat: Mat4; eyeWorld: Vec3;
    } {
        const w = this.canvas.width, h = this.canvas.height;
        const aspect = w / Math.max(1, h);
        // Cube radius (world units in cube space). The camera distance
        // is set so a 45° fovY frames the rotated cube comfortably
        // even at corner views (where the diagonal extent is √3 ≈ 1.73
        // half-sides).
        const cubeDist = 4.5;
        const fovY = Math.PI / 4;
        const proj = mat4Perspective(fovY, aspect, cubeDist - 2.5, cubeDist + 2.5);

        // The cube's screen-space orientation matches the main
        // camera's: identical (yaw, pitch, roll) in cube space.
        const basis = viewBasis(view.yaw, view.pitch, view.roll);
        // Eye sits opposite to forward, looking at origin. cube model
        // applies the cubeToWorld rotation so labels track the user's
        // custom orientation.
        const eye: Vec3 = vec3Scale([-basis.forward[0], -basis.forward[1], -basis.forward[2]], cubeDist);
        const viewMat = mat4LookAt(eye, [0, 0, 0], basis.up);
        const modelMat = quatToMat4(this.cubeToWorld);
        return { proj, viewMat, modelMat, eyeWorld: eye };
    }

    // ===============================================================
    // Picking.
    //
    // We render the cube + indicators into a small RGBA32F-backed FBO
    // (one channel populated with the region id) and read a single
    // pixel under the cursor. The cube and indicators share the FBO
    // because their region IDs don't overlap.
    // ===============================================================

    protected pickAt(cssX: number, cssY: number): Region {
        const gl = this.gl;
        if (!this.ensurePickResources()) return REGION.NONE;
        const w = this.canvas.width, h = this.canvas.height;
        if (w === 0 || h === 0) return REGION.NONE;
        const dpr = w / Math.max(1, this.canvas.clientWidth);
        const devX = Math.max(0, Math.min(w - 1, Math.round(cssX * dpr)));
        const devY = Math.max(0, Math.min(h - 1, h - 1 - Math.round(cssY * dpr)));

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFb!);
        gl.viewport(0, 0, w, h);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(devX, devY, 1, 1);
        gl.clearBufferfv(gl.COLOR, 0, new Float32Array([0, 0, 0, 0]));
        gl.clear(gl.DEPTH_BUFFER_BIT);
        gl.disable(gl.BLEND);

        const view = this.mainView();
        const { proj, viewMat, modelMat } = this.buildMatrices(view);

        // ---- Pass 1: indicators (depth off, cull off). --------------
        //
        // Drawn first so the cube can over-paint them on its silhouette.
        // CULL_FACE must be disabled because the 2D arc strips wind
        // clockwise in pixel space (CCW math angles + y-down screen),
        // and back-face culling would silently drop them otherwise --
        // that was the "the entire arrow body isn't pickable" bug.
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        const indState = this.computeIndicatorState(view);
        const visibleIndices = this.collectVisibleIndicatorIndices(indState);
        if (visibleIndices.length > 0) {
            gl.useProgram(this.indPickProgram);
            gl.uniform2f(this.u_ind_pick_canvas_size, this.canvas.clientWidth, this.canvas.clientHeight);
            gl.bindVertexArray(this.indVao);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indIbo);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, visibleIndices, gl.DYNAMIC_DRAW);
            gl.drawElements(gl.TRIANGLES, visibleIndices.length, gl.UNSIGNED_SHORT, 0);
            gl.bindVertexArray(null);
        }
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.CULL_FACE);

        // ---- Pass 2: cube (depth on, cull on). ----------------------
        //
        // Same mesh used for display: every fragment carries the
        // region of the geometric primitive it belongs to (face quad,
        // edge chamfer, corner triangle), so the picked region is
        // exactly whatever is under the cursor. Drawn after indicators
        // so the cube wins on every pixel inside its silhouette -- if
        // a generously-padded indicator click rect bleeds onto the
        // cube, the user still picks the cube there.
        gl.useProgram(this.cubePickProgram);
        gl.uniformMatrix4fv(this.u_pick_proj,  false, proj);
        gl.uniformMatrix4fv(this.u_pick_view,  false, viewMat);
        gl.uniformMatrix4fv(this.u_pick_model, false, modelMat);
        gl.bindVertexArray(this.cubeVao);
        gl.drawElements(gl.TRIANGLES, this.cubeGeo.indices.length, gl.UNSIGNED_SHORT, 0);
        gl.bindVertexArray(null);

        const buf = new Float32Array(4);
        gl.readPixels(devX, devY, 1, 1, gl.RGBA, gl.FLOAT, buf);
        gl.disable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.enable(gl.BLEND);

        if (buf[3] === 0) return REGION.NONE;
        return Math.round(buf[0]) as Region;
    }

    protected ensurePickResources(): boolean {
        const gl = this.gl;
        const w = this.canvas.width, h = this.canvas.height;
        if (w === 0 || h === 0) return false;
        if (this.pickFb && this.pickW === w && this.pickH === h) return true;

        if (this.pickFb)    { gl.deleteFramebuffer(this.pickFb);     this.pickFb    = undefined; }
        if (this.pickColor) { gl.deleteTexture(this.pickColor);      this.pickColor = undefined; }
        if (this.pickDepth) { gl.deleteRenderbuffer(this.pickDepth); this.pickDepth = undefined; }

        const ext = gl.getExtension('EXT_color_buffer_float');
        if (!ext) {
            console.warn('axispilot: EXT_color_buffer_float unavailable; picking disabled');
            return false;
        }
        const color = gl.createTexture();
        if (!color) return false;
        gl.bindTexture(gl.TEXTURE_2D, color);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.bindTexture(gl.TEXTURE_2D, null);

        const depth = gl.createRenderbuffer();
        if (!depth) return false;
        gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
        gl.bindRenderbuffer(gl.RENDERBUFFER, null);

        const fb = gl.createFramebuffer();
        if (!fb) return false;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            gl.deleteFramebuffer(fb);
            gl.deleteTexture(color);
            gl.deleteRenderbuffer(depth);
            console.warn('axispilot: pick FBO incomplete (0x' + status.toString(16) + ')');
            return false;
        }
        this.pickFb    = fb;
        this.pickColor = color;
        this.pickDepth = depth;
        this.pickW     = w;
        this.pickH     = h;
        return true;
    }

    // ===============================================================
    // Pointer events.
    // ===============================================================

    protected attachPointerEvents(): void {
        const c = this.canvas;
        c.addEventListener('pointerdown', this.onPointerDown);
        c.addEventListener('pointermove', this.onPointerMove);
        c.addEventListener('pointerup',   this.onPointerUp);
        c.addEventListener('pointercancel', this.onPointerUp);
        c.addEventListener('pointerleave', this.onPointerLeave);
        c.addEventListener('contextmenu', this.onContextMenu);
    }
    protected detachPointerEvents(): void {
        const c = this.canvas;
        c.removeEventListener('pointerdown', this.onPointerDown);
        c.removeEventListener('pointermove', this.onPointerMove);
        c.removeEventListener('pointerup',   this.onPointerUp);
        c.removeEventListener('pointercancel', this.onPointerUp);
        c.removeEventListener('pointerleave', this.onPointerLeave);
        c.removeEventListener('contextmenu', this.onContextMenu);
    }

    protected onContextMenu = (e: Event) => e.preventDefault();

    protected onPointerDown = (e: PointerEvent) => {
        if (e.button !== 0) return;  // only LMB drives interaction
        const rect = this.canvas.getBoundingClientRect();
        const cssX = e.clientX - rect.left;
        const cssY = e.clientY - rect.top;
        const region = this.pickAt(cssX, cssY);
        this.pointer = {
            id: e.pointerId,
            downX: e.clientX, downY: e.clientY,
            lastX: e.clientX, lastY: e.clientY,
            downRegion: region,
            dragging: false,
        };
        this.canvas.setPointerCapture(e.pointerId);
        e.preventDefault();
    };

    protected onPointerMove = (e: PointerEvent) => {
        const rect = this.canvas.getBoundingClientRect();
        const cssX = e.clientX - rect.left;
        const cssY = e.clientY - rect.top;

        if (!this.pointer) {
            // Pure hover: refresh the highlight under the cursor.
            const region = this.pickAt(cssX, cssY);
            if (region !== this.hoverRegion) {
                this.hoverRegion = region;
                this.dirty = true;
                this.canvas.style.cursor = region !== REGION.NONE ? 'pointer' : 'default';
            }
            return;
        }

        const dx = e.clientX - this.pointer.lastX;
        const dy = e.clientY - this.pointer.lastY;
        this.pointer.lastX = e.clientX;
        this.pointer.lastY = e.clientY;

        if (!this.pointer.dragging) {
            const total = Math.hypot(e.clientX - this.pointer.downX, e.clientY - this.pointer.downY);
            if (total > CLICK_SLOP_PX) this.pointer.dragging = true;
        }

        if (this.pointer.dragging) {
            // Orbit the main camera. We use a fixed radians-per-pixel
            // gain instead of the canvas-relative gain in viewer.rotate
            // so the cube's small canvas doesn't make every drag feel
            // hyper-fast.
            if (this.onOrbitDelta) {
                // Mirror viewer.rotate's sign convention: dragging
                // right rotates yaw left (camera orbits clockwise
                // when seen from above); dragging up tilts the top
                // away.
                this.onOrbitDelta(-dx * ORBIT_GAIN, dy * ORBIT_GAIN);
            }
            this.canvas.style.cursor = 'grabbing';
        }
    };

    protected onPointerUp = (e: PointerEvent) => {
        if (!this.pointer || e.pointerId !== this.pointer.id) return;
        const p = this.pointer;
        this.pointer = null;
        try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        this.canvas.style.cursor = 'default';

        if (p.dragging) {
            if (this.onOrbitDragEnd) this.onOrbitDragEnd();
            return;
        }

        // Tap / click: dispatch by region. Only fire if the press and
        // release picked the same region (otherwise the pointer drifted
        // across regions, which the user probably didn't mean as a click).
        const rect = this.canvas.getBoundingClientRect();
        const upRegion = this.pickAt(e.clientX - rect.left, e.clientY - rect.top);
        if (upRegion === REGION.NONE || upRegion !== p.downRegion) return;
        this.dispatchClick(upRegion);
    };

    protected onPointerLeave = () => {
        if (this.pointer) return;  // mid-drag; pointer events still flow via capture
        if (this.hoverRegion !== REGION.NONE) {
            this.hoverRegion = REGION.NONE;
            this.dirty = true;
            this.canvas.style.cursor = 'default';
        }
    };

    protected dispatchClick(region: Region): void {
        if (region === REGION.HOME) {
            if (this.onClickHome) this.onClickHome();
            return;
        }
        if (region === REGION.ARROW_UP)    { this.onClickArrow?.('up');    return; }
        if (region === REGION.ARROW_DOWN)  { this.onClickArrow?.('down');  return; }
        if (region === REGION.ARROW_LEFT)  { this.onClickArrow?.('left');  return; }
        if (region === REGION.ARROW_RIGHT) { this.onClickArrow?.('right'); return; }
        if (region === REGION.ROLL_CW)     { this.onClickRoll?.('cw');     return; }
        if (region === REGION.ROLL_CCW)    { this.onClickRoll?.('ccw');    return; }
        const info = regionInfo(region);
        if (!info) return;
        this.onClickRegion?.({ region, info });
    }
}

// ===================================================================
// Helpers exported for the host widget.
// ===================================================================

/**
 * Build a quaternion that maps the unit vector ``cubeAxis`` (in cube-
 * local space) onto ``worldDir`` (in world space), with the cube's
 * roll around ``cubeAxis`` chosen so a secondary cube axis aligns
 * with a secondary world reference. Used by "Set current view as
 * Front / Top".
 *
 *   - cubeAxis is one of (0,0,1) (FRONT) or (0,1,0) (TOP).
 *   - worldDir is the camera's current view direction (target → eye,
 *     normalised).
 *   - secondaryWorld is the world vector that should align with the
 *     cube's secondary axis (typically the camera's screen-up vector
 *     for "Set as Front", or its screen-down for "Set as Top").
 *
 * The resulting quaternion is unit and right-handed.
 */
export function buildCubeOrientation(
    cubeAxis: 'front' | 'top',
    worldDir: Vec3,
    secondaryWorld: Vec3,
): Quat {
    // Build the cube-to-world basis as (right, up, fwd) columns. The
    // mapping depends on which cube axis we're aligning to ``worldDir``:
    //
    //   - "front":  cube +Z := worldDir
    //               cube +Y := secondaryWorld (orthogonalised)
    //               cube +X := cube+Y × cube+Z
    //   - "top":    cube +Y := worldDir
    //               cube +Z := secondaryWorld (orthogonalised)
    //               cube +X := cube+Y × cube+Z
    //
    // Orthogonalisation: project ``secondaryWorld`` onto the plane
    // perpendicular to ``worldDir`` and renormalise. If the projection
    // collapses (the inputs are parallel), fall back to a sensible
    // alternate axis so the result is always a valid rotation.
    const fwd = vec3Normalize(worldDir);
    let secondary = vec3Sub(secondaryWorld, vec3Scale(fwd, vec3Dot(secondaryWorld, fwd)));
    if (vec3Len(secondary) < 1e-6) {
        secondary = vec3Sub([0, 1, 0], vec3Scale(fwd, vec3Dot([0, 1, 0], fwd)));
        if (vec3Len(secondary) < 1e-6) {
            secondary = vec3Sub([1, 0, 0], vec3Scale(fwd, vec3Dot([1, 0, 0], fwd)));
        }
    }
    secondary = vec3Normalize(secondary);

    let right: Vec3, up: Vec3, zaxis: Vec3;
    if (cubeAxis === 'front') {
        zaxis = fwd;
        up    = secondary;
        right = vec3Normalize(vec3Cross(up, zaxis));
        // Re-orthogonalise up against (right, zaxis) for numerical
        // safety -- ``secondary`` was already orthogonal to ``zaxis``
        // but the cross/normalise pair can amplify FP error.
        up = vec3Normalize(vec3Cross(zaxis, right));
    } else {
        up    = fwd;
        zaxis = secondary;
        right = vec3Normalize(vec3Cross(up, zaxis));
        zaxis = vec3Normalize(vec3Cross(right, up));
    }
    return quatFromBasis(right, up, zaxis);
}

/**
 * Find the closest preset cube view (face / edge / corner) to the
 * given world-space camera direction. Used by "snap while dragging"
 * on drag-release. Returns the region's outward direction in WORLD
 * space, ready to be fed into ``animateTo`` after the host extracts
 * yaw/pitch from it.
 */
export function findClosestPresetWorld(
    cameraDirWorld: Vec3,
    cubeToWorld: Quat,
): { region: Region; info: RegionInfo; worldDir: Vec3; cosAngle: number } {
    const dir = vec3Normalize(cameraDirWorld);
    let best: { region: Region; info: RegionInfo; worldDir: Vec3; cosAngle: number } | undefined;
    for (const info of allCubeRegions()) {
        const wd = vec3Normalize(quatRotate(cubeToWorld, info.direction));
        const cos = vec3Dot(wd, dir);
        if (!best || cos > best.cosAngle) {
            best = { region: info.region, info, worldDir: wd, cosAngle: cos };
        }
    }
    return best!;
}

/**
 * Compute the (yaw, pitch) of the orbit camera that places its
 * world direction (target → eye) at the given unit vector.
 */
export function orbitFromDirection(dir: Vec3): { yaw: number; pitch: number } {
    const d = vec3Normalize(dir);
    const pitch = Math.asin(Math.max(-1, Math.min(1, d[1])));
    const yaw   = Math.atan2(d[0], d[2]);
    return { yaw, pitch };
}
