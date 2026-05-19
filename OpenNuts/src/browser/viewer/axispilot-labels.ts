/**
 * Per-face label texture generator for the AxisPilot overlay.
 *
 * Each cube face is drawn into a 2D canvas, and the canvas is uploaded
 * as one layer of an RGBA8 ``TEXTURE_2D_ARRAY``. The cube fragment
 * shader samples ``texture(u_labels, vec3(uv, faceIdx))`` and alpha-
 * composites the result over the cube's base colour.
 *
 * Each face shows two things:
 *
 *   1. A large face name (FRONT / TOP / BACK / ...) drawn in the
 *      face's text colour.
 *
 *   2. A world-axis "compass" radiating from the centre: thin coloured
 *      lines with arrow-heads and labels ("X" / "Y" / "Z"), one per
 *      world axis whose direction has a meaningful in-plane component
 *      on this face.
 *
 *      The axes always reflect *world* X / Y / Z. Because the cube's
 *      label space can be re-mapped via ``setCubeOrientation`` (e.g.
 *      "Set current view as Front"), the host calls
 *      ``updateLabelTextureArray`` whenever the cube-to-world
 *      orientation changes so the on-face compass stays correct.
 *      The face *names* are intrinsic to each cube-local face and
 *      don't depend on the orientation.
 */

import { FACE_BASES, FaceBasis } from './axispilot-geometry';
import { Quat, Vec3, quatConjugate, quatRotate, vec3Dot } from './cube-math';

/** Per-face render parameters. RGB triples are in [0, 1] linear space. */
export interface LabelRenderOptions {
    /** Cube-local → world rotation. Identity means cube +Z = world +Z. */
    cubeToWorld: Quat;
    /** Colour for the central face name (FRONT / TOP / ...). */
    nameColor: Vec3;
    /** Colour for the X-axis compass arm + "X" label. */
    axisX: Vec3;
    /** Colour for the Y-axis compass arm + "Y" label. */
    axisY: Vec3;
    /** Colour for the Z-axis compass arm + "Z" label. */
    axisZ: Vec3;
}

/**
 * Allocate an RGBA8 texture array and populate it with the six face
 * canvases. Caller owns ``deleteTexture``. ``size`` is in CSS pixels;
 * we apply the device pixel ratio so labels stay sharp on hi-DPI.
 */
export function buildLabelTextureArray(
    gl: WebGL2RenderingContext,
    size: number,
    options: LabelRenderOptions,
): WebGLTexture {
    const px = layerPx(size);
    const layers = FACE_BASES.length;

    const tex = gl.createTexture();
    if (!tex) throw new Error('axispilot: failed to allocate label texture');
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, px, px, layers);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);

    updateLabelTextureArray(gl, tex, size, options);
    return tex;
}

/**
 * Re-render every face layer into an existing texture, e.g. after the
 * user changes the cube-to-world orientation. The texture must have
 * been created by ``buildLabelTextureArray`` (matching size + format).
 */
export function updateLabelTextureArray(
    gl: WebGL2RenderingContext,
    tex: WebGLTexture,
    size: number,
    options: LabelRenderOptions,
): void {
    const px = layerPx(size);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    for (const fb of FACE_BASES) {
        const data = renderFaceLabel(fb, options, px);
        gl.texSubImage3D(
            gl.TEXTURE_2D_ARRAY,
            0,                  // level
            0, 0, fb.faceIdx,   // xoffset, yoffset, zoffset (layer)
            px, px, 1,          // width, height, depth
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            data,
        );
    }
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
}

function layerPx(size: number): number {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    return Math.round(size * dpr);
}

/**
 * Rasterise a single face into an RGBA byte buffer of length
 * ``size * size * 4``. Uses a hidden Canvas2D context.
 */
function renderFaceLabel(
    fb: FaceBasis,
    opt: LabelRenderOptions,
    size: number,
): Uint8Array {
    const canvas = document.createElement('canvas');
    canvas.width  = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('axispilot: 2D canvas context unavailable');

    ctx.clearRect(0, 0, size, size);

    // ---- World-axis compass --------------------------------------------
    //
    // Project the world X / Y / Z axes into the face-plane basis
    // (screenRight, screenUp). The face's outward normal is the third
    // basis vector, so an axis that's nearly parallel to the normal
    // ends up with a tiny in-plane magnitude and is hidden -- this
    // matches the user expectation that the axis "into" the face
    // doesn't get drawn on it.
    drawAxisCompass(ctx, fb, opt, size);

    // ---- Face name -----------------------------------------------------
    //
    // Drawn last so the central text composites over any axis arm
    // segments that pass close to the centre (in oblique cube
    // orientations, axes can radiate from any direction).
    drawFaceName(ctx, fb.label, opt.nameColor, size);

    // ---- Read back as RGBA ----------------------------------------------
    //
    // Canvas2D rows grow downward, but our cube face UVs map (s, t)=0
    // to the screen-bottom corner, so flip rows on the way out.
    const img = ctx.getImageData(0, 0, size, size);
    const out = new Uint8Array(size * size * 4);
    const rowBytes = size * 4;
    for (let row = 0; row < size; ++row) {
        const srcBase = (size - 1 - row) * rowBytes;
        const dstBase = row * rowBytes;
        for (let i = 0; i < rowBytes; ++i) {
            out[dstBase + i] = img.data[srcBase + i];
        }
    }
    return out;
}

