/**
 * GLSL ES 300 shaders for the AxisPilot overlay. Three programs in
 * total:
 *
 *   - CUBE_DISPLAY:  shaded cube with per-face label sampled from a
 *                    TEXTURE_2D_ARRAY layer; tints the fragment when
 *                    its region matches ``u_hover_region``.
 *   - CUBE_PICK:     writes the region id into a pick FBO so the
 *                    runtime can locate the region under the cursor.
 *   - INDICATOR_*:   2D NDC primitives with a per-shape palette index
 *                    resolved to a fill colour in the fragment shader.
 */

// ===================================================================
// Cube display.
// ===================================================================

export const CUBE_DISPLAY_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3  a_position;
layout(location = 1) in vec3  a_normal;
layout(location = 2) in vec2  a_uv;
layout(location = 3) in float a_region;
layout(location = 4) in float a_face_idx;

uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_model;
uniform mat3 u_normal_mat;

out vec3  v_normal;
out vec3  v_world;
out vec2  v_uv;
flat out float v_region;
flat out float v_face_idx;

void main() {
    vec4 world = u_model * vec4(a_position, 1.0);
    v_world  = world.xyz;
    v_normal = u_normal_mat * a_normal;
    v_uv     = a_uv;
    v_region = a_region;
    v_face_idx = a_face_idx;
    gl_Position = u_proj * u_view * world;
}
`;

export const CUBE_DISPLAY_FRAG = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec3  v_normal;
in vec3  v_world;
in vec2  v_uv;
flat in float v_region;
flat in float v_face_idx;

uniform vec3  u_camera_pos;
uniform sampler2DArray u_labels;
uniform float u_hover_region;
uniform vec3  u_face_color;
uniform vec3  u_edge_color;
uniform vec3  u_corner_color;
uniform vec3  u_hover_color;
uniform float u_face_alpha;       // base alpha for the cube body (labels stay opaque)

out vec4 fragColor;

void main() {
    vec3 N = normalize(v_normal);
    vec3 V = normalize(u_camera_pos - v_world);
    // Soft headlight + ambient floor; faces grazing away of the camera
    // dim but never go fully dark so labels stay legible everywhere.
    float NdotV = clamp(dot(N, V), 0.0, 1.0);
    float shade = 0.78 + 0.22 * NdotV;

    // Choose the base colour by region kind: faces 1..6,
    // edges 7..18, corners 19..26. The flat varying carries integer
    // values exactly even after rasterisation so equality tests are safe.
    vec3 base;
    if (v_region <= 6.5) {
        base = u_face_color;
    } else if (v_region <= 18.5) {
        base = u_edge_color;
    } else {
        base = u_corner_color;
    }

    // Hover highlight: blend with the hover tint (and brighten slightly).
    if (abs(v_region - u_hover_region) < 0.5 && u_hover_region > 0.5) {
        base = mix(base, u_hover_color, 0.85);
        shade = min(1.0, shade + 0.10);
    }

    vec3 color = base * shade;

    // Label sample on face quads. v_face_idx is -1 for non-face
    // primitives; we guard before sampling so the texture array
    // layer is always valid.
    //
    // The label texture is GL_RGBA8: each face baked the face name
    // and the world-axis compass with their own colours, and uses
    // alpha to mark "drawn" vs "blank" pixels. Composite the label
    // texel over the lit face colour using its alpha, *and* drive
    // the fragment alpha up to 1.0 wherever the label paints so
    // glyphs and axis arms stay crisp even when the cube body is
    // semi-transparent.
    float lblA = 0.0;
    if (v_face_idx >= 0.0) {
        vec4 lbl = texture(u_labels, vec3(v_uv, v_face_idx));
        color = mix(color, lbl.rgb, lbl.a);
        lblA = lbl.a;
    }

    float alpha = mix(u_face_alpha, 1.0, lblA);
    fragColor = vec4(color, alpha);
}
`;

// ===================================================================
// Cube picking. Same VAO; reads only ``a_position`` and ``a_region``.
// ===================================================================

