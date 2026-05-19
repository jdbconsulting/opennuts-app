/**
 * Procedural beveled-cube geometry for the AxisPilot overlay.
 *
 * The cube has 26 interactive regions:
 *
 *   - 6  face quads     (one per ±X / ±Y / ±Z face)
 *   - 12 edge chamfers  (one per pair of adjacent faces)
 *   - 8  corner chamfers (one per (±X, ±Y, ±Z) corner)
 *
 * Each vertex carries:
 *   - position (vec3)   in cube-local space, half-extent ``s``
 *   - normal   (vec3)   used by the headlight shading
 *   - uv       (vec2)   into the per-face label texture (face quads only)
 *   - region   (float)  REGION enum value for picking
 *   - faceIdx  (float)  texture-array layer for label sampling (face quads
 *                       only; -1 elsewhere so the fragment shader knows
 *                       to skip the texture sample)
 *
 * The geometry is generated once at startup; nothing in here mutates at
 * runtime, so callers just upload the buffers and never touch them
 * again. Picking writes to the same VAOs (only ``a_position`` and
 * ``a_region`` are read by the pick shader).
 */

import { Vec3, vec3Cross, vec3Dot, vec3Normalize, vec3Sub } from './cube-math';

// =====================================================================
// Region IDs.
//
// Numbered so that ``r > 0 && r <= 6`` identifies a face, ``r >= 7 &&
// r <= 18`` an edge, ``r >= 19 && r <= 26`` a corner; the gap-free
// numbering simplifies the GPU-readback path (pick shader writes
// ``region`` into a R32F channel; the JS side rounds to nearest int
// and consults this enum).
// =====================================================================

export const REGION = {
    NONE: 0,

    FACE_PX: 1,  // +X "RIGHT"
    FACE_NX: 2,  // -X "LEFT"
    FACE_PY: 3,  // +Y "TOP"
    FACE_NY: 4,  // -Y "BOTTOM"
    FACE_PZ: 5,  // +Z "FRONT"
    FACE_NZ: 6,  // -Z "BACK"

    // Edges between (faceA, faceB). Naming: "EDGE_<axisAxisign><axisBSign>"
    // where the two listed axes are the ones whose face normals are
    // non-zero on this edge (the third axis is the run direction).
    // For instance EDGE_PX_PY runs along Z, sharing the +X and +Y faces.
    EDGE_PX_PY: 7,
    EDGE_PX_NY: 8,
    EDGE_NX_PY: 9,
    EDGE_NX_NY: 10,
    EDGE_PX_PZ: 11,
    EDGE_PX_NZ: 12,
    EDGE_NX_PZ: 13,
    EDGE_NX_NZ: 14,
    EDGE_PY_PZ: 15,
    EDGE_PY_NZ: 16,
    EDGE_NY_PZ: 17,
    EDGE_NY_NZ: 18,

    // Corners (sign pattern XYZ).
    CORNER_PPP: 19,
    CORNER_PPN: 20,
    CORNER_PNP: 21,
    CORNER_PNN: 22,
    CORNER_NPP: 23,
    CORNER_NPN: 24,
    CORNER_NNP: 25,
    CORNER_NNN: 26,

    // Indicators (drawn in the 2D overlay pass).
    ARROW_UP:    27,
    ARROW_DOWN:  28,
    ARROW_LEFT:  29,
    ARROW_RIGHT: 30,
    ROLL_CW:     31,
    ROLL_CCW:    32,
    HOME:        33,
} as const;

export type Region = (typeof REGION)[keyof typeof REGION];

/** Per-region metadata used by the click handler in the host widget. */
export interface RegionInfo {
    region:     Region;
    /**
     * Outward direction in cube-local space (== unit vector from cube
     * centre toward the geometric centroid of the region). For faces
     * this is the face normal; for edges the average of the two
     * adjacent face normals; for corners the average of the three.
     *
     * Click → animate camera so that this direction in WORLD space
     * (transformed by ``cubeToWorldQuat``) points from the orbit
     * target toward the eye.
     */
    direction:  Vec3;
    kind:       'face' | 'edge' | 'corner';
}

/** Lookup the metadata for a region id. Returns ``undefined`` for indicators. */
export function regionInfo(region: Region): RegionInfo | undefined {
    return REGION_INFO_TABLE[region];
}

/** Iterate over every clickable cube region (faces, edges, corners). */
export function allCubeRegions(): RegionInfo[] {
    return CUBE_REGIONS_LIST;
}

/** Iterate over the 6 face regions only. */
export function allFaceRegions(): RegionInfo[] {
    return CUBE_REGIONS_LIST.filter(r => r.kind === 'face');
}

// =====================================================================
// Per-face screen basis. Each face has an outward normal plus a 2D
// (right, up) screen basis -- the basis the user sees when looking at
// that face from outside the cube. We use this basis to (a) build the
// face quad with consistent UVs (so face labels appear upright), (b)
// step the "adjacent face" arrows in a screen-aligned way, and (c)
// roll between two face views in the screen plane.
// =====================================================================