// =====================================================================
// Drawing helpers (face name, axis compass).
// =====================================================================

function drawFaceName(
    ctx: CanvasRenderingContext2D,
    label: string,
    color: Vec3,
    size: number,
): void {
    // The compass arms run along two opposite face edges, so the
    // centre is unobstructed. To keep face names visually uniform
    // across the cube we always size them to fit the *longest* face
    // label ("BOTTOM"), so each face's text ends up at the same px
    // size regardless of its character count.
    //
    // We also horizontally compress the glyphs by ``SCALE_X`` so
    // "BOTTOM" can grow vertically while staying inside the face,
    // letting the labels look much bolder than a fully-proportional
    // font would allow at this small canvas size.
    const SCALE_X       = 0.82;
    const onCanvasMaxW  = size * 0.96;             // width AFTER horizontal scale
    const measuredMaxW  = onCanvasMaxW / SCALE_X;  // measureText is unscaled

    let fontPx = Math.round(size * 0.55);
    ctx.font = `800 ${fontPx}px Arial, Helvetica, sans-serif`;
    while (ctx.measureText('BOTTOM').width > measuredMaxW && fontPx > 12) {
        fontPx -= 2;
        ctx.font = `800 ${fontPx}px Arial, Helvetica, sans-serif`;
    }

    ctx.save();
    ctx.translate(size / 2, size / 2);
    ctx.scale(SCALE_X, 1);
    ctx.textAlign    = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle    = vec3ToCss(color);
    ctx.fillText(label, 0, 0);
    ctx.restore();
}