export const CUBE_PICK_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3  a_position;
layout(location = 3) in float a_region;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_model;
flat out float v_region;
void main() {
    v_region = a_region;
    gl_Position = u_proj * u_view * u_model * vec4(a_position, 1.0);
}
`;

export const CUBE_PICK_FRAG = `#version 300 es
precision highp float;
flat in float v_region;
out vec4 fragColor;
void main() {
    fragColor = vec4(v_region, 0.0, 0.0, 1.0);
}
`;

// ===================================================================
// Region border lines.
//
// Same camera matrices as the cube; pulls in only ``a_position`` and
// applies a tiny camera-side z-bias so the lines render on top of the
// cube fragments without z-fighting. The cube draws first with depth
// write enabled, then the lines re-test against that depth buffer --
// edges hidden behind the cube's front silhouette therefore fail the
// depth test and never appear, which keeps a convex-cube wireframe
// look without an explicit hidden-line removal pass.
// ===================================================================

export const BORDER_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_position;
uniform mat4 u_view;
uniform mat4 u_proj;
uniform mat4 u_model;
uniform float u_z_bias;        // camera-space z bias, e.g. 0.0008
void main() {
    vec4 clip = u_proj * u_view * u_model * vec4(a_position, 1.0);
    clip.z -= u_z_bias * clip.w;
    gl_Position = clip;
}
`;

export const BORDER_FRAG = `#version 300 es
precision highp float;
uniform vec4 u_color;
out vec4 fragColor;
void main() {
    fragColor = u_color;
}
`;

// ===================================================================
// Indicator (2D NDC) display.
//
// Two attributes: ``a_pos_px`` is in CSS-px relative to the canvas
// centre; ``a_region`` + ``a_palette`` are flat per-shape. The vertex
// shader maps pixel coords to NDC using ``u_canvas_size``.
// ===================================================================

export const INDICATOR_DISPLAY_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2  a_pos_px;
layout(location = 1) in float a_region;
layout(location = 2) in float a_palette;
uniform vec2  u_canvas_size;   // CSS px
flat out float v_region;
flat out float v_palette;
void main() {
    vec2 ndc = a_pos_px / (u_canvas_size * 0.5);
    // Pixel-space +y is down; clip-space +y is up.
    gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
    v_region  = a_region;
    v_palette = a_palette;
}
`;

export const INDICATOR_DISPLAY_FRAG = `#version 300 es
precision highp float;
flat in float v_region;
flat in float v_palette;
uniform float u_hover_region;
uniform vec3  u_arrow_color;
uniform vec3  u_arrow_hover_color;
uniform vec3  u_home_body_color;
uniform vec3  u_home_roof_color;
uniform vec3  u_home_hover_color;
out vec4 fragColor;
void main() {
    // Pick padding triangles use palette = -1 as a sentinel so they
    // participate in the picking pass (as oversized hit targets)
    // but stay invisible in the display pass. Discarding here is
    // the simplest way to hide them without juggling two index buffers.
    if (v_palette < -0.5) discard;

    vec3 c;
    bool isHome = (v_region > 32.5);   // REGION.HOME == 33
    bool hover = abs(v_region - u_hover_region) < 0.5 && u_hover_region > 0.5;
    if (isHome) {
        if (hover) {
            c = u_home_hover_color;
        } else {
            // palette: 1 = body, 2 = roof.
            c = (v_palette > 1.5) ? u_home_roof_color : u_home_body_color;
        }
    } else {
        c = hover ? u_arrow_hover_color : u_arrow_color;
    }
    fragColor = vec4(c, 1.0);
}
`;

// ===================================================================
// Indicator picking. Reads only ``a_pos_px`` and ``a_region``.
// ===================================================================

export const INDICATOR_PICK_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2  a_pos_px;
layout(location = 1) in float a_region;
uniform vec2  u_canvas_size;
flat out float v_region;
void main() {
    vec2 ndc = a_pos_px / (u_canvas_size * 0.5);
    gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
    v_region = a_region;
}
`;

export const INDICATOR_PICK_FRAG = `#version 300 es
precision highp float;
flat in float v_region;
out vec4 fragColor;
void main() {
    fragColor = vec4(v_region, 0.0, 0.0, 1.0);
}
`;

// ===================================================================
// A subtle backplate: a soft round disc behind the cube, slightly
// translucent, drawn before the cube to give the overlay a clean
// "chip" look against busy 3D scenes. Pure procedural circle in the
// fragment shader (smoothstep edge antialiasing).
// ===================================================================

export const BACKPLATE_VERT = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
    // Synthesise a fullscreen triangle from gl_VertexID.
    vec2 p = vec2((gl_VertexID & 1) << 1, gl_VertexID & 2);
    v_uv = p;
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const BACKPLATE_FRAG = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform vec4 u_color;     // RGBA fill
uniform float u_radius;   // 0..1, fraction of the canvas's smaller half-extent
uniform float u_softness; // edge blur in normalised units (0.001..0.05)
out vec4 fragColor;
void main() {
    vec2 p = v_uv * 2.0 - 1.0;
    float r = length(p);
    float edge = smoothstep(u_radius, u_radius - u_softness, r);
    if (edge <= 0.001) discard;
    fragColor = vec4(u_color.rgb, u_color.a * edge);
}
`;