export interface FaceBasis {
    /** ``REGION.FACE_*``. */
    region:        Region;
    /** Texture-array layer index (0..5). */
    faceIdx:       number;
    /** Outward face normal (cube-local). */
    normal:        Vec3;
    /** Screen-right vector when looking at this face from outside. */
    screenRight:   Vec3;
    /** Screen-up vector when looking at this face from outside. */
    screenUp:      Vec3;
    /** Display label drawn into the face's label texture. */
    label:         string;
}

/**
 * The 6 face bases. Order matches ``faceIdx`` (0..5):
 *   0 = +X RIGHT, 1 = -X LEFT, 2 = +Y TOP, 3 = -Y BOTTOM,
 *   4 = +Z FRONT, 5 = -Z BACK.
 *
 * The (right, up) bases are chosen so that when the camera occupies
 * the "canonical" view for that face -- yaw/pitch chosen so the
 * camera's screen-right matches ``screenRight`` and screen-up matches
 * ``screenUp`` -- the label reads upright. They mirror the basis the
 * main renderer's ``cameraFrame`` returns at each axis-aligned view
 * (verified by hand against ``webgl-renderer.ts:cameraFrame`` for
 * yaw,pitch in {(0,0), (π,0), (±π/2,0), (0,±π/2)}).
 */
export const FACE_BASES: FaceBasis[] = [
    // +X face: at right view (yaw=π/2,pitch=0), camera screen-right = -Z, screen-up = +Y.
    { region: REGION.FACE_PX, faceIdx: 0, normal: [+1, 0, 0],
      screenRight: [0, 0, -1], screenUp: [0, 1, 0], label: 'RIGHT' },
    // -X face: at left view (yaw=-π/2,pitch=0), screen-right = +Z, screen-up = +Y.
    { region: REGION.FACE_NX, faceIdx: 1, normal: [-1, 0, 0],
      screenRight: [0, 0, 1], screenUp: [0, 1, 0], label: 'LEFT' },
    // +Y face: at top view (yaw=0,pitch=π/2), screen-right = +X, screen-up = -Z.
    { region: REGION.FACE_PY, faceIdx: 2, normal: [0, +1, 0],
      screenRight: [1, 0, 0], screenUp: [0, 0, -1], label: 'TOP' },
    // -Y face: at bottom view (yaw=0,pitch=-π/2), screen-right = +X, screen-up = +Z.
    { region: REGION.FACE_NY, faceIdx: 3, normal: [0, -1, 0],
      screenRight: [1, 0, 0], screenUp: [0, 0, 1], label: 'BOTTOM' },
    // +Z face: at front view (yaw=0,pitch=0), screen-right = +X, screen-up = +Y.
    { region: REGION.FACE_PZ, faceIdx: 4, normal: [0, 0, +1],
      screenRight: [1, 0, 0], screenUp: [0, 1, 0], label: 'FRONT' },
    // -Z face: at back view (yaw=π,pitch=0), screen-right = -X, screen-up = +Y.
    { region: REGION.FACE_NZ, faceIdx: 5, normal: [0, 0, -1],
      screenRight: [-1, 0, 0], screenUp: [0, 1, 0], label: 'BACK' },
];

// =====================================================================
// Edge + corner enumeration tables. Each entry lists the two (or
// three) adjacent face indices so the runtime can compute the
// outward normal and find a face's neighbouring edges / corners.
// =====================================================================

/** ``[regionId, faceA, faceB]`` for each of the 12 edges. */
export const EDGES: Array<[Region, number, number]> = [
    // X-Y plane edges (around the cube's "equator-ish" lines that bound +X/-X with +Y/-Y).
    [REGION.EDGE_PX_PY, 0, 2],
    [REGION.EDGE_PX_NY, 0, 3],
    [REGION.EDGE_NX_PY, 1, 2],
    [REGION.EDGE_NX_NY, 1, 3],
    // X-Z plane.
    [REGION.EDGE_PX_PZ, 0, 4],
    [REGION.EDGE_PX_NZ, 0, 5],
    [REGION.EDGE_NX_PZ, 1, 4],
    [REGION.EDGE_NX_NZ, 1, 5],
    // Y-Z plane.
    [REGION.EDGE_PY_PZ, 2, 4],
    [REGION.EDGE_PY_NZ, 2, 5],
    [REGION.EDGE_NY_PZ, 3, 4],
    [REGION.EDGE_NY_NZ, 3, 5],
];

