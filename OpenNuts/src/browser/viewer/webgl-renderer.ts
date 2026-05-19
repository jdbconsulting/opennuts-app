/**
 * Minimal WebGL2 renderer for tessellated B-rep bodies. Each body is
 * uploaded once as VBOs and shaded with a simple headlight (diffuse from
 * the camera direction) on a white background -- enough depth cue for
 * engineering models without decorative lighting.
 *
 * The renderer also owns an orbit camera that can be driven via the
 * Viewer widget (rotate / pan / zoom) and a frame loop that only
 * actually issues draw calls when the scene is "dirty" so the GPU stays
 * idle when nothing changes.
 *
 * No external dependencies (mat4 / quat / linear-algebra libraries) --
 * the few maths helpers we need are inlined here.
 */

import { MeshResult } from '../../common/gmk-protocol';
import {
    Mat4,
    Quat,
    Vec3,
    basisFromQuat,
    basisToYawPitchRoll,
    mat4Identity,
    mat4LookAt,
    mat4Ortho,
    mat4Perspective,
    pickClosestOrbit,
    quatSlerp,
    smootherstep,
    vec3Len,
    vec3Normalize,
    viewBasis,
    viewQuat,
    wrapAngle,
} from './cube-math';

// ===================================================================
// Tiny vector / matrix helpers (column-major 4x4, row-major Vec3).
// ===================================================================

type Vec3T = Vec3;

// ===================================================================
// Shader sources.
//
// Every render path (display, world-position pick, entity-id pick,
// outline mask) reads from the same VAO layout so they can share a
// VBO + index buffer per mesh. Attribute locations are pinned to
// constants so shader declarations and ``vertexAttribPointer`` calls
// stay in sync.
// ===================================================================
const ATTR_LOC_POSITION = 0;
const ATTR_LOC_NORMAL   = 1;
const ATTR_LOC_FACE_IDX = 2;

const VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_model;
out vec3 v_world;
out vec3 v_normal;
void main() {
    vec4 world = u_model * vec4(a_position, 1.0);
    v_world = world.xyz;
    // Assumes uniform scale on u_model; that's true for our viewer.
    v_normal = mat3(u_model) * a_normal;
    gl_Position = u_proj * u_view * world;
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec3 v_world;
in vec3 v_normal;
uniform vec3 u_camera_pos;
uniform vec3 u_base_color;
out vec4 fragColor;
void main() {
    vec3 N = normalize(v_normal);
    vec3 V = normalize(u_camera_pos - v_world);
    // Headlight: faces toward the camera read brighter; grazing faces darken.
    float shade = 0.42 + 0.58 * max(dot(N, V), 0.0);
    fragColor = vec4(u_base_color * shade, 1.0);
}
`;

// Picking program. Reuses the same VAOs as the display program (only
// reads ``a_position``) and writes the interpolated world position
// straight into an RGBA32F color attachment so a 1x1 readPixels at the
// click pixel returns the hit point directly. The alpha channel
// doubles as a hit flag (cleared to 0, fragment shader writes 1).
const PICK_VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_position;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_model;
out vec3 v_world;
void main() {
    vec4 world = u_model * vec4(a_position, 1.0);
    v_world = world.xyz;
    gl_Position = u_proj * u_view * world;
}
`;

const PICK_FRAG_SRC = `#version 300 es
precision highp float;
in vec3 v_world;
out vec4 fragColor;
void main() {
    fragColor = vec4(v_world, 1.0);
}
`;

// Entity-id picking. Writes (body_idx, face_idx, 0, hit) into an
// RGBA32F target so a 1x1 readPixels at the click pixel returns which
// body + which face was under the cursor. ``a_face_idx`` is the per-
// vertex face index supplied by ``uploadMesh``; declared ``flat`` so
// every fragment of a triangle reports the same integer face id.
const PICK_ENTITY_VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3  a_position;
layout(location = 2) in float a_face_idx;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_model;
flat out float v_face;
void main() {
    v_face = a_face_idx;
    gl_Position = u_proj * u_view * u_model * vec4(a_position, 1.0);
}
`;
const PICK_ENTITY_FRAG_SRC = `#version 300 es
precision highp float;
flat in float v_face;
uniform float u_body_idx;
out vec4 fragColor;
void main() {
    fragColor = vec4(u_body_idx, v_face, 0.0, 1.0);
}
`;

// Outline mask. Renders the selected geometry into a single-channel
// R8 attachment with depth test disabled, so the resulting binary mask
// covers every pixel any selected triangle would have shaded
// regardless of occlusion. The composite pass then runs a 4-neighbour
// edge detect on that mask to draw the outline. Depth-off is a
// deliberate "x-ray outline" -- selected items that are partly hidden
// still show their silhouette, matching SolidWorks / Fusion 360.
const OUTLINE_MASK_VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_position;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_model;
void main() {
    gl_Position = u_proj * u_view * u_model * vec4(a_position, 1.0);
}
`;
const OUTLINE_MASK_FRAG_SRC = `#version 300 es
precision highp float;
out vec4 fragColor;
void main() {
    fragColor = vec4(1.0, 0.0, 0.0, 1.0);
}
`;

// GridPilot world-space grid. Drawn as a single quad per enabled
// plane after the opaque mesh pass; the fragment shader synthesises
// minor + major grid lines plus two axis-coloured lines along the
// plane's local U/V axes. The quad is screen-aligned in world units
// (vertices live in (-1..+1) of plane-local coords and are expanded
// to world by ``u_center + a_uv01.x * u_extent.x * u_u_dir + ...``)
// so a single VAO drives all three planes -- the per-plane data is
// uniform-only. Antialiasing is analytic via ``fwidth``; density is
// chosen on the CPU each frame and snapped to a power-of-ten so the
// label values stay legible (10/100/1000/...).
const GRID_VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_uv01;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform vec3 u_center;
uniform vec3 u_u_dir;
uniform vec3 u_v_dir;
uniform vec2 u_extent;
out vec2 v_uv;
out vec3 v_world;
void main() {
    vec3 wpos = u_center
              + a_uv01.x * u_extent.x * u_u_dir
              + a_uv01.y * u_extent.y * u_v_dir;
    v_world = wpos;
    v_uv = vec2(a_uv01.x * u_extent.x, a_uv01.y * u_extent.y);
    gl_Position = u_proj * u_view * vec4(wpos, 1.0);
}
`;
const GRID_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec3 v_world;
uniform vec3  u_camera_pos;
uniform float u_minor_step;
uniform float u_major_step;
uniform vec3  u_grid_color;
uniform vec3  u_axis_u_color;
uniform vec3  u_axis_v_color;
uniform vec2  u_extent;
uniform int   u_bounded;
uniform vec3  u_border_color;
uniform float u_fade_start;
uniform float u_fade_end;
out vec4 fragColor;

float gridLine(float coord, float step) {
    float v = coord / step;
    float d = abs(fract(v - 0.5) - 0.5);
    float fw = fwidth(v);
    return 1.0 - smoothstep(0.0, fw * 0.9, d);
}

void main() {
    if (u_bounded == 1) {
        if (abs(v_uv.x) > u_extent.x || abs(v_uv.y) > u_extent.y) discard;
    }

    float minorU = gridLine(v_uv.x, u_minor_step);
    float minorV = gridLine(v_uv.y, u_minor_step);
    float majorU = gridLine(v_uv.x, u_major_step);
    float majorV = gridLine(v_uv.y, u_major_step);
    float minor = max(minorU, minorV);
    float major = max(majorU, majorV);

    float fwU = max(fwidth(v_uv.x), 1e-8);
    float fwV = max(fwidth(v_uv.y), 1e-8);
    float axisU_d = abs(v_uv.y) / fwV;
    float axisV_d = abs(v_uv.x) / fwU;
    float aAxisU = 1.0 - smoothstep(0.0, 1.6, axisU_d);
    float aAxisV = 1.0 - smoothstep(0.0, 1.6, axisV_d);

    float dist = length(v_world - u_camera_pos);
    float fade = 1.0 - smoothstep(u_fade_start, u_fade_end, dist);

    vec3 color = u_grid_color;
    float alpha = max(minor * 0.30, major * 0.65);
    color = mix(color, u_axis_u_color, clamp(aAxisU, 0.0, 1.0));
    color = mix(color, u_axis_v_color, clamp(aAxisV, 0.0, 1.0));
    alpha = max(alpha, max(aAxisU, aAxisV));

    if (u_bounded == 1) {
        vec2 d_border = (u_extent - abs(v_uv)) / vec2(fwU, fwV);
        float borderD = min(d_border.x, d_border.y);
        float borderA = 1.0 - smoothstep(0.0, 2.0, borderD);
        color = mix(color, u_border_color, borderA);
        alpha = max(alpha, borderA);
    }

    alpha *= fade;
    if (alpha < 0.005) discard;
    fragColor = vec4(color, alpha);
}
`;

// Full-viewport composite pass that turns the outline mask into
// outline pixels. The vertex shader synthesises a screen-covering
// triangle from ``gl_VertexID`` -- no VAO/VBO needed; the caller draws
// a 3-vertex array. The fragment shader reads the centre pixel + its
// 4 cardinal neighbours and emits ``u_outline_color`` only where the
// centre is *outside* the mask but a neighbour is *inside* (i.e. the
// 1-pixel ring just outside each selected region).
const FULLSCREEN_VERT_SRC = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
    vec2 p = vec2((gl_VertexID & 1) << 1, gl_VertexID & 2);
    v_uv = p;
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;
const OUTLINE_COMPOSITE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_mask;
uniform vec2 u_inv_size;
uniform vec3 u_outline_color;
out vec4 fragColor;
void main() {
    float c = texture(u_mask, v_uv).r;
    float n = texture(u_mask, v_uv + vec2(0.0,  u_inv_size.y)).r;
    float s = texture(u_mask, v_uv + vec2(0.0, -u_inv_size.y)).r;
    float e = texture(u_mask, v_uv + vec2( u_inv_size.x, 0.0)).r;
    float w = texture(u_mask, v_uv + vec2(-u_inv_size.x, 0.0)).r;
    float maxNeigh = max(max(n, s), max(e, w));
    if (c < 0.5 && maxNeigh > 0.5) {
        fragColor = vec4(u_outline_color, 1.0);
    } else {
        discard;
    }
}
`;

// ===================================================================
// Renderer + camera.
// ===================================================================

/**
 * Per-face slice of an UploadedMesh's index buffer. The renderer uses
 * these to issue ``drawElements`` with the right offset + count when
 * tinting / masking a single face without redundant geometry.
 */
interface UploadedFace {
    /** Index of the first triangle index in the body's element buffer. */
    triangleStart: number;
    /** Number of triangle indices the face occupies (always a multiple of 3). */
    triangleCount: number;
}

interface UploadedMesh {
    name:        string;
    vao:         WebGLVertexArrayObject;
    posBuffer:   WebGLBuffer;
    normBuffer:  WebGLBuffer;
    faceBuffer:  WebGLBuffer;
    idxBuffer:   WebGLBuffer;
    indexCount:  number;
    centroid:    Vec3T;
    radius:      number;
    /** Axis-aligned bounding box of the body's vertex positions. Used
     * by the bounded GridPilot mode to size the grid to "2x the scene
     * projection on each plane" without re-walking the position
     * buffers every frame. */
    aabbMin:     Vec3T;
    aabbMax:     Vec3T;
    /** ``faces[i]`` describes the i-th face's element-buffer slice. */
    faces:       UploadedFace[];
}

/**
 * A single selection entry. ``faceIdx === undefined`` means "the
 * whole body is selected"; otherwise the entry refers to a specific
 * face inside the body. The renderer collapses entries with the same
 * ``bodyIdx`` so an object-level selection always wins over any
 * face-level entries on the same body (those are still kept in the
 * widget's view of the selection but contribute no extra highlight).
 */
export interface SelectionEntry {
    bodyIdx: number;
    faceIdx?: number;
}

/**
 * GridPilot configuration: which world-aligned planes carry a grid
 * and whether the visible portion is bounded to roughly twice the
 * loaded scene's projection on each plane (versus an infinite grid
 * that just fades with camera distance). The widget owns the
 * authoritative settings (driven by Theia preferences) and pushes
 * them down via ``setGridOptions``; the renderer keeps the latest
 * snapshot and consults it on every frame.
 */
export interface GridPilotOptions {
    /** Grid lying on the world Z=0 plane (X-Y plane). */
    xyEnabled: boolean;
    /** Grid lying on the world X=0 plane (Y-Z plane). */
    yzEnabled: boolean;
    /** Grid lying on the world Y=0 plane (Z-X plane). */
    zxEnabled: boolean;
    /**
     * ``true``: the grid is clipped to a rectangle ~2x the loaded
     * scene's AABB projected onto the plane, and a darker border
     * rims the outside. ``false``: the grid stretches across the
     * frustum with a distance fade.
     */
    bounded:   boolean;
}

/**
 * Rectangle-pick mode. ``window`` only selects bodies whose entire
 * screen-space projection lies inside the rectangle (the classic CAD
 * "left-to-right drag" semantic); ``crossing`` selects every body
 * whose projection touches the rectangle ("right-to-left drag"). The
 * widget chooses based on the sign of the horizontal drag delta.
 */
export type PickRectangleMode = 'window' | 'crossing';

/**
 * Camera basis describing the current view: eye position plus an
 * orthonormal (right, up, forward) frame, the perspective FOV, and the
 * near/far planes. Shared by ``draw`` and the GPU pick pass so they
 * cannot drift.
 */
interface CameraFrame {
    eye:        Vec3T;
    forward:    Vec3T;   // unit vector from eye toward target
    right:      Vec3T;   // unit vector, screen +x
    up:         Vec3T;   // unit vector, screen +y
    /**
     * World-up *reference* used to build the basis. Either +Y (camera
     * right-side-up) or -Y (camera tumbling over a pole into the
     * upside-down hemisphere). Anything that recomputes the basis --
     * notably the two ``mat4LookAt`` callers -- must use this rather
     * than a hardcoded ``[0, 1, 0]`` so the image stays continuous when
     * the orbit crosses a pole.
     */
    worldUpRef: Vec3T;
    fovY:       number;  // radians
    near:       number;
    far:        number;
}

export interface OrbitCameraState {
    /** Yaw in radians (rotation around world Y axis). */
    yaw:    number;
    /** Pitch in radians (rotation around camera right axis, clamped). */
    pitch:  number;
    /**
     * Camera roll in radians around the view axis. Default 0. Driven
     * by AxisPilot roll arrows; orbit/pan don't touch it. With non-zero
     * roll the screen-up direction in world is rotated around forward
     * by the same angle (the lookAt up vector is rotated; everything
     * else -- yaw/pitch interpretation, projectToScreen, picking --
     * stays consistent because they all consume the same ``cameraFrame``).
     */
    roll:   number;
    /** Distance from target. */
    distance: number;
    /** What the camera is looking at, in world units. */
    target: Vec3T;
}

/** Projection mode for the main camera. */
export type ProjectionMode = 'perspective' | 'orthographic';

/** A snapshot of the orbit camera, used for ``getHome``/``setHome``. */
export interface OrbitCameraSnapshot {
    yaw:        number;
    pitch:      number;
    roll:       number;
    distance:   number;
    target:     Vec3T;
    projection: ProjectionMode;
}

/**
 * Optional target spec for ``animateTo``. Each unspecified field
 * keeps its current value at the start of the animation.
 */
export interface AnimateTarget {
    yaw?:        number;
    pitch?:      number;
    roll?:       number;
    distance?:   number;
    target?:     Vec3T;
    projection?: ProjectionMode;
    /** Animation duration in milliseconds. Default 420. */
    durationMs?: number;
    /** Optional callback fired exactly once when the animation ends. */
    onDone?:     () => void;
}

/**
 * Internal per-animation state.
 *
 * Orientation is interpolated as a quaternion slerp -- this traces a
 * great-circle arc on the rotation manifold, so a multi-axis change
 * (yaw + pitch + roll all moving) lands smoothly instead of taking
 * the "curly" path that independent yaw/pitch/roll lerps produce.
 *
 * ``toYaw / toPitch / toRoll`` are still recorded so the final frame
 * snaps to the caller's exact requested orbit triple (avoiding any
 * decomposition drift from the slerp). ``getCameraTarget`` also
 * reads them, letting callers stack deltas against the *intended*
 * destination instead of the live mid-animation state -- this is
 * what makes rapid roll-arrow clicks compose to a clean rotation.
 */
interface AnimationState {
    startTime:  number;
    duration:   number;
    qFrom:      Quat; qTo:      Quat;
    toYaw:      number; toPitch: number; toRoll: number;
    fromDist:   number; toDist:  number;
    fromTarget: Vec3T;  toTarget: Vec3T;
    /** Projection at start; projection switches at the midpoint. */
    fromProjection: ProjectionMode;
    toProjection:   ProjectionMode;
    onDone?: () => void;
}

export class WebGLViewer {

    readonly gl: WebGL2RenderingContext;
    protected program: WebGLProgram;
    protected uniViewLoc: WebGLUniformLocation;
    protected uniProjLoc: WebGLUniformLocation;
    protected uniModelLoc: WebGLUniformLocation;
    protected uniCameraPosLoc: WebGLUniformLocation;
    protected uniBaseColorLoc: WebGLUniformLocation;

    // GPU pick resources (lazy-initialised the first time pickPoint runs).
    protected pickProgram?:    WebGLProgram;
    protected pickUniViewLoc?: WebGLUniformLocation;
    protected pickUniProjLoc?: WebGLUniformLocation;
    protected pickUniModelLoc?: WebGLUniformLocation;
    protected pickFb?:    WebGLFramebuffer;
    protected pickColor?: WebGLTexture;
    protected pickDepth?: WebGLRenderbuffer;
    protected pickW = 0;
    protected pickH = 0;
    protected pickAvailable: boolean;

    // Entity-pick resources (body/face id). Shares the FBO sizing logic
    // with pickPoint but its own colour attachment so the two readbacks
    // can fire from the same click without trampling each other.
    protected pickEntityProgram?: WebGLProgram;
    protected pickEntityUniViewLoc?:  WebGLUniformLocation;
    protected pickEntityUniProjLoc?:  WebGLUniformLocation;
    protected pickEntityUniModelLoc?: WebGLUniformLocation;
    protected pickEntityUniBodyLoc?:  WebGLUniformLocation;
    protected pickEntityFb?:    WebGLFramebuffer;
    protected pickEntityColor?: WebGLTexture;
    protected pickEntityDepth?: WebGLRenderbuffer;
    protected pickEntityW = 0;
    protected pickEntityH = 0;

    // Outline mask resources (R8 silhouette of the current selection)
    // and the full-viewport composite that turns the mask into outline
    // pixels on the default framebuffer.
    protected outlineMaskProgram?:    WebGLProgram;
    protected outlineMaskUniViewLoc?: WebGLUniformLocation;
    protected outlineMaskUniProjLoc?: WebGLUniformLocation;
    protected outlineMaskUniModelLoc?: WebGLUniformLocation;
    protected outlineMaskFb?:    WebGLFramebuffer;
    protected outlineMaskColor?: WebGLTexture;
    protected outlineMaskW = 0;
    protected outlineMaskH = 0;
    protected outlineCompositeProgram?: WebGLProgram;
    protected outlineCompositeUniMask?: WebGLUniformLocation;
    protected outlineCompositeUniInvSize?: WebGLUniformLocation;
    protected outlineCompositeUniColor?: WebGLUniformLocation;
    protected outlineEmptyVao?: WebGLVertexArrayObject;

    // GridPilot resources. Lazily compiled on the first frame that
    // any grid plane is enabled. The VAO carries a fixed (-1..+1)
    // 4-vertex strip; per-plane orientation + extent come in as
    // uniforms, so the same draw call services XY/YZ/ZX.
    protected gridProgram?: WebGLProgram;
    protected gridUniViewLoc?:        WebGLUniformLocation;
    protected gridUniProjLoc?:        WebGLUniformLocation;
    protected gridUniCenterLoc?:      WebGLUniformLocation;
    protected gridUniUDirLoc?:        WebGLUniformLocation;
    protected gridUniVDirLoc?:        WebGLUniformLocation;
    protected gridUniExtentLoc?:      WebGLUniformLocation;
    protected gridUniCameraPosLoc?:   WebGLUniformLocation;
    protected gridUniMinorStepLoc?:   WebGLUniformLocation;
    protected gridUniMajorStepLoc?:   WebGLUniformLocation;
    protected gridUniGridColorLoc?:   WebGLUniformLocation;
    protected gridUniAxisUColorLoc?:  WebGLUniformLocation;
    protected gridUniAxisVColorLoc?:  WebGLUniformLocation;
    protected gridUniBoundedLoc?:     WebGLUniformLocation;
    protected gridUniBorderColorLoc?: WebGLUniformLocation;
    protected gridUniFadeStartLoc?:   WebGLUniformLocation;
    protected gridUniFadeEndLoc?:     WebGLUniformLocation;
    protected gridQuadVao?: WebGLVertexArrayObject;
    protected gridQuadBuf?: WebGLBuffer;

    /** Current grid settings. Empty defaults so a brand-new viewer
     * draws no grid until the widget pushes prefs down. */
    protected gridOptions: GridPilotOptions = {
        xyEnabled: false,
        yzEnabled: false,
        zxEnabled: false,
        bounded:   false,
    };

    /** Scene AABB unioned across all loaded meshes. ``sceneHasBounds``
     * is ``false`` when no meshes have been uploaded (the bounded
     * grid then falls back to a unit cube around the origin so the
     * UI doesn't flicker on an empty scene). */
    protected sceneMin: Vec3T = [-0.5, -0.5, -0.5];
    protected sceneMax: Vec3T = [ 0.5,  0.5,  0.5];
    protected sceneHasBounds = false;

    protected meshes: UploadedMesh[] = [];
    /** Current selection (replaces previous on every ``setSelection`` call). */
    protected selection: SelectionEntry[] = [];
    protected dirty = true;
    protected rafHandle = 0;
    protected disposed = false;

    camera: OrbitCameraState = {
        yaw: -Math.PI / 4,
        pitch: -Math.PI / 6,
        roll: 0,
        distance: 1.0,
        target: [0, 0, 0],
    };

    /**
     * Active projection. ``orthographic`` is wired into ``draw`` and
     * the GPU pick passes so what you click matches what you see.
     */
    protected projectionMode: ProjectionMode = 'perspective';

    /**
     * Saved "home" view. Restored by ``goHome``. Defaults to the
     * initial camera (set in ``frameAll`` after the first scene loads).
     */
    protected home: OrbitCameraSnapshot = {
        yaw: this.camera.yaw,
        pitch: this.camera.pitch,
        roll: 0,
        distance: 1.0,
        target: [0, 0, 0],
        projection: 'perspective',
    };

    /** Active camera animation, ``undefined`` when at rest. */
    protected animation?: AnimationState;

    /**
     * Listeners called whenever any camera-affecting state changes.
     * Used by the AxisPilot overlay to redraw itself in lockstep with
     * the main view without polling on every RAF tick.
     */
    protected cameraChangeListeners: Array<() => void> = [];

    background: [number, number, number, number] = [1.0, 1.0, 1.0, 1.0];
    bodyColor:  Vec3T = [0.62, 0.62, 0.62];
    /** Fill colour painted over the selected geometry in the tint pass. */
    selectionTintColor:    Vec3T = [1.00, 0.62, 0.10];
    /** Colour of the 1-pixel ring drawn around each selected region. */
    selectionOutlineColor: Vec3T = [0.95, 0.42, 0.00];

    /** Constructs a viewer. Throws if WebGL2 is unavailable. */
    constructor(public readonly canvas: HTMLCanvasElement) {
        const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: true });
        if (!gl) throw new Error('WebGL2 is required for the OpenNuts viewer');
        this.gl = gl;
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
        gl.frontFace(gl.CCW);

        this.program = this.compileProgram(VERT_SRC, FRAG_SRC);
        const uniform = (program: WebGLProgram, name: string): WebGLUniformLocation => {
            const u = gl.getUniformLocation(program, name);
            if (!u) throw new Error(`uniform ${name} missing from shader`);
            return u;
        };
        this.uniViewLoc        = uniform(this.program, 'u_view');
        this.uniProjLoc        = uniform(this.program, 'u_proj');
        this.uniModelLoc       = uniform(this.program, 'u_model');
        this.uniCameraPosLoc   = uniform(this.program, 'u_camera_pos');
        this.uniBaseColorLoc   = uniform(this.program, 'u_base_color');

        // Picking renders into an RGBA32F texture so a 1x1 readPixels at
        // the click pixel returns the world-space hit point directly. The
        // extension is widely supported in modern WebGL2 browsers but is
        // not core, so we degrade gracefully (picks return undefined).
        this.pickAvailable = gl.getExtension('EXT_color_buffer_float') != null;
        if (!this.pickAvailable) {
            console.warn('OpenNuts viewer: EXT_color_buffer_float unavailable; pivot-on-click disabled');
        }

        this.startLoop();
    }

    dispose(): void {
        this.disposed = true;
        cancelAnimationFrame(this.rafHandle);
        const gl = this.gl;
        for (const m of this.meshes) {
            gl.deleteBuffer(m.posBuffer);
            gl.deleteBuffer(m.normBuffer);
            gl.deleteBuffer(m.faceBuffer);
            gl.deleteBuffer(m.idxBuffer);
            gl.deleteVertexArray(m.vao);
        }
        this.meshes = [];
        gl.deleteProgram(this.program);
        if (this.pickProgram)         gl.deleteProgram(this.pickProgram);
        if (this.pickFb)              gl.deleteFramebuffer(this.pickFb);
        if (this.pickColor)           gl.deleteTexture(this.pickColor);
        if (this.pickDepth)           gl.deleteRenderbuffer(this.pickDepth);
        if (this.pickEntityProgram)   gl.deleteProgram(this.pickEntityProgram);
        if (this.pickEntityFb)        gl.deleteFramebuffer(this.pickEntityFb);
        if (this.pickEntityColor)     gl.deleteTexture(this.pickEntityColor);
        if (this.pickEntityDepth)     gl.deleteRenderbuffer(this.pickEntityDepth);
        if (this.outlineMaskProgram)  gl.deleteProgram(this.outlineMaskProgram);
        if (this.outlineMaskFb)       gl.deleteFramebuffer(this.outlineMaskFb);
        if (this.outlineMaskColor)    gl.deleteTexture(this.outlineMaskColor);
        if (this.outlineCompositeProgram) gl.deleteProgram(this.outlineCompositeProgram);
        if (this.outlineEmptyVao)         gl.deleteVertexArray(this.outlineEmptyVao);
        if (this.gridProgram)             gl.deleteProgram(this.gridProgram);
        if (this.gridQuadVao)             gl.deleteVertexArray(this.gridQuadVao);
        if (this.gridQuadBuf)             gl.deleteBuffer(this.gridQuadBuf);
    }

    /** Replace the scene contents with a new set of body meshes. */
    setMeshes(meshes: Array<{ name: string; mesh: MeshResult }>): void {
        const gl = this.gl;
        const isInitialLoad = this.meshes.length === 0;
        for (const m of this.meshes) {
            gl.deleteBuffer(m.posBuffer);
            gl.deleteBuffer(m.normBuffer);
            gl.deleteBuffer(m.faceBuffer);
            gl.deleteBuffer(m.idxBuffer);
            gl.deleteVertexArray(m.vao);
        }
        this.meshes = [];
        for (const { name, mesh } of meshes) {
            if (mesh.positions.length === 0 || mesh.triangles.length === 0) continue;
            this.meshes.push(this.uploadMesh(name, mesh));
        }
        this.recomputeSceneBounds();
        // Old indices no longer refer to anything sensible; drop them.
        this.selection = [];
        this.frameAll();
        // First load: capture the auto-framed view as the home so the
        // ``Home View`` button has something to return to even before
        // the user explicitly saves one. Subsequent loads (rebuilds
        // from edits) keep whatever home was set previously.
        if (isInitialLoad) this.snapshotHome();
        this.markDirty();
    }

    /**
     * Union every mesh's AABB into the scene-level box. Called from
     * ``setMeshes`` after meshes have been (re)uploaded. The bounded
     * GridPilot mode reads ``getSceneBounds`` every frame to size
     * its plane quads, and ``markDirty`` ensures the next frame
     * picks up the new extent.
     */
    protected recomputeSceneBounds(): void {
        if (this.meshes.length === 0) {
            this.sceneMin = [-0.5, -0.5, -0.5];
            this.sceneMax = [ 0.5,  0.5,  0.5];
            this.sceneHasBounds = false;
            return;
        }
        const first = this.meshes[0];
        let xMin = first.aabbMin[0], yMin = first.aabbMin[1], zMin = first.aabbMin[2];
        let xMax = first.aabbMax[0], yMax = first.aabbMax[1], zMax = first.aabbMax[2];
        for (let i = 1; i < this.meshes.length; ++i) {
            const m = this.meshes[i];
            if (m.aabbMin[0] < xMin) xMin = m.aabbMin[0];
            if (m.aabbMin[1] < yMin) yMin = m.aabbMin[1];
            if (m.aabbMin[2] < zMin) zMin = m.aabbMin[2];
            if (m.aabbMax[0] > xMax) xMax = m.aabbMax[0];
            if (m.aabbMax[1] > yMax) yMax = m.aabbMax[1];
            if (m.aabbMax[2] > zMax) zMax = m.aabbMax[2];
        }
        this.sceneMin = [xMin, yMin, zMin];
        this.sceneMax = [xMax, yMax, zMax];
        this.sceneHasBounds = true;
    }

    /**
     * Scene-level axis-aligned bounding box, in world units. ``hasBounds``
     * is ``false`` when the scene is empty; in that case ``min``/``max``
     * still resolve to a sensible unit cube around the origin (the
     * GridPilot bounded mode uses this so the UI stays usable on an
     * empty document instead of blinking off whenever the user is
     * mid-edit).
     */
    getSceneBounds(): { min: Vec3T; max: Vec3T; hasBounds: boolean } {
        return {
            min: [this.sceneMin[0], this.sceneMin[1], this.sceneMin[2]],
            max: [this.sceneMax[0], this.sceneMax[1], this.sceneMax[2]],
            hasBounds: this.sceneHasBounds,
        };
    }

    /** Active GridPilot settings. */
    getGridOptions(): GridPilotOptions { return { ...this.gridOptions }; }

    /**
     * Replace the GridPilot settings and request a redraw. The
     * renderer doesn't validate beyond accepting whatever booleans
     * the caller supplies; the widget's preference layer is the
     * authority on what counts as "sensible".
     */
    setGridOptions(opts: GridPilotOptions): void {
        this.gridOptions = { ...opts };
        this.markDirty();
    }

    /**
     * Current spacing between *major* grid lines, in world units,
     * derived from the live camera state with the same heuristic
     * the grid shader uses (aim for ~32 device-px between minor
     * lines at the target's depth, snap to a power of ten). Exposed
     * so the widget can place ticked labels at the same intervals
     * the renderer is drawing.
     */
    getGridMajorStep(): number {
        const fovY = Math.PI / 4;
        const refScreenPx = 32;
        const worldPerPxAtTarget = (this.camera.distance * Math.tan(fovY / 2) * 2)
                                 / Math.max(1, this.canvas.clientHeight);
        const targetWorldSpacing = Math.max(1e-6, refScreenPx * worldPerPxAtTarget);
        const log10 = Math.log10(targetWorldSpacing);
        const minorStep = Math.pow(10, Math.floor(log10));
        return minorStep * 10;
    }

    /**
     * Bounded-mode geometry for a single grid plane: where its
     * centre sits in world space, which two world axes lie in the
     * plane, and the half-extents along them (== full AABB span on
     * those axes, i.e. "2x projection"). Returns ``undefined`` if
     * the plane id isn't recognised. Used by the widget to drive
     * the axis-tick label overlay -- the same numbers feed the
     * shader's ``u_center`` / ``u_extent`` uniforms so labels land
     * on the actual rendered border.
     */
    getBoundedPlane(planeId: 'xy' | 'yz' | 'zx'): {
        center: Vec3T;
        uDir:   Vec3T;
        vDir:   Vec3T;
        halfU:  number;
        halfV:  number;
        /** Index into a Vec3 where the plane's U-axis component lives (0=X, 1=Y, 2=Z). */
        uAxis:  0 | 1 | 2;
        vAxis:  0 | 1 | 2;
    } | undefined {
        const bounds = this.getSceneBounds();
        const majorStep = this.getGridMajorStep();
        const minorStep = majorStep / 10;
        let uIdx: 0 | 1 | 2, vIdx: 0 | 1 | 2, nIdx: 0 | 1 | 2;
        let uDir: Vec3T, vDir: Vec3T;
        switch (planeId) {
            case 'xy': uIdx = 0; vIdx = 1; nIdx = 2; uDir = [1,0,0]; vDir = [0,1,0]; break;
            case 'yz': uIdx = 1; vIdx = 2; nIdx = 0; uDir = [0,1,0]; vDir = [0,0,1]; break;
            case 'zx': uIdx = 2; vIdx = 0; nIdx = 1; uDir = [0,0,1]; vDir = [1,0,0]; break;
            default: return undefined;
        }
        const centre: Vec3T = [
            (bounds.min[0] + bounds.max[0]) * 0.5,
            (bounds.min[1] + bounds.max[1]) * 0.5,
            (bounds.min[2] + bounds.max[2]) * 0.5,
        ];
        centre[nIdx] = 0;
        const uSpan = bounds.max[uIdx] - bounds.min[uIdx];
        const vSpan = bounds.max[vIdx] - bounds.min[vIdx];
        return {
            center: centre,
            uDir, vDir,
            halfU: Math.max(uSpan, minorStep),
            halfV: Math.max(vSpan, minorStep),
            uAxis: uIdx, vAxis: vIdx,
        };
    }

    /**
     * Replace the current selection. Entries with ``faceIdx`` undefined
     * are whole-body selections; otherwise they refer to a specific
     * face. The widget owns the canonical selection list -- the renderer
     * only needs it to draw the tint + outline overlays, so we don't
     * validate or deduplicate here.
     */
    setSelection(sel: SelectionEntry[]): void {
        this.selection = sel.slice();
        this.markDirty();
    }

    /** Inspect-only accessor for the current selection. */
    getSelection(): SelectionEntry[] { return this.selection.slice(); }

    /**
     * Compute the bounding-sphere fit target (orbit target + camera
     * distance) for the given bodies *without* mutating the camera.
     * If no body indices are supplied (or none resolve to a loaded
     * mesh), the result frames the entire scene; if the scene is
     * empty too, returns a sensible neutral default.
     *
     * Used by the AxisPilot widget's "fit on view change" pref so the
     * widget can pre-compute a fit target that the camera will then
     * animate to, without an intermediate snap.
     */
    computeFitTarget(bodyIndices?: number[]): { target: Vec3T; distance: number } {
        const haveIndices = bodyIndices && bodyIndices.length > 0;
        const meshes: UploadedMesh[] = [];
        if (haveIndices) {
            for (const i of bodyIndices!) {
                const m = this.meshes[i];
                if (m) meshes.push(m);
            }
        }
        const list = meshes.length > 0 ? meshes : this.meshes;
        if (list.length === 0) {
            return { target: [0, 0, 0], distance: 1.0 };
        }
        let cx = 0, cy = 0, cz = 0, totalRadius = 0;
        for (const m of list) {
            cx += m.centroid[0];
            cy += m.centroid[1];
            cz += m.centroid[2];
            totalRadius = Math.max(totalRadius, vec3Len(m.centroid) + m.radius);
        }
        const n = list.length;
        const target: Vec3T = [cx / n, cy / n, cz / n];
        const r = Math.max(totalRadius, 1e-3);
        return { target, distance: r * 2.8 };
    }

    /** Reset the orbit camera so the scene fits the viewport. */
    frameAll(): void {
        const fit = this.computeFitTarget();
        this.camera.target   = [fit.target[0], fit.target[1], fit.target[2]];
        this.camera.distance = fit.distance;
        this.fireCameraChange();
        this.markDirty();
    }

    /**
     * Frame just the bounding sphere of the supplied bodies. Used by
     * the "fit selection" path -- when the user has things selected
     * and steps to a preset view, we centre the camera on the
     * selection rather than the whole scene.
     */
    frameBodies(bodyIndices: number[]): void {
        const fit = this.computeFitTarget(bodyIndices);
        this.camera.target   = [fit.target[0], fit.target[1], fit.target[2]];
        this.camera.distance = fit.distance;
        this.fireCameraChange();
        this.markDirty();
    }

    /**
     * Turntable orbit:
     *   - mouse X rotates around the world up axis (yaw),
     *   - mouse Y rotates around the camera's local right axis (pitch).
     *
     * If ``pivot`` is supplied it is used as the *rotation centre*: the
     * scene appears to swing around that world point with the pivot
     * locked under whatever screen pixel it sat at when the drag
     * started. Implementation is a small numerical trick rather than a
     * change of parameterisation -- we still apply yaw/pitch about the
     * stored camera target, then cancel the pivot's resulting on-screen
     * drift by panning. Each rotate step preserves the invariant
     * "pivot occupies the same pixel before and after", which is
     * equivalent to a rigid orbit around the pivot for finite drags and
     * doesn't require reparameterising the camera.
     *
     * Without this fix-up, ``setPivot``-style "move target to the
     * clicked point" would jump the view because the camera's *look*
     * direction shifts from "toward old target" to "toward pivot" the
     * moment target changes -- the larger the angle between those two
     * directions, the more pronounced the jump (and that angle scales
     * with ``|pivot - target| / |eye - target|``, which is exactly why
     * the jump grew when zoomed in).
     *
     * Pitch is *not* clamped: a continuous drag can carry the camera
     * straight over either pole and out into the "upside-down"
     * hemisphere. We keep the image right-side-up across the crossing
     * by flipping the world-up *reference* in ``cameraFrame`` whenever
     * ``cos(pitch) < 0`` (see ``worldUpRef``); without that flip the
     * standard ``lookAt`` basis would rotate 180° around the view axis
     * at every pole, which feels broken.
     *
     * Pitch is wrapped into ``(-π, π]`` after the update so
     * ``sign(cos(pitch))`` keeps tracking the upside-down state and
     * yaw/pitch don't drift to ever-growing floats.
     *
     * Sign convention: dragging the cursor up tilts the top of the
     * model away from the viewer (mouse-Y follows the surface point
     * being grabbed).
     */
    rotate(dxPx: number, dyPx: number, pivot?: Vec3T): void {
        const w = Math.max(1, this.canvas.clientWidth);
        const h = Math.max(1, this.canvas.clientHeight);
        // Snapshot pivot's screen position *before* we change yaw/pitch
        // so we can pin it to the same pixel afterwards.
        const before = pivot ? this.projectToScreen(pivot) : undefined;

        // Manual orbit: kick out of orthographic immediately. Ortho is
        // an "I'm looking straight at this face" mode -- once the user
        // starts dragging the camera off a preset orientation, the
        // perspective projection is what makes the resulting oblique
        // view legible. Snapping (rather than animating) keeps the
        // pivot pixel pinned: the rest of the rotate logic below
        // assumes the new projection is in effect for this frame.
        if (this.projectionMode === 'orthographic') {
            this.projectionMode = 'perspective';
        }

        // Gain: ~1.5x the "one canvas drag = one full turn" baseline so
        // small drags read as meaningful orbit motion on engineering models.
        this.cancelAnimation();
        this.camera.yaw   -= (dxPx / w) * Math.PI * 3;
        this.camera.pitch += (dyPx / h) * Math.PI * 1.5;
        this.camera.yaw   = wrapAngle(this.camera.yaw);
        this.camera.pitch = wrapAngle(this.camera.pitch);

        if (pivot && before) {
            const after = this.projectToScreen(pivot);
            if (after) {
                // ``pan(dx, dy, anchor)`` shifts the anchor by
                // (+dx, +dy) CSS pixels at the anchor's depth, so the
                // delta from "after" back to "before" is exactly the
                // cancellation we need. (If the pivot rotated behind
                // the camera the projection is undefined; we skip the
                // correction in that frame and let the next one re-snap.)
                this.pan(before[0] - after[0], before[1] - after[1], pivot);
            }
        }

        this.fireCameraChange();
        this.markDirty();
    }

    /**
     * Direct angular nudge without canvas-size scaling. Used by the
     * AxisPilot widget so its drag-orbit can apply a pure radian delta
     * regardless of how big the cube canvas is. Cancels any in-flight
     * animation -- a manual nudge always overrides a programmatic move.
     */
    orbitDelta(yawRad: number, pitchRad: number, rollRad: number = 0): void {
        this.cancelAnimation();
        // Manual yaw / pitch on the AxisPilot drag-orbit kicks out of
        // orthographic, mirroring ``rotate``. A pure roll keeps the
        // view direction so we leave ortho alone for that case.
        if ((yawRad !== 0 || pitchRad !== 0) && this.projectionMode === 'orthographic') {
            this.projectionMode = 'perspective';
        }
        this.camera.yaw   = wrapAngle(this.camera.yaw   + yawRad);
        this.camera.pitch = wrapAngle(this.camera.pitch + pitchRad);
        if (rollRad !== 0) this.camera.roll = wrapAngle(this.camera.roll + rollRad);
        this.fireCameraChange();
        this.markDirty();
    }

    /**
     * Project a world-space point to CSS pixels (top-left origin),
     * using the current camera. Returns ``undefined`` if the point is
     * at or behind the near plane (can't be projected meaningfully).
     *
     * The math mirrors ``mat4Perspective`` + the ``lookAt`` basis from
     * ``cameraFrame`` so a round-trip ``pickPoint`` → ``projectToScreen``
     * lands within a pixel of the original click.
     */
    projectToScreen(world: Vec3T): [number, number] | undefined {
        const w = Math.max(1, this.canvas.clientWidth);
        const h = Math.max(1, this.canvas.clientHeight);
        const frame = this.cameraFrame(w, h);
        const rx0 = world[0] - frame.eye[0];
        const ry0 = world[1] - frame.eye[1];
        const rz0 = world[2] - frame.eye[2];
        const depth = rx0 * frame.forward[0] + ry0 * frame.forward[1] + rz0 * frame.forward[2];
        if (depth <= frame.near) return undefined;
        const sx = rx0 * frame.right[0] + ry0 * frame.right[1] + rz0 * frame.right[2];
        const sy = rx0 * frame.up[0]    + ry0 * frame.up[1]    + rz0 * frame.up[2];
        const tanHalf = Math.tan(frame.fovY / 2);
        const aspect  = w / h;
        let ndcX: number, ndcY: number;
        if (this.projectionMode === 'orthographic') {
            // Ortho is depth-independent: the on-screen size of any
            // world-space step is constant, sized so an object at the
            // target plane (depth = camera.distance) reads the same as
            // it would under perspective.
            const halfH = this.camera.distance * tanHalf;
            const halfW = halfH * aspect;
            ndcX = sx / halfW;
            ndcY = sy / halfH;
        } else {
            ndcX = (sx / depth) / (tanHalf * aspect);
            ndcY = (sy / depth) /  tanHalf;
        }
        const cssX = (ndcX * 0.5 + 0.5) * w;
        const cssY = (1 - (ndcY * 0.5 + 0.5)) * h;
        return [cssX, cssY];
    }

    /**
     * Pick the world-space point under ``(cssX, cssY)`` (CSS pixels
     * relative to the canvas top-left). Returns ``undefined`` when the
     * click missed every body, when the scene is empty, or when the
     * required ``EXT_color_buffer_float`` extension isn't available.
     *
     * Implementation: render world position to an RGBA32F color
     * attachment using the same camera matrices as ``draw()``, restrict
     * shading to the click pixel with ``SCISSOR_TEST``, then ``readPixels``
     * the single texel back. The alpha channel doubles as a hit flag
     * (cleared to 0, fragment shader writes 1) so we don't have to
     * unproject a depth value.
     */
    pickPoint(cssX: number, cssY: number): Vec3T | undefined {
        if (!this.pickAvailable || this.meshes.length === 0) return undefined;
        const gl = this.gl;
        // Make sure the back-buffer (and so the pick FBO) matches the
        // current layout before we map click coords to GL pixels.
        this.resize();
        if (this.canvas.width === 0 || this.canvas.height === 0) return undefined;

        if (!this.pickProgram) {
            this.pickProgram = this.compileProgram(PICK_VERT_SRC, PICK_FRAG_SRC);
            const uniform = (name: string): WebGLUniformLocation => {
                const u = gl.getUniformLocation(this.pickProgram!, name);
                if (!u) throw new Error(`pick uniform ${name} missing`);
                return u;
            };
            this.pickUniViewLoc  = uniform('u_view');
            this.pickUniProjLoc  = uniform('u_proj');
            this.pickUniModelLoc = uniform('u_model');
        }
        if (!this.ensurePickResources()) return undefined;

        const w = this.canvas.width, h = this.canvas.height;
        const dpr = w / Math.max(1, this.canvas.clientWidth);
        // CSS uses top-left origin; GL uses bottom-left.
        const devX = Math.max(0, Math.min(w - 1, Math.round(cssX * dpr)));
        const devY = Math.max(0, Math.min(h - 1, h - 1 - Math.round(cssY * dpr)));

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFb!);
        gl.viewport(0, 0, w, h);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(devX, devY, 1, 1);
        // Sentinel: alpha=0 means "no fragment shaded at this pixel".
        gl.clearBufferfv(gl.COLOR, 0, new Float32Array([0, 0, 0, 0]));
        gl.clear(gl.DEPTH_BUFFER_BIT);

        gl.useProgram(this.pickProgram!);
        const frame = this.cameraFrame(w, h);
        const proj  = this.projectionMatrix(w, h, frame);
        const view  = mat4LookAt(
            frame.eye,
            [frame.eye[0] + frame.forward[0], frame.eye[1] + frame.forward[1], frame.eye[2] + frame.forward[2]],
            frame.worldUpRef,
        );
        const model = mat4Identity();
        gl.uniformMatrix4fv(this.pickUniProjLoc!,  false, proj);
        gl.uniformMatrix4fv(this.pickUniViewLoc!,  false, view);
        gl.uniformMatrix4fv(this.pickUniModelLoc!, false, model);

        for (const m of this.meshes) {
            gl.bindVertexArray(m.vao);
            gl.drawElements(gl.TRIANGLES, m.indexCount, gl.UNSIGNED_INT, 0);
        }
        gl.bindVertexArray(null);

        const buf = new Float32Array(4);
        gl.readPixels(devX, devY, 1, 1, gl.RGBA, gl.FLOAT, buf);

        gl.disable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);

        if (buf[3] === 0) return undefined;
        return [buf[0], buf[1], buf[2]];
    }

    /**
     * Pick the (body, face) under the cursor. Returns ``undefined`` if
     * the click missed every body, the scene is empty, or the GPU
     * extension is unavailable. Implementation mirrors ``pickPoint``
     * but renders ``(body_idx, face_idx, 0, hit)`` into the entity
     * RGBA32F target instead of world position.
     */
    pickEntity(cssX: number, cssY: number): SelectionEntry | undefined {
        if (!this.pickAvailable || this.meshes.length === 0) return undefined;
        const gl = this.gl;
        this.resize();
        if (this.canvas.width === 0 || this.canvas.height === 0) return undefined;

        if (!this.pickEntityProgram) {
            this.pickEntityProgram = this.compileProgram(
                PICK_ENTITY_VERT_SRC, PICK_ENTITY_FRAG_SRC,
            );
            const u = (name: string): WebGLUniformLocation => {
                const loc = gl.getUniformLocation(this.pickEntityProgram!, name);
                if (!loc) throw new Error(`pickEntity uniform ${name} missing`);
                return loc;
            };
            this.pickEntityUniViewLoc  = u('u_view');
            this.pickEntityUniProjLoc  = u('u_proj');
            this.pickEntityUniModelLoc = u('u_model');
            this.pickEntityUniBodyLoc  = u('u_body_idx');
        }
        if (!this.ensurePickEntityResources()) return undefined;

        const w = this.canvas.width, h = this.canvas.height;
        const dpr  = w / Math.max(1, this.canvas.clientWidth);
        const devX = Math.max(0, Math.min(w - 1, Math.round(cssX * dpr)));
        const devY = Math.max(0, Math.min(h - 1, h - 1 - Math.round(cssY * dpr)));

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickEntityFb!);
        gl.viewport(0, 0, w, h);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(devX, devY, 1, 1);
        gl.clearBufferfv(gl.COLOR, 0, new Float32Array([0, 0, 0, 0]));
        gl.clear(gl.DEPTH_BUFFER_BIT);

        gl.useProgram(this.pickEntityProgram!);
        const frame = this.cameraFrame(w, h);
        const proj  = this.projectionMatrix(w, h, frame);
        const view  = mat4LookAt(
            frame.eye,
            [frame.eye[0] + frame.forward[0], frame.eye[1] + frame.forward[1], frame.eye[2] + frame.forward[2]],
            frame.worldUpRef,
        );
        const model = mat4Identity();
        gl.uniformMatrix4fv(this.pickEntityUniProjLoc!,  false, proj);
        gl.uniformMatrix4fv(this.pickEntityUniViewLoc!,  false, view);
        gl.uniformMatrix4fv(this.pickEntityUniModelLoc!, false, model);
        for (let i = 0; i < this.meshes.length; ++i) {
            gl.uniform1f(this.pickEntityUniBodyLoc!, i);
            const m = this.meshes[i];
            gl.bindVertexArray(m.vao);
            gl.drawElements(gl.TRIANGLES, m.indexCount, gl.UNSIGNED_INT, 0);
        }
        gl.bindVertexArray(null);

        const buf = new Float32Array(4);
        gl.readPixels(devX, devY, 1, 1, gl.RGBA, gl.FLOAT, buf);

        gl.disable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);

        if (buf[3] === 0) return undefined;
        // ``Math.round`` because the integer body/face ids come back as
        // single-precision floats; the values we wrote are small
        // integers so rounding is exact.
        const bodyIdx = Math.round(buf[0]);
        const faceIdx = Math.round(buf[1]);
        if (bodyIdx < 0 || bodyIdx >= this.meshes.length) return undefined;
        if (faceIdx < 0) return { bodyIdx };
        return { bodyIdx, faceIdx };
    }

    protected ensurePickEntityResources(): boolean {
        const gl = this.gl;
        const w = this.canvas.width, h = this.canvas.height;
        if (w === 0 || h === 0) return false;
        if (this.pickEntityFb && this.pickEntityW === w && this.pickEntityH === h) return true;

        if (this.pickEntityFb)    { gl.deleteFramebuffer(this.pickEntityFb);    this.pickEntityFb = undefined; }
        if (this.pickEntityColor) { gl.deleteTexture(this.pickEntityColor);     this.pickEntityColor = undefined; }
        if (this.pickEntityDepth) { gl.deleteRenderbuffer(this.pickEntityDepth); this.pickEntityDepth = undefined; }

        const color = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, color);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.bindTexture(gl.TEXTURE_2D, null);

        const depth = gl.createRenderbuffer()!;
        gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
        gl.bindRenderbuffer(gl.RENDERBUFFER, null);

        const fb = gl.createFramebuffer()!;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
                                gl.TEXTURE_2D, color, 0);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT,
                                   gl.RENDERBUFFER, depth);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            gl.deleteFramebuffer(fb);
            gl.deleteTexture(color);
            gl.deleteRenderbuffer(depth);
            console.warn('OpenNuts viewer: pickEntity FBO incomplete (0x' + status.toString(16) + ')');
            return false;
        }
        this.pickEntityFb    = fb;
        this.pickEntityColor = color;
        this.pickEntityDepth = depth;
        this.pickEntityW     = w;
        this.pickEntityH     = h;
        return true;
    }

    /**
     * Pick every body whose screen-space projection interacts with
     * the rectangle ``(cssX0, cssY0)`` -- ``(cssX1, cssY1)`` (CSS
     * pixels relative to the canvas top-left, corners in either
     * order). The returned entries are whole-body selections; face
     * granularity is intentionally not supported because window /
     * crossing semantics are body-level in standard CAD UIs.
     *
     * Mode determines what counts as "selected":
     *
     *   - ``window``   -- a body must lie *entirely* inside the
     *                     rectangle (none of its visible pixels
     *                     project outside it). This is the classic
     *                     SolidWorks / Fusion / Inventor left-to-
     *                     right drag.
     *
     *   - ``crossing`` -- a body must merely *touch* the rectangle
     *                     (at least one visible pixel projects
     *                     inside it). This is the right-to-left
     *                     drag.
     *
     * Implementation, entirely on the GPU (no CPU vertex storage):
     *
     *   1. Render the whole scene through the entity-pick program
     *      into the entity-pick FBO (RGBA32F, normal depth test).
     *      Each pixel then carries the topmost body's index in the
     *      red channel.
     *   2. ``readPixels`` the full framebuffer back into a
     *      Float32Array (small change with a 12 MB peak for a 1080p
     *      viewport; runs once per drag-release, not per frame).
     *   3. Walk pixels in JS, partitioning the set of body indices
     *      that appear into ``insideSet`` (pixels under the user's
     *      rectangle) and ``outsideSet`` (everywhere else).
     *   4. Combine per mode:
     *        crossing → insideSet
     *        window   → insideSet \ outsideSet
     *
     * "Fully behind another body" bodies don't contribute pixels at
     * all and are therefore unselectable -- the same rule as ``you
     * can only select what you can see`` that drives ``pickEntity``.
     *
     * This used to be implemented with ``ANY_SAMPLES_PASSED``
     * occlusion queries gated by a stencil-flagged rectangle, but
     * ANGLE/D3D11 quietly elides the rasterizer for fully write-
     * masked draws even when an occlusion query is active, which
     * made every query report zero samples and broke the gesture
     * silently. The readPixels path here is slightly more memory
     * hungry but has no such failure mode.
     */
    pickRectangle(
        cssX0: number, cssY0: number,
        cssX1: number, cssY1: number,
        mode: PickRectangleMode,
    ): SelectionEntry[] {
        if (!this.pickAvailable || this.meshes.length === 0) return [];
        const gl = this.gl;
        this.resize();
        const w = this.canvas.width, h = this.canvas.height;
        if (w === 0 || h === 0) return [];

        // Normalise + CSS → device pixels. CSS uses top-left origin,
        // GL uses bottom-left, so we flip Y after picking the min/max.
        const cssXMin = Math.min(cssX0, cssX1);
        const cssXMax = Math.max(cssX0, cssX1);
        const cssYMin = Math.min(cssY0, cssY1);
        const cssYMax = Math.max(cssY0, cssY1);
        const clientW = Math.max(1, this.canvas.clientWidth);
        const clientH = Math.max(1, this.canvas.clientHeight);
        const dpr = w / clientW;
        const rxL = Math.max(0, Math.min(w, Math.floor(cssXMin * dpr)));
        const rxR = Math.max(0, Math.min(w, Math.ceil (cssXMax * dpr)));
        const ryB = Math.max(0, Math.min(h, Math.floor((clientH - cssYMax) * dpr)));
        const ryT = Math.max(0, Math.min(h, Math.ceil ((clientH - cssYMin) * dpr)));
        if (rxR <= rxL || ryT <= ryB) return [];

        // Lazy-compile the entity-pick program (shared with pickEntity).
        if (!this.pickEntityProgram) {
            this.pickEntityProgram = this.compileProgram(
                PICK_ENTITY_VERT_SRC, PICK_ENTITY_FRAG_SRC,
            );
            const u = (name: string): WebGLUniformLocation => {
                const loc = gl.getUniformLocation(this.pickEntityProgram!, name);
                if (!loc) throw new Error(`pickEntity uniform ${name} missing`);
                return loc;
            };
            this.pickEntityUniViewLoc  = u('u_view');
            this.pickEntityUniProjLoc  = u('u_proj');
            this.pickEntityUniModelLoc = u('u_model');
            this.pickEntityUniBodyLoc  = u('u_body_idx');
        }
        if (!this.ensurePickEntityResources()) return [];

        // Render the whole scene into the entity-pick FBO. No scissor
        // -- we need ids for every visible pixel so we can later tell
        // "in-rect" from "out-of-rect" bodies in one readPixels.
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickEntityFb!);
        gl.viewport(0, 0, w, h);
        gl.disable(gl.SCISSOR_TEST);
        // alpha=0 sentinel means "no fragment shaded at this pixel".
        gl.clearBufferfv(gl.COLOR, 0, new Float32Array([0, 0, 0, 0]));
        gl.clear(gl.DEPTH_BUFFER_BIT);

        gl.useProgram(this.pickEntityProgram!);
        const frame = this.cameraFrame(w, h);
        const proj  = this.projectionMatrix(w, h, frame);
        const view  = mat4LookAt(
            frame.eye,
            [frame.eye[0] + frame.forward[0], frame.eye[1] + frame.forward[1], frame.eye[2] + frame.forward[2]],
            frame.worldUpRef,
        );
        const model = mat4Identity();
        gl.uniformMatrix4fv(this.pickEntityUniProjLoc!,  false, proj);
        gl.uniformMatrix4fv(this.pickEntityUniViewLoc!,  false, view);
        gl.uniformMatrix4fv(this.pickEntityUniModelLoc!, false, model);
        for (let i = 0; i < this.meshes.length; ++i) {
            gl.uniform1f(this.pickEntityUniBodyLoc!, i);
            const m = this.meshes[i];
            gl.bindVertexArray(m.vao);
            gl.drawElements(gl.TRIANGLES, m.indexCount, gl.UNSIGNED_INT, 0);
        }
        gl.bindVertexArray(null);

        // Pull the full frame back to the CPU.
        const buf = new Float32Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, buf);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);

        // Walk pixels. We track presence (a body has any pixel
        // inside / outside the rectangle) rather than counts -- the
        // window vs crossing decision only needs booleans, and a
        // ``Set<number>`` is much cheaper than a histogram.
        const insideSet  = new Set<number>();
        const outsideSet = new Set<number>();
        const nBodies = this.meshes.length;
        for (let y = 0; y < h; ++y) {
            const yInRect = (y >= ryB) && (y < ryT);
            const rowBase = y * w * 4;
            for (let x = 0; x < w; ++x) {
                const i = rowBase + x * 4;
                if (buf[i + 3] === 0) continue;  // unshaded pixel
                const body = Math.round(buf[i]);
                if (body < 0 || body >= nBodies) continue;
                if (yInRect && x >= rxL && x < rxR) {
                    insideSet.add(body);
                } else {
                    outsideSet.add(body);
                }
            }
        }

        const selected: SelectionEntry[] = [];
        insideSet.forEach(b => {
            if (mode === 'crossing' || !outsideSet.has(b)) {
                selected.push({ bodyIdx: b });
            }
        });
        // Keep results in stable body-index order so toggling /
        // appending the selection is deterministic.
        selected.sort((a, b) => a.bodyIdx - b.bodyIdx);
        return selected;
    }

    /**
     * Pan along the camera plane. The scene tracks the cursor 1:1 at
     * ``anchor``'s depth (or the orbit target's depth when no anchor is
     * supplied): moving the mouse one pixel moves the projection of
     * that world point exactly one pixel.
     *
     * Derivation: a perspective camera with vertical FOV ``fovY`` covers
     * ``2 * d * tan(fovY/2)`` world units of height at view-space depth
     * ``d``. So the world distance corresponding to one screen pixel at
     * that depth is ``(2 * d * tan(fovY/2)) / clientHeight``.
     */
    pan(dxPx: number, dyPx: number, anchor?: Vec3T): void {
        const h = Math.max(1, this.canvas.clientHeight);
        const frame = this.cameraFrame(this.canvas.clientWidth, h);

        let depth = this.camera.distance;
        if (anchor) {
            const d = (anchor[0] - frame.eye[0]) * frame.forward[0]
                    + (anchor[1] - frame.eye[1]) * frame.forward[1]
                    + (anchor[2] - frame.eye[2]) * frame.forward[2];
            if (d > 1e-6) depth = d;
        }
        const pixelToWorld = (2 * depth * Math.tan(frame.fovY / 2)) / h;
        // Screen +Y points down; world +Y points up.
        const dy = -dyPx;
        this.camera.target[0] -= (frame.right[0] * dxPx + frame.up[0] * dy) * pixelToWorld;
        this.camera.target[1] -= (frame.right[1] * dxPx + frame.up[1] * dy) * pixelToWorld;
        this.camera.target[2] -= (frame.right[2] * dxPx + frame.up[2] * dy) * pixelToWorld;
        this.fireCameraChange();
        this.markDirty();
    }

    /**
     * Wheel delta zoom (positive = zoom in). When ``pivot`` is supplied
     * the zoom is *cursor-anchored*: the world-space point at ``pivot``
     * stays under the same screen pixel before and after the scale, so
     * scrolling over a feature dollies straight into / out of that
     * feature instead of always around the view centre.
     *
     * The math mirrors ``rotate``'s "project, mutate, re-project, pan
     * to cancel the drift" pattern: scaling ``camera.distance`` only
     * moves ``eye`` along the view ray and leaves ``target`` (which is
     * what projects to screen-centre) fixed, so a non-central pivot
     * visibly drifts; ``pan`` at the pivot's depth puts it back.
     */
    zoom(delta: number, pivot?: Vec3T): void {
        this.cancelAnimation();
        const factor = Math.exp(-delta * 0.0015);
        const before = pivot ? this.projectToScreen(pivot) : undefined;
        this.camera.distance = Math.max(1e-3, this.camera.distance * factor);
        if (pivot && before) {
            const after = this.projectToScreen(pivot);
            if (after) this.pan(before[0] - after[0], before[1] - after[1], pivot);
        }
        this.fireCameraChange();
        this.markDirty();
    }

    /**
     * Drag-to-zoom (a.k.a. dolly): mouse-up shrinks the camera-to-pivot
     * distance, mouse-down grows it. Independent of ``zoom`` so the
     * sensitivity can be tuned to feel right for a slow gesture rather
     * than a discrete wheel tick. Accepts an optional cursor pivot
     * with the same screen-space invariant as ``zoom``.
     */
    zoomByDrag(dyPx: number, pivot?: Vec3T): void {
        this.cancelAnimation();
        const factor = Math.exp(dyPx * 0.005);
        const before = pivot ? this.projectToScreen(pivot) : undefined;
        this.camera.distance = Math.max(1e-3, this.camera.distance * factor);
        if (pivot && before) {
            const after = this.projectToScreen(pivot);
            if (after) this.pan(before[0] - after[0], before[1] - after[1], pivot);
        }
        this.fireCameraChange();
        this.markDirty();
    }

    markDirty(): void { this.dirty = true; }

    /**
     * Synchronise the canvas drawing buffer size with its laid-out size.
     * Returns true if the size changed.
     */
    resize(): boolean {
        const cssW = this.canvas.clientWidth | 0;
        const cssH = this.canvas.clientHeight | 0;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.floor(cssW * dpr));
        const h = Math.max(1, Math.floor(cssH * dpr));
        if (this.canvas.width === w && this.canvas.height === h) return false;
        this.canvas.width = w;
        this.canvas.height = h;
        this.markDirty();
        return true;
    }

    // ---------------------------------------------------------------
    // Internals.
    // ---------------------------------------------------------------

    protected startLoop(): void {
        const tick = () => {
            if (this.disposed) return;
            this.resize();
            if (this.animation) this.advanceAnimation(performance.now());
            if (this.dirty) {
                this.draw();
                this.dirty = false;
            }
            this.rafHandle = requestAnimationFrame(tick);
        };
        this.rafHandle = requestAnimationFrame(tick);
    }

    /**
     * Step the active camera animation forward to ``now`` (ms). Updates
     * the orbit camera in place; flips projection at midway through
     * the move so the user perceives the ortho/perspective swap as a
     * coordinated part of the transition rather than a side effect.
     */
    protected advanceAnimation(now: number): void {
        const a = this.animation;
        if (!a) return;
        const raw = (now - a.startTime) / a.duration;
        const done = raw >= 1;
        const t = smootherstep(Math.max(0, Math.min(1, raw)));

        // Slerp the orientation quaternion, then decompose back into
        // the (yaw, pitch, roll) triple the renderer reads from. The
        // decomposition can swap hemispheres at poles; ``pickClosestOrbit``
        // keeps it continuous with the previous frame's triple so the
        // rendered image doesn't pop.
        const q = quatSlerp(a.qFrom, a.qTo, t);
        const { forward, right, up } = basisFromQuat(q);
        const decomposed = basisToYawPitchRoll(forward, right, up);
        const triple = pickClosestOrbit({
            yaw: this.camera.yaw, pitch: this.camera.pitch, roll: this.camera.roll,
        }, decomposed);
        this.camera.yaw   = triple.yaw;
        this.camera.pitch = triple.pitch;
        this.camera.roll  = triple.roll;

        this.camera.distance = a.fromDist + (a.toDist - a.fromDist) * t;
        this.camera.target = [
            a.fromTarget[0] + (a.toTarget[0] - a.fromTarget[0]) * t,
            a.fromTarget[1] + (a.toTarget[1] - a.fromTarget[1]) * t,
            a.fromTarget[2] + (a.toTarget[2] - a.fromTarget[2]) * t,
        ];
        if (a.fromProjection !== a.toProjection) {
            // Crossfade: switch at the midpoint so the bigger
            // perceptual change (camera angle) is already mostly
            // resolved when the optic switch happens.
            this.projectionMode = (raw >= 0.5) ? a.toProjection : a.fromProjection;
        }
        this.fireCameraChange();
        this.markDirty();
        if (done) {
            // Snap to the *exact* triple the caller asked for so we
            // don't accumulate decomposition drift from the slerp.
            this.camera.yaw   = wrapAngle(a.toYaw);
            this.camera.pitch = wrapAngle(a.toPitch);
            this.camera.roll  = wrapAngle(a.toRoll);
            this.camera.distance = a.toDist;
            this.camera.target   = [a.toTarget[0], a.toTarget[1], a.toTarget[2]];
            this.projectionMode  = a.toProjection;
            const onDone = a.onDone;
            this.animation = undefined;
            this.fireCameraChange();
            if (onDone) {
                try { onDone(); } catch { /* ignore */ }
            }
        }
    }

    /**
     * Cancel any in-flight camera animation. Called by every manual
     * camera mutation (rotate / pan / zoom / orbitDelta) so the user's
     * direct input always wins over a programmatic move.
     */
    cancelAnimation(): void {
        if (!this.animation) return;
        this.animation = undefined;
    }

    /**
     * Smoothly interpolate the camera toward a target view. Any field
     * left undefined inherits from the *in-flight* target if one is
     * pending (so a half-finished move composes with the new one),
     * otherwise from the current camera state. Returns immediately;
     * progress is driven by the RAF loop.
     *
     * The orientation is interpolated via quaternion slerp from the
     * current live basis to the new target basis -- this gives a
     * great-circle path on the rotation manifold instead of the
     * "curly" trajectory you'd get from independent yaw/pitch/roll
     * lerps when a multi-axis change is required.
     */
    animateTo(target: AnimateTarget): void {
        const duration = Math.max(0, target.durationMs ?? 420);
        if (duration <= 0) {
            // Snap.
            if (target.yaw        !== undefined) this.camera.yaw   = wrapAngle(target.yaw);
            if (target.pitch      !== undefined) this.camera.pitch = wrapAngle(target.pitch);
            if (target.roll       !== undefined) this.camera.roll  = wrapAngle(target.roll);
            if (target.distance   !== undefined) this.camera.distance = target.distance;
            if (target.target     !== undefined) this.camera.target   = [target.target[0], target.target[1], target.target[2]];
            if (target.projection !== undefined) this.projectionMode = target.projection;
            this.cancelAnimation();
            this.fireCameraChange();
            this.markDirty();
            if (target.onDone) try { target.onDone(); } catch { /* ignore */ }
            return;
        }

        // "Where the camera is heading right now" -- the in-flight
        // target if one is pending, else the live state. Unspecified
        // fields in the new request inherit from this so a partially-
        // completed animation composes with the new one instead of
        // collapsing back to the mid-animation orbit.
        const base = this.getCameraTarget();
        const toYaw   = target.yaw      ?? base.yaw;
        const toPitch = target.pitch    ?? base.pitch;
        const toRoll  = target.roll     ?? base.roll;
        const toDist  = target.distance ?? base.distance;
        const toTarg: Vec3T = target.target
            ? [target.target[0], target.target[1], target.target[2]]
            : [base.target[0],   base.target[1],   base.target[2]];
        const toProj  = target.projection ?? base.projection;

        this.animation = {
            startTime: performance.now(),
            duration,
            qFrom:   viewQuat(this.camera.yaw, this.camera.pitch, this.camera.roll),
            qTo:     viewQuat(toYaw, toPitch, toRoll),
            toYaw, toPitch, toRoll,
            fromDist:  this.camera.distance,
            toDist,
            fromTarget: [this.camera.target[0], this.camera.target[1], this.camera.target[2]],
            toTarget:   toTarg,
            fromProjection: this.projectionMode,
            toProjection:   toProj,
            onDone: target.onDone,
        };
        this.markDirty();
    }

    // ---------------------------------------------------------------
    // Camera state accessors used by the AxisPilot overlay.
    // ---------------------------------------------------------------

    /** Snapshot the current orbit + projection state. */
    getCameraSnapshot(): OrbitCameraSnapshot {
        return {
            yaw:        this.camera.yaw,
            pitch:      this.camera.pitch,
            roll:       this.camera.roll,
            distance:   this.camera.distance,
            target:     [this.camera.target[0], this.camera.target[1], this.camera.target[2]],
            projection: this.projectionMode,
        };
    }

    /**
     * The orbit / projection state the camera is *heading toward*.
     * With an in-flight animation this returns the animation's
     * target (where it would land if uninterrupted); with no
     * animation it returns the same as ``getCameraSnapshot``.
     *
     * Use this when stacking deltas so the result composes against
     * the user's intended destination -- e.g. rapid roll-arrow
     * clicks that should always sum to a clean rotation regardless
     * of how the animation is timed.
     */
    getCameraTarget(): OrbitCameraSnapshot {
        const a = this.animation;
        if (a) {
            return {
                yaw:        a.toYaw,
                pitch:      a.toPitch,
                roll:       a.toRoll,
                distance:   a.toDist,
                target:     [a.toTarget[0], a.toTarget[1], a.toTarget[2]],
                projection: a.toProjection,
            };
        }
        return this.getCameraSnapshot();
    }

    /**
     * Camera basis (forward, right, up) at the *target* orbit triple.
     * The AxisPilot's arrow / face / corner click handlers read this
     * to apply their basis rotations against the camera's intended
     * destination, not the live mid-animation state -- so chaining
     * arrow clicks always advances the camera by clean 90° steps
     * even when the animations overlap.
     */
    getCameraTargetBasis(): { forward: Vec3T; right: Vec3T; up: Vec3T } {
        const t = this.getCameraTarget();
        return viewBasis(t.yaw, t.pitch, t.roll);
    }

    /**
     * The current camera direction (target → eye, normalised) in world
     * space. The AxisPilot uses this to decide what face is in front of
     * the camera and to compute the deltas for "set current view as
     * Front / Top".
     */
    getCameraDirWorld(): Vec3T {
        const cy = Math.cos(this.camera.yaw), sy = Math.sin(this.camera.yaw);
        const cp = Math.cos(this.camera.pitch), sp = Math.sin(this.camera.pitch);
        return vec3Normalize([cp * sy, sp, cp * cy]);
    }

    /**
     * Current screen-up direction in world space (after roll). Used by
     * the cube's "set current view as Front / Top" routines to align
     * the cube's labels naturally.
     */
    getCameraScreenUpWorld(): Vec3T {
        const w = Math.max(1, this.canvas.clientWidth);
        const h = Math.max(1, this.canvas.clientHeight);
        const frame = this.cameraFrame(w, h);
        return [frame.up[0], frame.up[1], frame.up[2]];
    }

    /** Right vector of the current camera (in world). */
    getCameraScreenRightWorld(): Vec3T {
        const w = Math.max(1, this.canvas.clientWidth);
        const h = Math.max(1, this.canvas.clientHeight);
        const frame = this.cameraFrame(w, h);
        return [frame.right[0], frame.right[1], frame.right[2]];
    }

    /** Active projection mode. */
    getProjectionMode(): ProjectionMode { return this.projectionMode; }

    /** Set the projection mode without animation. */
    setProjectionMode(mode: ProjectionMode): void {
        if (this.projectionMode === mode) return;
        this.projectionMode = mode;
        this.fireCameraChange();
        this.markDirty();
    }

    /**
     * If a camera animation is in flight, change its target
     * projection mode in place, leaving every other target
     * (yaw / pitch / roll / distance / target) untouched. Returns
     * ``true`` if there was an animation to update, ``false``
     * otherwise.
     *
     * Used by the AxisPilot widget so that disabling "ortho on face
     * click" mid-animation redirects the projection end-state to
     * perspective rather than (a) letting the animation land in
     * ortho and then triggering a separate snap-back, or (b) calling
     * ``animateTo`` to replace the whole animation, which would also
     * freeze the in-flight orbit interpolation.
     */
    overrideAnimationProjection(target: ProjectionMode): boolean {
        if (!this.animation) return false;
        this.animation.toProjection = target;
        return true;
    }

    /** Returns a defensive copy of the current home view. */
    getHome(): OrbitCameraSnapshot {
        return {
            yaw:        this.home.yaw,
            pitch:      this.home.pitch,
            roll:       this.home.roll,
            distance:   this.home.distance,
            target:     [this.home.target[0], this.home.target[1], this.home.target[2]],
            projection: this.home.projection,
        };
    }

    /** Capture the current camera state as the home view. */
    snapshotHome(): void {
        this.home = this.getCameraSnapshot();
    }

    /** Replace the home view explicitly (used to restore from prefs). */
    setHome(snapshot: OrbitCameraSnapshot): void {
        this.home = {
            yaw:        wrapAngle(snapshot.yaw),
            pitch:      wrapAngle(snapshot.pitch),
            roll:       wrapAngle(snapshot.roll),
            distance:   snapshot.distance,
            target:     [snapshot.target[0], snapshot.target[1], snapshot.target[2]],
            projection: snapshot.projection,
        };
    }

    /** Animate back to the saved home view. */
    goHome(durationMs = 480): void {
        this.animateTo({
            yaw:        this.home.yaw,
            pitch:      this.home.pitch,
            roll:       this.home.roll,
            distance:   this.home.distance,
            target:     this.home.target,
            projection: this.home.projection,
            durationMs,
        });
    }

    /**
     * Subscribe to camera changes. The listener fires after every
     * orbit/pan/zoom/animation step. Returns an unsubscribe handle.
     */
    onCameraChange(listener: () => void): { dispose(): void } {
        this.cameraChangeListeners.push(listener);
        return {
            dispose: () => {
                const i = this.cameraChangeListeners.indexOf(listener);
                if (i >= 0) this.cameraChangeListeners.splice(i, 1);
            },
        };
    }

    protected fireCameraChange(): void {
        for (const l of this.cameraChangeListeners) {
            try { l(); } catch { /* ignore */ }
        }
    }

    protected draw(): void {
        const gl = this.gl;
        const w = this.canvas.width, h = this.canvas.height;
        gl.viewport(0, 0, w, h);
        const [r, g, b, a] = this.background;
        gl.clearColor(r, g, b, a);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

        const frame = this.cameraFrame(w, h);
        const proj = this.projectionMatrix(w, h, frame);
        const target: Vec3T = [
            frame.eye[0] + frame.forward[0],
            frame.eye[1] + frame.forward[1],
            frame.eye[2] + frame.forward[2],
        ];
        const view = mat4LookAt(frame.eye, target, frame.worldUpRef);
        const model = mat4Identity();

        // ---- Pass 1: base shading -----------------------------------
        if (this.meshes.length > 0) {
            gl.useProgram(this.program);
            gl.uniformMatrix4fv(this.uniProjLoc,  false, proj);
            gl.uniformMatrix4fv(this.uniViewLoc,  false, view);
            gl.uniformMatrix4fv(this.uniModelLoc, false, model);
            gl.uniform3f(this.uniCameraPosLoc, frame.eye[0], frame.eye[1], frame.eye[2]);
            gl.uniform3f(this.uniBaseColorLoc, this.bodyColor[0], this.bodyColor[1], this.bodyColor[2]);
            for (const m of this.meshes) {
                gl.bindVertexArray(m.vao);
                gl.drawElements(gl.TRIANGLES, m.indexCount, gl.UNSIGNED_INT, 0);
            }
            gl.bindVertexArray(null);
        }

        // ---- Pass 2: selection tint ----------------------------------
        //
        // Re-render selected geometry through the same shader but with
        // ``u_base_color`` swapped for the selection tint. ``DepthFunc
        // = LEQUAL`` lets the second draw of identical triangles pass
        // the depth test (the original depth equals itself), so no
        // polygon-offset shenanigans are needed for the new colour to
        // win. We restore the default ``LESS`` afterwards.
        if (this.selection.length > 0 && this.meshes.length > 0) {
            gl.useProgram(this.program);
            gl.depthFunc(gl.LEQUAL);
            gl.uniform3f(this.uniBaseColorLoc,
                this.selectionTintColor[0],
                this.selectionTintColor[1],
                this.selectionTintColor[2]);
            for (const entry of this.selection) {
                const mesh = this.meshes[entry.bodyIdx];
                if (!mesh) continue;
                gl.bindVertexArray(mesh.vao);
                if (entry.faceIdx === undefined) {
                    gl.drawElements(gl.TRIANGLES, mesh.indexCount, gl.UNSIGNED_INT, 0);
                } else {
                    const face = mesh.faces[entry.faceIdx];
                    if (!face) continue;
                    gl.drawElements(gl.TRIANGLES, face.triangleCount, gl.UNSIGNED_INT,
                                    face.triangleStart * 4);
                }
            }
            gl.bindVertexArray(null);
            gl.depthFunc(gl.LESS);
        }

        // ---- Pass 3: GridPilot ---------------------------------------
        // Drawn after the opaque mesh passes so meshes occlude the
        // grid via the depth buffer; the grid itself uses alpha
        // blending and does not write depth, so it doesn't interfere
        // with the outline composite. Drawn unconditionally on the
        // active set of planes, including with an empty scene -- the
        // grid is still useful as a reference when nothing's loaded.
        this.drawGridPass(view, proj, frame, w, h);

        // ---- Pass 4: outline -----------------------------------------
        if (this.selection.length > 0 && this.meshes.length > 0) {
            this.drawOutlinePass(view, proj, model, w, h);
        }
    }

    /**
     * Build the per-frame outline overlay for the current selection.
     * Renders selected silhouettes into a single-channel R8 mask FBO
     * (depth-off, "x-ray" mode) then composites a 1-pixel edge around
     * each masked region onto the default framebuffer. No-op when the
     * required FBO resources are unavailable (e.g. ``EXT_color_buffer
     * _float`` is missing -- the mask is R8 which is core, but we share
     * the same gating as the rest of the GPU pick paths for simplicity).
     */
    protected drawOutlinePass(view: Mat4, proj: Mat4, model: Mat4, w: number, h: number): void {
        const gl = this.gl;
        if (!this.ensureOutlineResources()) return;

        // -- Mask fill.
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.outlineMaskFb!);
        gl.viewport(0, 0, w, h);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        gl.useProgram(this.outlineMaskProgram!);
        gl.uniformMatrix4fv(this.outlineMaskUniProjLoc!,  false, proj);
        gl.uniformMatrix4fv(this.outlineMaskUniViewLoc!,  false, view);
        gl.uniformMatrix4fv(this.outlineMaskUniModelLoc!, false, model);
        for (const entry of this.selection) {
            const mesh = this.meshes[entry.bodyIdx];
            if (!mesh) continue;
            gl.bindVertexArray(mesh.vao);
            if (entry.faceIdx === undefined) {
                gl.drawElements(gl.TRIANGLES, mesh.indexCount, gl.UNSIGNED_INT, 0);
            } else {
                const face = mesh.faces[entry.faceIdx];
                if (!face) continue;
                gl.drawElements(gl.TRIANGLES, face.triangleCount, gl.UNSIGNED_INT,
                                face.triangleStart * 4);
            }
        }
        gl.bindVertexArray(null);

        // -- Composite: edge-detect the mask onto the default framebuffer.
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, w, h);
        gl.useProgram(this.outlineCompositeProgram!);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.outlineMaskColor!);
        gl.uniform1i(this.outlineCompositeUniMask!,    0);
        gl.uniform2f(this.outlineCompositeUniInvSize!, 1 / w, 1 / h);
        gl.uniform3f(this.outlineCompositeUniColor!,
            this.selectionOutlineColor[0],
            this.selectionOutlineColor[1],
            this.selectionOutlineColor[2]);
        gl.bindVertexArray(this.outlineEmptyVao!);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
        gl.bindTexture(gl.TEXTURE_2D, null);

        // Restore the default state for subsequent main passes.
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.CULL_FACE);
    }

    /**
     * Draw the active GridPilot planes. Called from ``draw`` after the
     * opaque mesh passes and the selection tint, before the outline
     * composite. No-op when every plane is disabled (the early
     * ``return`` skips program compile and bind altogether).
     *
     * Each enabled plane gets one screen-aligned blended quad with
     * the same shader: per-plane orientation, extent, and axis
     * colours come in as uniforms so the GL state setup happens
     * once and only the uniforms change between draws. Alpha
     * blending is enabled with ``depthMask(false)`` so the grid is
     * occluded by opaque geometry (via the depth buffer the mesh
     * pass already wrote) but doesn't write depth itself -- two
     * intersecting grid planes blend in screen order without
     * occluding each other, and the subsequent outline composite
     * sees the unaltered depth buffer.
     */
    protected drawGridPass(view: Mat4, proj: Mat4, frame: CameraFrame, w: number, h: number): void {
        void w;
        const o = this.gridOptions;
        if (!o.xyEnabled && !o.yzEnabled && !o.zxEnabled) return;
        const gl = this.gl;
        if (!this.ensureGridResources()) return;

        gl.useProgram(this.gridProgram!);
        gl.uniformMatrix4fv(this.gridUniViewLoc!, false, view);
        gl.uniformMatrix4fv(this.gridUniProjLoc!, false, proj);
        gl.uniform3f(this.gridUniCameraPosLoc!, frame.eye[0], frame.eye[1], frame.eye[2]);

        // Theme: gray grid, darker rim, axis-coloured cardinal lines.
        // Matches the AxisPilot face / arrow palette so the cube and
        // the world grid read as parts of the same colour system.
        gl.uniform3f(this.gridUniGridColorLoc!,   0.45, 0.45, 0.50);
        gl.uniform3f(this.gridUniBorderColorLoc!, 0.20, 0.20, 0.24);

        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.disable(gl.CULL_FACE);
        gl.depthMask(false);

        gl.bindVertexArray(this.gridQuadVao!);

        // Plane definitions. ``axisColorU`` / ``axisColorV`` are the
        // RGB tints applied to the in-plane axis lines (drawn at
        // v_uv.y=0 and v_uv.x=0 respectively in plane-local coords).
        // The U direction lies along the first letter of the plane
        // name, V along the second:
        //
        //   XY plane: U=X (red), V=Y (green)
        //   YZ plane: U=Y (green), V=Z (blue)
        //   ZX plane: U=Z (blue), V=X (red)
        type Plane = {
            enabled: boolean;
            uDir: Vec3T; vDir: Vec3T;
            uIndex: 0 | 1 | 2;   // index into AABB for this plane's U dimension
            vIndex: 0 | 1 | 2;
            normalIndex: 0 | 1 | 2;
            axisU: Vec3T; axisV: Vec3T;
        };
        const planes: Plane[] = [
            // XY plane (z=0): U=X, V=Y, normal=Z
            { enabled: o.xyEnabled,
              uDir: [1, 0, 0], vDir: [0, 1, 0],
              uIndex: 0, vIndex: 1, normalIndex: 2,
              axisU: [0.84, 0.18, 0.18], axisV: [0.18, 0.62, 0.22] },
            // YZ plane (x=0): U=Y, V=Z, normal=X
            { enabled: o.yzEnabled,
              uDir: [0, 1, 0], vDir: [0, 0, 1],
              uIndex: 1, vIndex: 2, normalIndex: 0,
              axisU: [0.18, 0.62, 0.22], axisV: [0.18, 0.42, 0.92] },
            // ZX plane (y=0): U=Z, V=X, normal=Y
            { enabled: o.zxEnabled,
              uDir: [0, 0, 1], vDir: [1, 0, 0],
              uIndex: 2, vIndex: 0, normalIndex: 1,
              axisU: [0.18, 0.42, 0.92], axisV: [0.84, 0.18, 0.18] },
        ];

        const bounded = o.bounded;
        // Density driven by camera distance + viewport height, snapped
        // to a power of ten -- shared with ``getGridMajorStep`` so the
        // widget's tick labels and the shader use identical intervals.
        const majorStep = this.getGridMajorStep();
        const minorStep = majorStep / 10;
        void frame;  // kept in the signature for symmetry with other passes

        for (const p of planes) {
            if (!p.enabled) continue;

            // Compute the plane's centre and half-extent. In bounded
            // mode we ask ``getBoundedPlane`` so the widget label
            // overlay and the shader use byte-identical numbers. In
            // infinite mode we follow the camera target on the
            // plane and use a half-extent proportional to camera
            // distance (capped well inside the far plane so the
            // quad's edge is never visible -- the distance fade
            // kicks in long before then).
            let cx: number, cy: number, cz: number;
            let halfU: number, halfV: number;
            let fadeStart: number, fadeEnd: number;
            if (bounded) {
                const id = (p === planes[0]) ? 'xy'
                         : (p === planes[1]) ? 'yz' : 'zx';
                const geom = this.getBoundedPlane(id);
                if (!geom) continue;
                cx = geom.center[0]; cy = geom.center[1]; cz = geom.center[2];
                halfU = geom.halfU;
                halfV = geom.halfV;
                const diag = Math.hypot(halfU, halfV) * 2 + this.camera.distance;
                fadeStart = diag * 10;
                fadeEnd   = diag * 11;
            } else {
                const t = this.camera.target;
                const tc: Vec3T = [t[0], t[1], t[2]];
                tc[p.normalIndex] = 0;
                cx = tc[0]; cy = tc[1]; cz = tc[2];
                const half = this.camera.distance * 50;
                halfU = half; halfV = half;
                fadeStart = this.camera.distance * 20;
                fadeEnd   = half * 0.95;
            }

            gl.uniform3f(this.gridUniCenterLoc!, cx, cy, cz);
            gl.uniform3f(this.gridUniUDirLoc!,   p.uDir[0], p.uDir[1], p.uDir[2]);
            gl.uniform3f(this.gridUniVDirLoc!,   p.vDir[0], p.vDir[1], p.vDir[2]);
            gl.uniform2f(this.gridUniExtentLoc!, halfU, halfV);
            gl.uniform1f(this.gridUniMinorStepLoc!, minorStep);
            gl.uniform1f(this.gridUniMajorStepLoc!, majorStep);
            gl.uniform3f(this.gridUniAxisUColorLoc!, p.axisU[0], p.axisU[1], p.axisU[2]);
            gl.uniform3f(this.gridUniAxisVColorLoc!, p.axisV[0], p.axisV[1], p.axisV[2]);
            gl.uniform1i(this.gridUniBoundedLoc!, bounded ? 1 : 0);
            gl.uniform1f(this.gridUniFadeStartLoc!, fadeStart);
            gl.uniform1f(this.gridUniFadeEndLoc!,   fadeEnd);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }

        gl.bindVertexArray(null);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        gl.enable(gl.CULL_FACE);
    }

    /**
     * Lazily compile the grid program and build the shared 4-vertex
     * (-1..+1) plane-local quad VAO. Returns ``false`` only on a
     * compile / link failure (the wrapped ``compileProgram`` throws
     * in that case, so realistically this is always ``true``; the
     * boolean matches the shape of the other ``ensure*Resources``
     * helpers).
     */
    protected ensureGridResources(): boolean {
        const gl = this.gl;
        if (!this.gridProgram) {
            this.gridProgram = this.compileProgram(GRID_VERT_SRC, GRID_FRAG_SRC);
            const u = (name: string): WebGLUniformLocation => {
                const loc = gl.getUniformLocation(this.gridProgram!, name);
                if (!loc) throw new Error(`grid uniform ${name} missing`);
                return loc;
            };
            this.gridUniViewLoc        = u('u_view');
            this.gridUniProjLoc        = u('u_proj');
            this.gridUniCenterLoc      = u('u_center');
            this.gridUniUDirLoc        = u('u_u_dir');
            this.gridUniVDirLoc        = u('u_v_dir');
            this.gridUniExtentLoc      = u('u_extent');
            this.gridUniCameraPosLoc   = u('u_camera_pos');
            this.gridUniMinorStepLoc   = u('u_minor_step');
            this.gridUniMajorStepLoc   = u('u_major_step');
            this.gridUniGridColorLoc   = u('u_grid_color');
            this.gridUniAxisUColorLoc  = u('u_axis_u_color');
            this.gridUniAxisVColorLoc  = u('u_axis_v_color');
            this.gridUniBoundedLoc     = u('u_bounded');
            this.gridUniBorderColorLoc = u('u_border_color');
            this.gridUniFadeStartLoc   = u('u_fade_start');
            this.gridUniFadeEndLoc     = u('u_fade_end');
        }
        if (!this.gridQuadVao) {
            this.gridQuadVao = gl.createVertexArray()!;
            this.gridQuadBuf = gl.createBuffer()!;
            gl.bindVertexArray(this.gridQuadVao);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.gridQuadBuf);
            // TRIANGLE_STRIP: (-1,-1), (+1,-1), (-1,+1), (+1,+1).
            const verts = new Float32Array([
                -1, -1,
                 1, -1,
                -1,  1,
                 1,  1,
            ]);
            gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
            gl.bindVertexArray(null);
        }
        return true;
    }

    /**
     * Lazily compile the outline programs and (re)create the R8 mask
     * FBO when its size doesn't match the drawing buffer. Returns
     * ``false`` and silently disables the outline if the FBO is
     * incomplete (very rare on WebGL2, but be defensive: R8 is core but
     * not universally exposed as a colour-renderable format on every
     * driver).
     */
    protected ensureOutlineResources(): boolean {
        const gl = this.gl;
        const w = this.canvas.width, h = this.canvas.height;
        if (w === 0 || h === 0) return false;

        if (!this.outlineMaskProgram) {
            this.outlineMaskProgram = this.compileProgram(
                OUTLINE_MASK_VERT_SRC, OUTLINE_MASK_FRAG_SRC,
            );
            const u = (name: string): WebGLUniformLocation => {
                const loc = gl.getUniformLocation(this.outlineMaskProgram!, name);
                if (!loc) throw new Error(`outline mask uniform ${name} missing`);
                return loc;
            };
            this.outlineMaskUniViewLoc  = u('u_view');
            this.outlineMaskUniProjLoc  = u('u_proj');
            this.outlineMaskUniModelLoc = u('u_model');
        }
        if (!this.outlineCompositeProgram) {
            this.outlineCompositeProgram = this.compileProgram(
                FULLSCREEN_VERT_SRC, OUTLINE_COMPOSITE_FRAG_SRC,
            );
            const u = (name: string): WebGLUniformLocation => {
                const loc = gl.getUniformLocation(this.outlineCompositeProgram!, name);
                if (!loc) throw new Error(`outline composite uniform ${name} missing`);
                return loc;
            };
            this.outlineCompositeUniMask    = u('u_mask');
            this.outlineCompositeUniInvSize = u('u_inv_size');
            this.outlineCompositeUniColor   = u('u_outline_color');
        }
        if (!this.outlineEmptyVao) {
            // The composite vertex shader synthesises positions from
            // gl_VertexID, so the VAO carries no buffers -- we still
            // need *some* VAO bound for the draw call to be valid.
            this.outlineEmptyVao = gl.createVertexArray()!;
        }

        if (this.outlineMaskFb && this.outlineMaskW === w && this.outlineMaskH === h) return true;
        if (this.outlineMaskFb)    { gl.deleteFramebuffer(this.outlineMaskFb);    this.outlineMaskFb = undefined; }
        if (this.outlineMaskColor) { gl.deleteTexture(this.outlineMaskColor);     this.outlineMaskColor = undefined; }

        const color = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, color);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, w, h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindTexture(gl.TEXTURE_2D, null);

        const fb = gl.createFramebuffer()!;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
                                gl.TEXTURE_2D, color, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            gl.deleteFramebuffer(fb);
            gl.deleteTexture(color);
            console.warn('OpenNuts viewer: outline FBO incomplete (0x' + status.toString(16) + ')');
            return false;
        }
        this.outlineMaskFb    = fb;
        this.outlineMaskColor = color;
        this.outlineMaskW     = w;
        this.outlineMaskH     = h;
        return true;
    }

    /**
     * Build the (eye, basis, frustum) for the current orbit camera. The
     * canvas size is passed in so the same helper works for both the
     * device-pixel draw path and the CSS-pixel pick path.
     *
     * When ``camera.roll`` is non-zero the world-up reference passed
     * to ``mat4LookAt`` is rotated by ``roll`` around the forward axis;
     * everything else (project, pan, pick) reads ``right`` and ``up``
     * from this same frame so stays consistent.
     */
    protected cameraFrame(viewportW: number, viewportH: number): CameraFrame {
        void viewportW; void viewportH;  // aspect-independent for now
        const cy = Math.cos(this.camera.yaw), sy = Math.sin(this.camera.yaw);
        const cp = Math.cos(this.camera.pitch), sp = Math.sin(this.camera.pitch);
        const dir: Vec3T = [cp * sy, sp, cp * cy];
        const eye: Vec3T = [
            this.camera.target[0] + dir[0] * this.camera.distance,
            this.camera.target[1] + dir[1] * this.camera.distance,
            this.camera.target[2] + dir[2] * this.camera.distance,
        ];
        // Shared helper: pole-flips world-up, falls back to a yaw-
        // only basis at the singular pitch, and applies roll. The
        // animation interpolation, AxisPilot, and ``basisToYawPitchRoll``
        // all use the same convention so round-trips are exact.
        const { forward, right, up } = viewBasis(
            this.camera.yaw, this.camera.pitch, this.camera.roll,
        );

        return {
            eye,
            forward,
            right,
            up,
            // ``mat4LookAt`` recomputes (side, up) from (forward, up_ref).
            // If we pass the global (0, 1, 0) here when forward is
            // parallel to it (top / bottom view), forward × up_ref
            // collapses and the view matrix goes NaN. ``up`` is the
            // already-resolved post-pole-flip / post-roll basis, so
            // ``mat4LookAt(eye, target, frame.up)`` reproduces our
            // (right, up, -forward) at every pitch including poles.
            worldUpRef: up,
            fovY: Math.PI / 4,
            near: this.camera.distance * 0.01,
            far:  this.camera.distance * 100,
        };
    }

    /**
     * Build the projection matrix for the current camera. Selects
     * perspective vs orthographic based on ``projectionMode``; the
     * ortho frustum height is sized so an object at the target plane
     * has the same on-screen size as it would under perspective (so
     * switching modes feels continuous, not a jump-cut).
     */
    protected projectionMatrix(w: number, h: number, frame: CameraFrame): Mat4 {
        const aspect = w / Math.max(1, h);
        if (this.projectionMode === 'orthographic') {
            const heightHalf = this.camera.distance * Math.tan(frame.fovY / 2);
            const widthHalf  = heightHalf * aspect;
            return mat4Ortho(-widthHalf, widthHalf, -heightHalf, heightHalf, frame.near, frame.far);
        }
        return mat4Perspective(frame.fovY, aspect, frame.near, frame.far);
    }

    protected uploadMesh(name: string, mesh: MeshResult): UploadedMesh {
        const gl = this.gl;
        const positions = new Float32Array(mesh.positions);
        let normals: Float32Array;
        if (mesh.normals.length === positions.length && mesh.normals.length > 0) {
            normals = new Float32Array(mesh.normals);
        } else {
            normals = new Float32Array(positions.length);
            this.fallbackNormals(positions, mesh.triangles, normals);
        }

        const indices = new Uint32Array(mesh.triangles);

        // Build the per-vertex face_idx attribute by stamping each face's
        // index across its (vertex_start .. vertex_start+vertex_count)
        // slice. Vertices not covered by any face entry (which shouldn't
        // happen, but be defensive) get -1 so the pick shader can tell
        // them apart from face 0.
        const faceIdx = new Float32Array(positions.length / 3);
        faceIdx.fill(-1);
        const uploadedFaces: UploadedFace[] = [];
        for (let i = 0; i < mesh.faces.length; ++i) {
            const f = mesh.faces[i];
            const fi = f.face_index;
            for (let v = 0; v < f.vertex_count; ++v) {
                const idx = f.vertex_start + v;
                if (idx < faceIdx.length) faceIdx[idx] = fi;
            }
            uploadedFaces.push({
                triangleStart: f.triangle_start,
                triangleCount: f.triangle_count,
            });
        }

        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const posBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(ATTR_LOC_POSITION);
        gl.vertexAttribPointer(ATTR_LOC_POSITION, 3, gl.FLOAT, false, 0, 0);
        const normBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
        gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(ATTR_LOC_NORMAL);
        gl.vertexAttribPointer(ATTR_LOC_NORMAL, 3, gl.FLOAT, false, 0, 0);
        const faceBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, faceBuf);
        gl.bufferData(gl.ARRAY_BUFFER, faceIdx, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(ATTR_LOC_FACE_IDX);
        gl.vertexAttribPointer(ATTR_LOC_FACE_IDX, 1, gl.FLOAT, false, 0, 0);
        const idxBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
        gl.bindVertexArray(null);

        // Centroid + radius for the framing helper, plus the AABB
        // used by the bounded GridPilot mode. Done in a single
        // position-buffer pass for both numbers.
        let cx = 0, cy = 0, cz = 0;
        const n = positions.length / 3;
        let xMin = positions[0], yMin = positions[1], zMin = positions[2];
        let xMax = xMin, yMax = yMin, zMax = zMin;
        for (let i = 0; i < positions.length; i += 3) {
            const px = positions[i], py = positions[i + 1], pz = positions[i + 2];
            cx += px; cy += py; cz += pz;
            if (px < xMin) xMin = px; else if (px > xMax) xMax = px;
            if (py < yMin) yMin = py; else if (py > yMax) yMax = py;
            if (pz < zMin) zMin = pz; else if (pz > zMax) zMax = pz;
        }
        cx /= n; cy /= n; cz /= n;
        let r2 = 0;
        for (let i = 0; i < positions.length; i += 3) {
            const dx = positions[i]   - cx;
            const dy = positions[i+1] - cy;
            const dz = positions[i+2] - cz;
            const d2 = dx*dx + dy*dy + dz*dz;
            if (d2 > r2) r2 = d2;
        }

        return {
            name,
            vao,
            posBuffer:  posBuf,
            normBuffer: normBuf,
            faceBuffer: faceBuf,
            idxBuffer:  idxBuf,
            indexCount: indices.length,
            centroid:   [cx, cy, cz],
            radius:     Math.sqrt(r2),
            aabbMin:    [xMin, yMin, zMin],
            aabbMax:    [xMax, yMax, zMax],
            faces:      uploadedFaces,
        };
    }

    /** Generate flat normals when the kernel didn't provide any. */
    protected fallbackNormals(positions: Float32Array, triangles: number[], out: Float32Array): void {
        for (let t = 0; t < triangles.length; t += 3) {
            const ia = triangles[t]     * 3;
            const ib = triangles[t + 1] * 3;
            const ic = triangles[t + 2] * 3;
            const ax = positions[ia],   ay = positions[ia+1], az = positions[ia+2];
            const e1: Vec3T = [positions[ib]-ax, positions[ib+1]-ay, positions[ib+2]-az];
            const e2: Vec3T = [positions[ic]-ax, positions[ic+1]-ay, positions[ic+2]-az];
            const nx = e1[1]*e2[2] - e1[2]*e2[1];
            const ny = e1[2]*e2[0] - e1[0]*e2[2];
            const nz = e1[0]*e2[1] - e1[1]*e2[0];
            const rl = 1 / Math.max(1e-12, Math.hypot(nx, ny, nz));
            const ux = nx * rl, uy = ny * rl, uz = nz * rl;
            for (const i of [ia, ib, ic]) {
                out[i]   += ux;
                out[i+1] += uy;
                out[i+2] += uz;
            }
        }
        // Renormalise per vertex (cheap because face count is bounded).
        for (let i = 0; i < out.length; i += 3) {
            const rl = 1 / Math.max(1e-12, Math.hypot(out[i], out[i+1], out[i+2]));
            out[i] *= rl; out[i+1] *= rl; out[i+2] *= rl;
        }
    }

    protected compileShader(type: number, src: string): WebGLShader {
        const gl = this.gl;
        const s = gl.createShader(type);
        if (!s) throw new Error('createShader returned null');
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
            const log = gl.getShaderInfoLog(s);
            gl.deleteShader(s);
            throw new Error('shader compile failed: ' + (log ?? '<no log>'));
        }
        return s;
    }

    /**
     * (Re)create the pick framebuffer when its size doesn't match the
     * canvas's drawing buffer. Returns ``true`` once the FBO is ready,
     * ``false`` on incompatible state (zero-sized canvas, incomplete
     * framebuffer). Cheap when already in sync.
     */
    protected ensurePickResources(): boolean {
        const gl = this.gl;
        const w = this.canvas.width, h = this.canvas.height;
        if (w === 0 || h === 0) return false;
        if (this.pickFb && this.pickW === w && this.pickH === h) return true;

        if (this.pickFb)    { gl.deleteFramebuffer(this.pickFb);     this.pickFb    = undefined; }
        if (this.pickColor) { gl.deleteTexture(this.pickColor);      this.pickColor = undefined; }
        if (this.pickDepth) { gl.deleteRenderbuffer(this.pickDepth); this.pickDepth = undefined; }

        const color = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, color);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.bindTexture(gl.TEXTURE_2D, null);

        const depth = gl.createRenderbuffer()!;
        gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
        gl.bindRenderbuffer(gl.RENDERBUFFER, null);

        const fb = gl.createFramebuffer()!;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
                                gl.TEXTURE_2D, color, 0);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT,
                                   gl.RENDERBUFFER, depth);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            gl.deleteFramebuffer(fb);
            gl.deleteTexture(color);
            gl.deleteRenderbuffer(depth);
            console.warn('OpenNuts viewer: pick FBO incomplete (0x' + status.toString(16) + ')');
            return false;
        }

        this.pickFb    = fb;
        this.pickColor = color;
        this.pickDepth = depth;
        this.pickW     = w;
        this.pickH     = h;
        return true;
    }

    protected compileProgram(vSrc: string, fSrc: string): WebGLProgram {
        const gl = this.gl;
        const vs = this.compileShader(gl.VERTEX_SHADER, vSrc);
        const fs = this.compileShader(gl.FRAGMENT_SHADER, fSrc);
        const p = gl.createProgram();
        if (!p) throw new Error('createProgram returned null');
        gl.attachShader(p, vs);
        gl.attachShader(p, fs);
        gl.linkProgram(p);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
            const log = gl.getProgramInfoLog(p);
            gl.deleteProgram(p);
            throw new Error('program link failed: ' + (log ?? '<no log>'));
        }
        return p;
    }
}