function drawAxisCompass(
    ctx: CanvasRenderingContext2D,
    fb: FaceBasis,
    opt: LabelRenderOptions,
    size: number,
): void {
    // Bring world axes into cube-local space so we can dot them with
    // this face's in-plane basis.
    const inv = quatConjugate(opt.cubeToWorld);
    const xCube = quatRotate(inv, [1, 0, 0]);
    const yCube = quatRotate(inv, [0, 1, 0]);
    const zCube = quatRotate(inv, [0, 0, 1]);

    const arms: AxisArm[] = [
        axisArm('X', opt.axisX, xCube, fb),
        axisArm('Y', opt.axisY, yCube, fb),
        axisArm('Z', opt.axisZ, zCube, fb),
    ];

    // Hide axes whose in-plane projection is too small to read; that's
    // typically the world axis closest to the face normal. cos(82°) ≈
    // 0.139 -- anything below that is treated as "into / out of the
    // face" and skipped, which leaves the two cleanly-in-plane axes
    // for an axis-aligned cube orientation.
    const MIN_IN_PLANE = 0.16;
    const visible = arms.filter(arm => arm.mag >= MIN_IN_PLANE);
    if (visible.length === 0) return;

    // Pick a single shared origin corner for *all* visible axes by
    // looking at the sum of their in-plane projections: the origin
    // sits at the corner *opposite* the average tip direction, so the
    // arms naturally radiate "into" the face.
    //
    // For an axis-aligned cube this lands the origin at the unique
    // corner where each visible arm has a positive component in
    // exactly one of (screenRight, screenUp); the arm tips then
    // reach the two far edges. For oblique cube orientations all
    // three arms share the same origin and the algorithm still
    // produces a sensible "lower-most" / "right-most" corner.
    let sumU = 0;
    let sumV = 0;
    for (const arm of visible) { sumU += arm.u; sumV += arm.v; }

    // ``signR``/``signU`` are the face-screen sign of the *origin*:
    //   -1 → low (left / bottom), +1 → high (right / top).
    const signR: number = sumU >  1e-3 ? -1 : sumU < -1e-3 ?  1 : -1;
    const signU: number = sumV >  1e-3 ? -1 : sumV < -1e-3 ?  1 : -1;

    // Layout constants. ``inset`` is how far the arm sits from the
    // face boundary; small enough that the arm visually hugs the
    // edge but big enough that the arrow-head + label don't clip.
    // ``labelFont`` is intentionally large -- the X / Y / Z glyphs
    // are now roughly twice their original height, so ``labelPerp``
    // and ``labelPull`` give them the room they need while staying
    // inside the face.
    const inset       = size * 0.055;
    const lineWidth   = Math.max(2, Math.round(size * 0.026));
    const headLen     = size * 0.090;
    const headWid     = size * 0.075;
    const labelFont   = Math.round(size * 0.220);
    const labelPerp   = size * 0.155;   // distance from arm to label, into face
    const labelPull   = size * 0.090;   // distance from tip back along arm

    const minX = inset, maxX = size - inset;
    const minY = inset, maxY = size - inset;
    // Origin in canvas pixels. Face-screen ``signU`` flips for canvas
    // because canvas y grows downward.
    const originX = signR < 0 ? minX : maxX;
    const originY = signU < 0 ? maxY : minY;

    // Approximate face-centre direction from the origin in canvas
    // coords; used to pick which side of each arm the label sits on
    // so it always falls inside the face.
    const towardCenterX = (size * 0.5) - originX;
    const towardCenterY = (size * 0.5) - originY;

    for (const arm of visible) {
        // Unit in-plane direction in face-screen coords, then in
        // canvas coords (canvas y is inverted relative to screenUp).
        const invMag = 1 / arm.mag;
        const du =  arm.u * invMag;
        const dv =  arm.v * invMag;
        const dxC =  du;
        const dyC = -dv;

        // Largest ``t`` along the arm where the tip stays inside the
        // [inset, size-inset]² box. For an axis-aligned arm this is
        // the full edge length; for an oblique arm it's the chord
        // from the origin to the first face boundary it hits.
        let tMax = Infinity;
        if (dxC > 1e-6)  tMax = Math.min(tMax, (maxX - originX) / dxC);
        if (dxC < -1e-6) tMax = Math.min(tMax, (minX - originX) / dxC);
        if (dyC > 1e-6)  tMax = Math.min(tMax, (maxY - originY) / dyC);
        if (dyC < -1e-6) tMax = Math.min(tMax, (minY - originY) / dyC);
        if (!isFinite(tMax) || tMax <= 0) continue;

        // Scale by in-plane magnitude so an axis that's mostly
        // perpendicular to the face still reads as "shorter". For a
        // fully-in-plane axis (mag = 1) this is a no-op.
        const armLen = tMax * arm.mag;
        const tipX = originX + dxC * armLen;
        const tipY = originY + dyC * armLen;

        // Stem.
        ctx.strokeStyle = vec3ToCss(arm.color);
        ctx.fillStyle   = vec3ToCss(arm.color);
        ctx.lineWidth   = lineWidth;
        ctx.lineCap     = 'butt';
        ctx.beginPath();
        ctx.moveTo(originX, originY);
        ctx.lineTo(tipX, tipY);
        ctx.stroke();

        // Arrow head: filled isoceles triangle whose tip sits exactly
        // at (tipX, tipY) and base sits ``headLen`` back along the
        // stem. The fill covers the line's (butt) end neatly.
        const baseX = tipX - dxC * headLen;
        const baseY = tipY - dyC * headLen;
        const perpX = -dyC;
        const perpY =  dxC;
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(baseX + perpX * headWid * 0.5, baseY + perpY * headWid * 0.5);
        ctx.lineTo(baseX - perpX * headWid * 0.5, baseY - perpY * headWid * 0.5);
        ctx.closePath();
        ctx.fill();

        // Pick the perpendicular that points into the face (toward
        // the centre) so the glyph never sits on the face boundary
        // or off-canvas.
        const dot1 = perpX * towardCenterX + perpY * towardCenterY;
        const perpDirX = dot1 >= 0 ?  perpX : -perpX;
        const perpDirY = dot1 >= 0 ?  perpY : -perpY;

        // Glyph: a hair past the arrow head, into the face. The
        // pullback nudges it back along the stem so it visually
        // hugs the tip rather than floating in front of the head.
        const labelX = tipX - dxC * labelPull + perpDirX * labelPerp;
        const labelY = tipY - dyC * labelPull + perpDirY * labelPerp;
        ctx.font         = `800 ${labelFont}px Arial, Helvetica, sans-serif`;
        ctx.textAlign    = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(arm.label, labelX, labelY);
    }
}

interface AxisArm {
    label: string;
    color: Vec3;
    /** Component along the face's screenRight basis vector. */
    u:     number;
    /** Component along the face's screenUp basis vector. */
    v:     number;
    /** sqrt(u² + v²); used to skip near-perpendicular axes. */
    mag:   number;
}

function axisArm(label: string, color: Vec3, axisCube: Vec3, fb: FaceBasis): AxisArm {
    const u = vec3Dot(axisCube, fb.screenRight);
    const v = vec3Dot(axisCube, fb.screenUp);
    return { label, color, u, v, mag: Math.hypot(u, v) };
}

function vec3ToCss(c: Vec3): string {
    const r = Math.round(clamp01(c[0]) * 255);
    const g = Math.round(clamp01(c[1]) * 255);
    const b = Math.round(clamp01(c[2]) * 255);
    return `rgb(${r}, ${g}, ${b})`;
}

function clamp01(x: number): number {
    return x < 0 ? 0 : x > 1 ? 1 : x;
}