/** ``[regionId, faceA, faceB, faceC]`` for each of the 8 corners. Sign pattern XYZ. */
export const CORNERS: Array<[Region, number, number, number]> = [
    [REGION.CORNER_PPP, 0, 2, 4],  // +X +Y +Z
    [REGION.CORNER_PPN, 0, 2, 5],  // +X +Y -Z
    [REGION.CORNER_PNP, 0, 3, 4],  // +X -Y +Z
    [REGION.CORNER_PNN, 0, 3, 5],  // +X -Y -Z
    [REGION.CORNER_NPP, 1, 2, 4],  // -X +Y +Z
    [REGION.CORNER_NPN, 1, 2, 5],  // -X +Y -Z
    [REGION.CORNER_NNP, 1, 3, 4],  // -X -Y +Z
    [REGION.CORNER_NNN, 1, 3, 5],  // -X -Y -Z
];

// =====================================================================
// Cube geometry generation.
// =====================================================================

export interface CubeGeometry {
    /** Interleaved vertex buffer: ``[px,py,pz, nx,ny,nz, u,v, region, faceIdx]`` per vertex. */
    vertices: Float32Array;
    /** Index buffer (Uint16). */
    indices:  Uint16Array;
    /** Stride in bytes per vertex. */
    stride:   number;
    /** Bytes offset for the position attribute (always 0). */
    offsetPosition: number;
    /** Bytes offset for the normal attribute. */
    offsetNormal:   number;
    /** Bytes offset for the uv attribute. */
    offsetUv:       number;
    /** Bytes offset for the region attribute. */
    offsetRegion:   number;
    /** Bytes offset for the faceIdx attribute. */
    offsetFaceIdx:  number;
}

/**
 * Build the beveled cube geometry. ``s`` is the half-side (cube spans
 * ``[-s, s]`` on every axis); ``b`` is the bevel inset (smaller =
 * sharper edges; larger = chunkier chamfers).
 *
 * The same mesh is used for both display and picking: every face
 * fragment carries its face region, every edge chamfer fragment its
 * edge region, every corner triangle fragment its corner region. So
 * the rule is "the region you click is the region whose pixel was
 * under the cursor", with no separate enlarged hit areas.
 */
export function buildCubeGeometry(
    s: number = 1.0,
    b: number = 0.14,
): CubeGeometry {
    const FLOATS_PER_VERT = 10;
    const verts: number[] = [];
    const idx:   number[] = [];

    const pushVert = (
        p: Vec3, n: Vec3, u: number, v: number, region: Region, faceIdx: number,
    ): number => {
        const i = verts.length / FLOATS_PER_VERT;
        verts.push(p[0], p[1], p[2], n[0], n[1], n[2], u, v, region, faceIdx);
        return i;
    };

    // Per-face inner extent (the face quad is the cube face with each
    // in-plane axis inset by ``b``).
    const inner = s - b;

    // ----- Face quads -----
    // One quad per face, tagged with the face region. UVs cover
    // [0, 1] for the label texture.
    for (const fb of FACE_BASES) {
        const c: Vec3 = [fb.normal[0] * s, fb.normal[1] * s, fb.normal[2] * s];
        const r = fb.screenRight, u = fb.screenUp;
        const corner = (sx: number, sy: number): Vec3 => [
            c[0] + r[0] * sx * inner + u[0] * sy * inner,
            c[1] + r[1] * sx * inner + u[1] * sy * inner,
            c[2] + r[2] * sx * inner + u[2] * sy * inner,
        ];
        const v00 = pushVert(corner(-1, -1), fb.normal, 0, 0, fb.region, fb.faceIdx);
        const v10 = pushVert(corner(+1, -1), fb.normal, 1, 0, fb.region, fb.faceIdx);
        const v11 = pushVert(corner(+1, +1), fb.normal, 1, 1, fb.region, fb.faceIdx);
        const v01 = pushVert(corner(-1, +1), fb.normal, 0, 1, fb.region, fb.faceIdx);
        // CCW winding when viewed from outside (along +normal).
        idx.push(v00, v10, v11, v00, v11, v01);
    }

    // ----- Edge chamfers (12 × 4 verts, 12 × 2 tris). -----
    //
    // Each edge connects the inset edges of two adjacent face quads.
    // The two endpoint segments lie at ``faceCenter + faceShare*inner
    // ± runDir*inner`` where ``faceShare`` is the other face's normal
    // (i.e. the direction within the face plane toward the shared
    // edge) and ``runDir`` is the axis the edge runs along.
    //
    // We pick ``runDir = fa × fb`` (right-handed). With this choice
    // the perimeter ``aMinus → bMinus → bPlus → aPlus`` is CCW when
    // viewed from outside the cube (i.e. from the +outward direction
    // ``fa + fb``). The proof boils down to the BAC-CAB identity:
    // ``(fb - fa) × (fa × fb) == fa + fb`` for orthonormal ``fa, fb``.
    for (const [region, faceA, faceB] of EDGES) {
        const fa = FACE_BASES[faceA];
        const fb = FACE_BASES[faceB];
        const runDir: Vec3 = vec3Cross(fa.normal, fb.normal);
        const ca: Vec3 = [fa.normal[0] * s, fa.normal[1] * s, fa.normal[2] * s];
        const cb: Vec3 = [fb.normal[0] * s, fb.normal[1] * s, fb.normal[2] * s];
        const aMinus: Vec3 = [
            ca[0] + fb.normal[0] * inner - runDir[0] * inner,
            ca[1] + fb.normal[1] * inner - runDir[1] * inner,
            ca[2] + fb.normal[2] * inner - runDir[2] * inner,
        ];
        const aPlus:  Vec3 = [
            ca[0] + fb.normal[0] * inner + runDir[0] * inner,
            ca[1] + fb.normal[1] * inner + runDir[1] * inner,
            ca[2] + fb.normal[2] * inner + runDir[2] * inner,
        ];
        const bMinus: Vec3 = [
            cb[0] + fa.normal[0] * inner - runDir[0] * inner,
            cb[1] + fa.normal[1] * inner - runDir[1] * inner,
            cb[2] + fa.normal[2] * inner - runDir[2] * inner,
        ];
        const bPlus:  Vec3 = [
            cb[0] + fa.normal[0] * inner + runDir[0] * inner,
            cb[1] + fa.normal[1] * inner + runDir[1] * inner,
            cb[2] + fa.normal[2] * inner + runDir[2] * inner,
        ];
        const norm: Vec3 = vec3Normalize([
            fa.normal[0] + fb.normal[0],
            fa.normal[1] + fb.normal[1],
            fa.normal[2] + fb.normal[2],
        ]);
        const v0 = pushVert(aMinus, norm, 0, 0, region, -1);
        const v1 = pushVert(aPlus,  norm, 0, 0, region, -1);
        const v2 = pushVert(bPlus,  norm, 0, 0, region, -1);
        const v3 = pushVert(bMinus, norm, 0, 0, region, -1);
        // Perimeter aMinus → bMinus → bPlus → aPlus  ==  v0 v3 v2 v1.
        idx.push(v0, v3, v2, v0, v2, v1);
    }

    // ----- Corner chamfers (8 × 3 verts, 8 × 1 tri). -----
    //
    // The triangle vertices are the inner corners of the three
    // adjacent face quads. We test the cross product of the candidate
    // winding against the outward normal and swap if needed so every
    // corner is CCW from outside (matching the cube's CCW front-face
    // culling).
    for (const [region, faceA, faceB, faceC] of CORNERS) {
        const fa = FACE_BASES[faceA];
        const fb = FACE_BASES[faceB];
        const fc = FACE_BASES[faceC];
        const ca: Vec3 = [fa.normal[0]*s + fb.normal[0]*inner + fc.normal[0]*inner,
                          fa.normal[1]*s + fb.normal[1]*inner + fc.normal[1]*inner,
                          fa.normal[2]*s + fb.normal[2]*inner + fc.normal[2]*inner];
        const cb: Vec3 = [fb.normal[0]*s + fa.normal[0]*inner + fc.normal[0]*inner,
                          fb.normal[1]*s + fa.normal[1]*inner + fc.normal[1]*inner,
                          fb.normal[2]*s + fa.normal[2]*inner + fc.normal[2]*inner];
        const cc: Vec3 = [fc.normal[0]*s + fa.normal[0]*inner + fb.normal[0]*inner,
                          fc.normal[1]*s + fa.normal[1]*inner + fb.normal[1]*inner,
                          fc.normal[2]*s + fa.normal[2]*inner + fb.normal[2]*inner];
        const norm: Vec3 = vec3Normalize([
            fa.normal[0] + fb.normal[0] + fc.normal[0],
            fa.normal[1] + fb.normal[1] + fc.normal[1],
            fa.normal[2] + fb.normal[2] + fc.normal[2],
        ]);
        const cross = vec3Cross(vec3Sub(cb, ca), vec3Sub(cc, ca));
        const v0 = pushVert(ca, norm, 0, 0, region, -1);
        const v1 = pushVert(cb, norm, 0, 0, region, -1);
        const v2 = pushVert(cc, norm, 0, 0, region, -1);
        if (vec3Dot(cross, norm) >= 0) {
            idx.push(v0, v1, v2);
        } else {
            idx.push(v0, v2, v1);
        }
    }

    const stride = FLOATS_PER_VERT * 4;
    return {
        vertices:       new Float32Array(verts),
        indices:        new Uint16Array(idx),
        stride,
        offsetPosition: 0,
        offsetNormal:   12,
        offsetUv:       24,
        offsetRegion:   32,
        offsetFaceIdx:  36,
    };
}

// =====================================================================
// Region-border line extraction.
//
// Walks the cube's triangles and finds every triangle edge whose two
// adjacent triangles belong to *different* regions -- those are the
// face↔chamfer and chamfer↔corner seams the user sees as "the cube's
// wireframe". Triangle edges shared by two same-region triangles
// (e.g. the diagonal inside a face quad, or between the two tris of
// an edge chamfer) are skipped so the wireframe doesn't show the
// internal mesh tessellation.
//
// The returned positions are a flat ``[x0,y0,z0, x1,y1,z1, ...]``
// array, with each consecutive pair forming one line segment for
// ``gl.drawArrays(gl.LINES, ...)``.
// =====================================================================

export interface BorderEdges {
    positions: Float32Array;
    /** Number of GL_LINES segments (so ``gl.drawArrays`` count = 2 × this). */
    segmentCount: number;
}

export function buildBorderEdges(geo: CubeGeometry): BorderEdges {
    const stride = geo.stride / 4;
    const posOff = geo.offsetPosition / 4;
    const regOff = geo.offsetRegion / 4;
    const verts  = geo.vertices;
    const indices = geo.indices;

    const fmt = (n: number): string => n.toFixed(5);
    const posKey = (i: number): string => {
        const o = i * stride + posOff;
        return `${fmt(verts[o])},${fmt(verts[o + 1])},${fmt(verts[o + 2])}`;
    };
    const edgeKey = (a: number, b: number): string => {
        const ka = posKey(a);
        const kb = posKey(b);
        return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    };
    const region = (i: number): number => verts[i * stride + regOff];
    const pos = (i: number): [number, number, number] => {
        const o = i * stride + posOff;
        return [verts[o], verts[o + 1], verts[o + 2]];
    };

    interface EdgeRecord { regions: Set<number>; a: number; b: number; }
    const edges = new Map<string, EdgeRecord>();
    for (let t = 0; t < indices.length; t += 3) {
        const i0 = indices[t], i1 = indices[t + 1], i2 = indices[t + 2];
        const r = region(i0); // tri's three vertices share a region
        const triEdges: Array<[number, number]> = [[i0, i1], [i1, i2], [i2, i0]];
        for (const [a, b] of triEdges) {
            const k = edgeKey(a, b);
            let rec = edges.get(k);
            if (!rec) { rec = { regions: new Set<number>(), a, b }; edges.set(k, rec); }
            rec.regions.add(r);
        }
    }

    const out: number[] = [];
    let count = 0;
    for (const rec of edges.values()) {
        if (rec.regions.size <= 1) continue;
        const a = pos(rec.a);
        const b = pos(rec.b);
        out.push(a[0], a[1], a[2], b[0], b[1], b[2]);
        ++count;
    }

    return {
        positions:    new Float32Array(out),
        segmentCount: count,
    };
}

// =====================================================================
// Region info table. Built lazily at module load.
// =====================================================================

const REGION_INFO_TABLE: Record<number, RegionInfo> = (() => {
    const table: Record<number, RegionInfo> = {};
    for (const f of FACE_BASES) {
        table[f.region] = { region: f.region, direction: [...f.normal] as Vec3, kind: 'face' };
    }
    for (const [region, fa, fb] of EDGES) {
        const a = FACE_BASES[fa].normal, c = FACE_BASES[fb].normal;
        const d = vec3Normalize([a[0]+c[0], a[1]+c[1], a[2]+c[2]]);
        table[region] = { region, direction: d, kind: 'edge' };
    }
    for (const [region, fa, fb, fc] of CORNERS) {
        const a = FACE_BASES[fa].normal, c = FACE_BASES[fb].normal, e = FACE_BASES[fc].normal;
        const d = vec3Normalize([a[0]+c[0]+e[0], a[1]+c[1]+e[1], a[2]+c[2]+e[2]]);
        table[region] = { region, direction: d, kind: 'corner' };
    }
    return table;
})();

const CUBE_REGIONS_LIST: RegionInfo[] = (() => {
    const out: RegionInfo[] = [];
    for (const f of FACE_BASES) {
        const info = REGION_INFO_TABLE[f.region];
        if (info) out.push(info);
    }
    for (const [region] of EDGES) {
        const info = REGION_INFO_TABLE[region];
        if (info) out.push(info);
    }
    for (const [region] of CORNERS) {
        const info = REGION_INFO_TABLE[region];
        if (info) out.push(info);
    }
    return out;
})();

// =====================================================================
// 2D indicator geometry (face arrows, roll arrows, home button).
//
// Coordinates are in pixels relative to the cube-canvas centre; the
// runtime converts them to NDC at draw time using the canvas size.
// Each shape carries a region id so the same VAO drives both the
// display pass and the picking pass.
// =====================================================================

export interface IndicatorVertex {
    /** Pixel offset from canvas centre, +x right / +y down. */
    px:    number;
    py:    number;
    /** Region id (REGION.ARROW_*, ROLL_*, HOME). */
    region: Region;
    /**
     * Optional fill colour override. ``-1`` means "use the program's
     * default colour for this region kind"; non-negative values pack a
     * specific RGB tint into a single uniform-baked palette index that
     * the shader resolves to a colour. This is only used for the
     * ``home`` icon's two-tone shading.
     */
    palette: number;
}

/**
 * One drawable indicator shape (arrow, roll, home). Each shape's
 * triangles share a single ``region`` so the picker just reads the
 * region from any covered fragment.
 */
export interface IndicatorShape {
    region:     Region;
    vertices:   IndicatorVertex[];
    /** Index buffer relative to ``vertices``. */
    indices:    number[];
    /**
     * Predicate the runtime calls to decide whether to draw this shape
     * given the current cube view state. Return ``true`` to draw,
     * ``false`` to skip this frame.
     */
    visibleAt:  (state: IndicatorState) => boolean;
}

/** State passed to ``IndicatorShape.visibleAt``. */
export interface IndicatorState {
    /**
     * Index 0..5 of the face that is currently most-frontal, or -1 if
     * the camera isn't aligned with any face within the threshold
     * (i.e. user is on an oblique / edge / corner view).
     */
    frontalFace: number;

    /**
     * ``true`` when the camera's screen-right axis (in cube-local
     * space) lines up with a cube principal axis. Up / down face-step
     * arrows rotate the basis around screen-right by ±90°, so this
     * is the predicate that decides whether stepping up or down lands
     * at another preset (face or edge) view. ``true`` at face and
     * "edge-along-screen-vertical" views; ``false`` at corner views
     * and at edges where the edge runs along screen-up.
     */
    horizontalAxisAligned: boolean;

    /**
     * ``true`` when the camera's screen-up axis (in cube-local space)
     * lines up with a cube principal axis. Mirror of
     * ``horizontalAxisAligned`` for left / right step arrows.
     */
    verticalAxisAligned: boolean;
}

/**
 * Build all 2D indicator shapes given a cube canvas size in CSS px.
 * The shapes are generated in pixel coordinates, so the buffer must
 * be regenerated when the canvas size changes.
 *
 * Every shape ends with an oversized transparent "pick padding"
 * rectangle (palette = -1). The display fragment shader discards
 * those fragments; the picking shader doesn't, so the rectangle
 * makes the click target much larger than the visible glyph. This
 * is the standard Fusion-style behaviour: you don't have to hit the
 * literal arrowhead pixels, just somewhere "near" it.
 */
export function buildIndicators(canvasSize: number): IndicatorShape[] {
    const out: IndicatorShape[] = [];

    // The cube occupies the central ``cubeFrac`` of the canvas; the
    // arrows / roll handles / home button live in the surrounding rim.
    // ``arrowGap`` is the empty space between the cube's projected
    // silhouette and the *near* (base) edge of the arrow triangle --
    // wide enough that the arrow doesn't visually butt up against
    // the cube even at oblique views (where the projected silhouette
    // expands a little).
    const cubeFrac   = 0.60;
    const cubeRadius = canvasSize * cubeFrac * 0.5;
    const arrowGap   = canvasSize * 0.075;
    const arrowLen   = canvasSize * 0.085;
    const arrowHalf  = canvasSize * 0.055;
    const arrowAt    = cubeRadius + arrowGap + arrowLen * 0.5;

    // ----- Face-adjacent arrows (4) ----------------------------------
    //
    // Up / down arrows: rotate camera basis around its screen-right
    // axis by ±90°. They land on another preset only when screen-
    // right is a cube principal axis, i.e. at face views and at the
    // class of edges where the edge runs along screen-up. The
    // ``horizontalAxisAligned`` flag captures exactly that, so the
    // arrows light up at face *and* edge views and stay hidden at
    // corner views (where the rotation would land at an oblique
    // non-preset orientation, which would surprise the user).
    //
    // Left / right arrows are the mirror case: rotation around
    // screen-up, so they need ``verticalAxisAligned``.
    const verticalArrowVisible   = (s: IndicatorState) => s.horizontalAxisAligned;
    const horizontalArrowVisible = (s: IndicatorState) => s.verticalAxisAligned;
    out.push(makeTriangleArrow(REGION.ARROW_UP,    0,         -arrowAt, 0,             arrowLen, arrowHalf, verticalArrowVisible));
    out.push(makeTriangleArrow(REGION.ARROW_DOWN,  0,          arrowAt, Math.PI,       arrowLen, arrowHalf, verticalArrowVisible));
    out.push(makeTriangleArrow(REGION.ARROW_LEFT, -arrowAt,    0,      -Math.PI / 2,   arrowLen, arrowHalf, horizontalArrowVisible));
    out.push(makeTriangleArrow(REGION.ARROW_RIGHT, arrowAt,    0,       Math.PI / 2,   arrowLen, arrowHalf, horizontalArrowVisible));

    // ----- Roll arrows (2) ------------------------------------------
    // Curved 180° arcs above the cube. ROLL_CCW on the left curves
    // counter-clockwise (head pointing left); ROLL_CW on the right is
    // its mirror (head pointing right). Visible at *every* view --
    // rolling the camera in screen-space is equally meaningful from
    // an oblique / edge / corner view as from a face view.
    const rollAlwaysVisible = () => true;
    const rollY     = -canvasSize * 0.40;
    const rollOuter = canvasSize * 0.085;
    const rollInner = canvasSize * 0.055;
    const rollDx    = canvasSize * 0.21;
    out.push(makeRollArrow(REGION.ROLL_CCW, -rollDx, rollY, outerR(rollOuter), innerR(rollInner),
                           /*startAngle=*/ 0,        /*endAngle=*/ Math.PI,    rollAlwaysVisible));
    out.push(makeRollArrow(REGION.ROLL_CW,  +rollDx, rollY, outerR(rollOuter), innerR(rollInner),
                           /*startAngle=*/ Math.PI,  /*endAngle=*/ 0,          rollAlwaysVisible));

    // ----- Home icon (1) --------------------------------------------
    out.push(makeHomeIcon(
        REGION.HOME,
        -canvasSize * 0.5 + canvasSize * 0.10,
        -canvasSize * 0.5 + canvasSize * 0.10,
        canvasSize * 0.07,
    ));

    return out;
}

// Helpers so call sites read straight-line.
function outerR(v: number): number { return v; }
function innerR(v: number): number { return v; }

/**
 * Build a triangular arrowhead-only indicator. The visible triangle
 * is followed by a transparent (palette = -1) pick-padding rectangle
 * sized generously around the triangle's bounding box so a click
 * anywhere "near" the arrow registers.
 */
function makeTriangleArrow(
    region: Region,
    cx: number, cy: number,
    rotation: number,
    length: number, halfWidth: number,
    visibleAt: (s: IndicatorState) => boolean,
): IndicatorShape {
    // Triangle pointing along local -y (i.e. visually "up") before
    // rotation. Apex at (0, -length/2); base from (-halfWidth, length/2)
    // to (+halfWidth, length/2).
    const cos = Math.cos(rotation), sin = Math.sin(rotation);
    const rotate = (x: number, y: number): [number, number] =>
        [cx + x * cos - y * sin, cy + x * sin + y * cos];
    const [ax, ay] = rotate(0,           -length / 2);
    const [bx, by] = rotate(-halfWidth,   length / 2);
    const [cx2, cy2] = rotate(+halfWidth, length / 2);

    const verts: IndicatorVertex[] = [
        { px: ax,  py: ay,  region, palette: 0 },
        { px: bx,  py: by,  region, palette: 0 },
        { px: cx2, py: cy2, region, palette: 0 },
    ];
    const indices = [0, 1, 2];
    addPickPadding(verts, indices, region, halfWidth * 0.9);
    return { region, vertices: verts, indices, visibleAt };
}

/**
 * Build a curved roll arrow as an annular ring strip plus a triangular
 * arrowhead at ``endAngle``. Angles use the math convention (CCW
 * positive, +x = 0). Pixel-space y is flipped at vertex generation
 * (y = cy - r * sin(a)) so the arc renders right-side-up.
 *
 *   - For ``startAngle = 0, endAngle = π`` the arc sweeps CCW through
 *     the top half of the ring; the head sits at the left endpoint.
 *   - For ``startAngle = π, endAngle = 0`` the arc sweeps CW through
 *     the same top half; the head sits at the right endpoint.
 *
 * The function tolerates ``endAngle < startAngle`` -- the parametric
 * sweep just goes negative, and the head ends up on the other side.
 *
 * The visible geometry is followed by a generous transparent pick
 * rectangle (the bounding box of the visible parts plus padding) so
 * the entire region around the arrow is clickable.
 */
function makeRollArrow(
    region: Region,
    cx: number, cy: number,
    outerR: number, innerR: number,
    startAngle: number, endAngle: number,
    visibleAt: (s: IndicatorState) => boolean,
): IndicatorShape {
    const verts: IndicatorVertex[] = [];
    const indices: number[] = [];

    // Sweep direction: +1 for CCW (endAngle > startAngle),
    // -1 for CW. We need it to orient the arrow head along the arc's
    // tangent in the right direction.
    const sweepSign = (endAngle >= startAngle) ? +1 : -1;

    const segments = 16;
    // Reserve the last ``headFrac`` of the sweep for the arrowhead.
    const headFrac = 0.22;
    const arcEnd   = startAngle + (endAngle - startAngle) * (1 - headFrac);

    // ---- Annular strip from startAngle to arcEnd. ----
    for (let i = 0; i <= segments; ++i) {
        const t = i / segments;
        const a = startAngle + (arcEnd - startAngle) * t;
        const ca = Math.cos(a), sa = Math.sin(a);
        // Pixel space y is down; we negate sin so a in math (CCW from
        // +x) renders right-side-up.
        verts.push({ px: cx + outerR * ca, py: cy - outerR * sa, region, palette: 0 });
        verts.push({ px: cx + innerR * ca, py: cy - innerR * sa, region, palette: 0 });
        if (i > 0) {
            const o0 = (i - 1) * 2;
            const i0 = (i - 1) * 2 + 1;
            const o1 = i * 2;
            const i1 = i * 2 + 1;
            // CULL_FACE is disabled for indicators so winding is
            // irrelevant -- we just need to cover the quad.
            indices.push(o0, o1, i1, o0, i1, i0);
        }
    }

    // ---- Arrow head ----
    //
    // The head is a triangle whose two base corners straddle the arc
    // strip (sticking out radially on both sides) and whose tip
    // continues along the *tangent direction* past the arc's end.
    // Anchoring the tip to the tangent (rather than to a fixed
    // ``endAngle`` on the same circle) is what makes the arrow read
    // as continuation of the arc rather than a chord.
    //
    // Tangent at angle ``arcEnd`` in pixel space, in the direction of
    // sweep:
    //
    //   raw tangent (math, CCW)              = (-sin a,  cos a)
    //   pixel y is flipped, so pixel tangent = (-sin a, -cos a)
    //   apply sweepSign to flip for CW       = sweepSign * above
    //
    // The radial-out direction (perpendicular to the tangent, pointing
    // away from the centre) is just (cos a, -sin a) in pixel space.
    const cEnd = Math.cos(arcEnd), sEnd = Math.sin(arcEnd);
    const tx  = sweepSign * -sEnd;  // pixel-space tangent x
    const ty  = sweepSign * -cEnd;  // pixel-space tangent y
    const rx  =  cEnd;              // pixel-space outward-radial x
    const ry  = -sEnd;              // pixel-space outward-radial y

    const midR     = (outerR + innerR) * 0.5;
    const halfBand = (outerR - innerR) * 0.5;
    const headHalfWidth = halfBand * 1.7;   // sticks out past both rims
    const headLength    = halfBand * 2.6;   // length along tangent

    const arcEndCentreX = cx + midR * cEnd;
    const arcEndCentreY = cy - midR * sEnd;
    const baseInnerX = arcEndCentreX - rx * headHalfWidth;
    const baseInnerY = arcEndCentreY - ry * headHalfWidth;
    const baseOuterX = arcEndCentreX + rx * headHalfWidth;
    const baseOuterY = arcEndCentreY + ry * headHalfWidth;
    const tipX       = arcEndCentreX + tx * headLength;
    const tipY       = arcEndCentreY + ty * headLength;

    const headBaseIdx = verts.length;
    verts.push({ px: baseInnerX, py: baseInnerY, region, palette: 0 });
    verts.push({ px: baseOuterX, py: baseOuterY, region, palette: 0 });
    verts.push({ px: tipX,       py: tipY,       region, palette: 0 });
    indices.push(headBaseIdx, headBaseIdx + 1, headBaseIdx + 2);

    addPickPadding(verts, indices, region, (outerR - innerR) * 1.2);
    return { region, vertices: verts, indices, visibleAt };
}

/**
 * Build a home icon (roof triangle + square body). The visible
 * shapes are followed by a transparent pick-padding rectangle so
 * the click target is much wider than the icon outline.
 */
function makeHomeIcon(region: Region, cx: number, cy: number, size: number): IndicatorShape {
    const half  = size;
    const roofH = size * 0.6;
    const verts: IndicatorVertex[] = [
        // Roof triangle (palette 2)
        { px: cx - half * 1.05, py: cy - half * 0.10,           region, palette: 2 },
        { px: cx + half * 1.05, py: cy - half * 0.10,           region, palette: 2 },
        { px: cx,               py: cy - half * 0.10 - roofH,   region, palette: 2 },
        // Body square (palette 1)
        { px: cx - half * 0.85, py: cy - half * 0.10,           region, palette: 1 },
        { px: cx + half * 0.85, py: cy - half * 0.10,           region, palette: 1 },
        { px: cx + half * 0.85, py: cy + half * 0.85,           region, palette: 1 },
        { px: cx - half * 0.85, py: cy + half * 0.85,           region, palette: 1 },
    ];
    const indices = [
        0, 1, 2,            // roof
        3, 4, 5, 3, 5, 6,   // body
    ];
    addPickPadding(verts, indices, region, size * 0.55);
    return { region, vertices: verts, indices, visibleAt: () => true };
}

/**
 * Append a transparent pick-padding rectangle that covers the
 * bounding box of the existing ``verts`` plus ``pad`` pixels on
 * every side. The rectangle uses ``palette = -1`` as a sentinel so
 * the display fragment shader discards it; the pick fragment shader
 * doesn't, so it acts as an oversized hit target for the region.
 */
function addPickPadding(
    verts: IndicatorVertex[],
    indices: number[],
    region: Region,
    pad: number,
): void {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const v of verts) {
        if (v.px < minX) minX = v.px;
        if (v.px > maxX) maxX = v.px;
        if (v.py < minY) minY = v.py;
        if (v.py > maxY) maxY = v.py;
    }
    const x0 = minX - pad, x1 = maxX + pad;
    const y0 = minY - pad, y1 = maxY + pad;
    const base = verts.length;
    verts.push({ px: x0, py: y0, region, palette: -1 });
    verts.push({ px: x1, py: y0, region, palette: -1 });
    verts.push({ px: x1, py: y1, region, palette: -1 });
    verts.push({ px: x0, py: y1, region, palette: -1 });
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}
