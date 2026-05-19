/**
 * Tiny linear-algebra grab-bag shared by the WebGL viewer and the
 * AxisPilot overlay.
 *
 * We intentionally roll our own (inlined and unrolled) instead of
 * pulling in gl-matrix because the surface area used here is small
 * (a handful of vec3/quat/mat4 operations) and the renderer modules
 * already live in this file family without any external math
 * dependencies.
 */

export type Vec3 = [number, number, number];
/** Unit quaternion stored as ``[x, y, z, w]``. */
export type Quat = [number, number, number, number];
export type Mat4 = Float32Array;

// ---------------------------------------------------------------
// Vec3.
// ---------------------------------------------------------------

export function vec3Add(a: Vec3, b: Vec3): Vec3 { return [a[0]+b[0], a[1]+b[1], a[2]+b[2]]; }
export function vec3Sub(a: Vec3, b: Vec3): Vec3 { return [a[0]-b[0], a[1]-b[1], a[2]-b[2]]; }
export function vec3Scale(v: Vec3, s: number): Vec3 { return [v[0]*s, v[1]*s, v[2]*s]; }
export function vec3Dot(a: Vec3, b: Vec3): number { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]; }
export function vec3Cross(a: Vec3, b: Vec3): Vec3 {
    return [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];
}
export function vec3Len(v: Vec3): number { return Math.hypot(v[0], v[1], v[2]); }
export function vec3Normalize(v: Vec3): Vec3 {
    const rl = 1 / Math.max(1e-30, Math.hypot(v[0], v[1], v[2]));
    return [v[0]*rl, v[1]*rl, v[2]*rl];
}

// ---------------------------------------------------------------
// Mat4.
// ---------------------------------------------------------------

export function mat4Identity(): Mat4 {
    const m = new Float32Array(16);
    m[0] = m[5] = m[10] = m[15] = 1;
    return m;
}

export function mat4Perspective(fovYRad: number, aspect: number, near: number, far: number): Mat4 {
    const f = 1 / Math.tan(fovYRad / 2);
    const nf = 1 / (near - far);
    const m = new Float32Array(16);
    m[0] = f / aspect;
    m[5] = f;
    m[10] = (far + near) * nf;
    m[11] = -1;
    m[14] = 2 * far * near * nf;
    return m;
}

export function mat4Ortho(left: number, right: number, bottom: number, top: number, near: number, far: number): Mat4 {
    const m = new Float32Array(16);
    const lr = 1 / (left - right);
    const bt = 1 / (bottom - top);
    const nf = 1 / (near - far);
    m[0]  = -2 * lr;
    m[5]  = -2 * bt;
    m[10] = 2 * nf;
    m[12] = (left + right) * lr;
    m[13] = (top + bottom) * bt;
    m[14] = (far + near) * nf;
    m[15] = 1;
    return m;
}

export function mat4LookAt(eye: Vec3, target: Vec3, up: Vec3): Mat4 {
    const [ex, ey, ez] = eye;
    let fx = target[0] - ex, fy = target[1] - ey, fz = target[2] - ez;
    let rl = 1 / Math.hypot(fx, fy, fz);
    fx *= rl; fy *= rl; fz *= rl;
    let sx = fy * up[2] - fz * up[1];
    let sy = fz * up[0] - fx * up[2];
    let sz = fx * up[1] - fy * up[0];
    rl = 1 / Math.hypot(sx, sy, sz);
    sx *= rl; sy *= rl; sz *= rl;
    const ux = sy * fz - sz * fy;
    const uy = sz * fx - sx * fz;
    const uz = sx * fy - sy * fx;
    const m = new Float32Array(16);
    m[0] = sx; m[1] = ux; m[2] = -fx; m[3] = 0;
    m[4] = sy; m[5] = uy; m[6] = -fy; m[7] = 0;
    m[8] = sz; m[9] = uz; m[10] = -fz; m[11] = 0;
    m[12] = -(sx * ex + sy * ey + sz * ez);
    m[13] = -(ux * ex + uy * ey + uz * ez);
    m[14] = fx * ex + fy * ey + fz * ez;
    m[15] = 1;
    return m;
}

/** Wrap ``a`` (radians) into ``(-π, π]``. */
export function wrapAngle(a: number): number {
    const TAU = Math.PI * 2;
    const r = ((a + Math.PI) % TAU + TAU) % TAU - Math.PI;
    return r === -Math.PI ? Math.PI : r;
}

/** Shortest signed delta from ``from`` to ``to`` taking wrap-around into account. */
export function shortestAngleDelta(from: number, to: number): number {
    return wrapAngle(to - from);
}

/**
 * Rotate ``v`` around unit ``axis`` by ``radians`` using Rodrigues'
 * formula. ``axis`` must be unit length; the function does not
 * re-normalise it.
 */
export function vec3Rotate(v: Vec3, axis: Vec3, radians: number): Vec3 {
    const c = Math.cos(radians), s = Math.sin(radians);
    const k = axis[0]*v[0] + axis[1]*v[1] + axis[2]*v[2];
    // axis × v
    const cx = axis[1]*v[2] - axis[2]*v[1];
    const cy = axis[2]*v[0] - axis[0]*v[2];
    const cz = axis[0]*v[1] - axis[1]*v[0];
    const oneMinusC = 1 - c;
    return [
        v[0]*c + cx*s + axis[0]*k*oneMinusC,
        v[1]*c + cy*s + axis[1]*k*oneMinusC,
        v[2]*c + cz*s + axis[2]*k*oneMinusC,
    ];
}

/**
 * Decompose an orthonormal camera basis ``(forward, right, up)``
 * back into the ``(yaw, pitch, roll)`` triple that the renderer's
 * ``cameraFrame`` function would produce. The returned tuple is in
 * the **canonical** range with ``pitch ∈ [-π/2, π/2]``, but two
 * physically-equivalent triples always exist for any basis:
 *
 *     (y, p, r)   ≡   (y + π, π - p, r + π)
 *
 * The animator picks the shortest path between angles independently
 * on each axis, so feeding it the wrong representative can force a
 * full 180° wrap-around on yaw or roll. Use ``pickClosestOrbit``
 * below to choose the equivalent that minimises angular distance to
 * the current camera state.
 *
 * The basis must be orthonormal; the function does not sanity-check.
 */
export function basisToYawPitchRoll(
    forward: Vec3, right: Vec3, up: Vec3,
): { yaw: number; pitch: number; roll: number } {
    // dir = direction from target to eye (= -forward in cameraFrame).
    const dir: Vec3 = [-forward[0], -forward[1], -forward[2]];
    const dirY = Math.max(-1, Math.min(1, dir[1]));
    const pitch = Math.asin(dirY);

    let yaw: number;
    if (Math.abs(dirY) > 0.999999) {
        // Pole: dir.x = dir.z = 0 within rounding; yaw is degenerate
        // along this dir alone. ``cameraFrame`` falls back to
        // ``rightNoRoll = [cos(yaw), 0, -sin(yaw)]`` at the pole, so
        // we recover yaw directly from the supplied right vector
        // (assuming roll = 0 at the pole, which the loop below will
        // honour by computing roll = 0 in this branch).
        yaw = Math.atan2(-right[2], right[0]);
    } else {
        yaw = Math.atan2(dir[0], dir[2]);
    }

    // Reconstruct the no-roll basis at this (yaw, pitch) using the
    // exact same convention as ``cameraFrame`` so we can read off
    // the residual roll relative to it.
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const cy = Math.cos(yaw),   sy = Math.sin(yaw);
    const fwdNoRoll: Vec3 = [-cp*sy, -sp, -cp*cy];
    const worldUpRef: Vec3 = cp >= 0 ? [0, 1, 0] : [0, -1, 0];
    let rightNoRoll = vec3Cross(fwdNoRoll, worldUpRef);
    if (vec3Len(rightNoRoll) < 1e-9) rightNoRoll = [cy, 0, -sy];
    rightNoRoll = vec3Normalize(rightNoRoll);
    const upNoRoll = vec3Normalize(vec3Cross(rightNoRoll, fwdNoRoll));

    // ``cameraFrame``: up = -rightNoRoll * sin(roll) + upNoRoll * cos(roll).
    //   ⇒ sin(roll) = -dot(up, rightNoRoll); cos(roll) = dot(up, upNoRoll).
    const sinR = -(up[0]*rightNoRoll[0] + up[1]*rightNoRoll[1] + up[2]*rightNoRoll[2]);
    const cosR =  up[0]*upNoRoll[0]    + up[1]*upNoRoll[1]    + up[2]*upNoRoll[2];
    const roll = Math.atan2(sinR, cosR);

    return { yaw, pitch, roll };
}

/**
 * Forward operation of ``basisToYawPitchRoll``: build the camera
 * basis from an orbit triple, using the same world-up flip + pole
 * fallback the WebGL viewer's ``cameraFrame`` applies. Sharing this
 * definition keeps every consumer (animation interpolation,
 * AxisPilot picking, the renderer itself) in lock-step.
 *
 *   - ``forward`` is the eye → target direction.
 *   - ``right`` and ``up`` are the screen basis after roll.
 *
 * The triple of (forward, right, up) is right-handed with
 * ``cross(right, up) = -forward``.
 */
export function viewBasis(yaw: number, pitch: number, roll: number): {
    forward: Vec3; right: Vec3; up: Vec3;
} {
    const cy = Math.cos(yaw),   sy = Math.sin(yaw);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const dir: Vec3 = [cp * sy, sp, cp * cy];
    const forward: Vec3 = vec3Normalize([-dir[0], -dir[1], -dir[2]]);
    const worldUpRef: Vec3 = cp >= 0 ? [0, 1, 0] : [0, -1, 0];
    let right = vec3Cross(forward, worldUpRef);
    if (vec3Len(right) < 1e-9) {
        // pitch = ±π/2: fall back to a yaw-derived right that
        // matches the limit approached from either side of the pole.
        right = [cy, 0, -sy];
    }
    right = vec3Normalize(right);
    let up = vec3Normalize(vec3Cross(right, forward));
    if (roll !== 0) {
        const cr = Math.cos(roll), sr = Math.sin(roll);
        const newRight: Vec3 = [
            right[0]*cr + up[0]*sr,
            right[1]*cr + up[1]*sr,
            right[2]*cr + up[2]*sr,
        ];
        const newUp: Vec3 = [
            -right[0]*sr + up[0]*cr,
            -right[1]*sr + up[1]*cr,
            -right[2]*sr + up[2]*cr,
        ];
        right = newRight;
        up    = newUp;
    }
    return { forward, right, up };
}

/**
 * Convenience wrapper: turn an orbit triple directly into the
 * unit quaternion that maps the canonical world basis to the
 * resulting camera basis. Equivalent to ``viewBasis`` followed by
 * ``quatFromBasis(right, up, -forward)`` -- exposed as a single
 * call so consumers don't have to repeat the ``-forward`` flip
 * (``quatFromBasis`` expects an "out-of-screen" axis as its third
 * argument, not the camera's eye → target forward).
 */
export function viewQuat(yaw: number, pitch: number, roll: number): Quat {
    const { forward, right, up } = viewBasis(yaw, pitch, roll);
    return quatFromBasis(right, up, [-forward[0], -forward[1], -forward[2]]);
}

/**
 * Inverse of ``viewQuat`` (modulo the ± hemisphere ambiguity).
 * Reconstructs (forward, right, up) by rotating the canonical
 * world basis with ``q``.
 */
export function basisFromQuat(q: Quat): { forward: Vec3; right: Vec3; up: Vec3 } {
    const right   = quatRotate(q, [1, 0, 0]);
    const up      = quatRotate(q, [0, 1, 0]);
    const negFwd  = quatRotate(q, [0, 0, 1]);
    return { forward: [-negFwd[0], -negFwd[1], -negFwd[2]], right, up };
}

/**
 * Given an orbit triple ``primary`` (e.g. just produced by
 * ``basisToYawPitchRoll``) and the camera's current orbit triple
 * ``current``, return whichever of the two physically-equivalent
 * representations:
 *
 *     A: (yaw, pitch, roll)
 *     B: (yaw + π, π - pitch, roll + π)
 *
 * is closer to ``current`` along each axis (using shortest-angle
 * distance modulo 2π). This keeps animations from spinning the
 * long way around on yaw or roll when the canonical representative
 * happens to land on the far side of ±π from the current state.
 */
export function pickClosestOrbit(
    current: { yaw: number; pitch: number; roll: number },
    primary: { yaw: number; pitch: number; roll: number },
): { yaw: number; pitch: number; roll: number } {
    const altA = primary;
    const altB = {
        yaw:   primary.yaw   + Math.PI,
        pitch: Math.PI - primary.pitch,
        roll:  primary.roll  + Math.PI,
    };
    const score = (cand: { yaw: number; pitch: number; roll: number }): number =>
        Math.abs(shortestAngleDelta(current.yaw,   cand.yaw))
      + Math.abs(shortestAngleDelta(current.pitch, cand.pitch))
      + Math.abs(shortestAngleDelta(current.roll,  cand.roll));
    return score(altA) <= score(altB) ? altA : altB;
}

// ---------------------------------------------------------------
// Quat.
// ---------------------------------------------------------------

export function quatIdentity(): Quat { return [0, 0, 0, 1]; }

export function quatNormalize(q: Quat): Quat {
    const rl = 1 / Math.max(1e-30, Math.hypot(q[0], q[1], q[2], q[3]));
    return [q[0]*rl, q[1]*rl, q[2]*rl, q[3]*rl];
}

export function quatMul(a: Quat, b: Quat): Quat {
    return [
        a[3]*b[0] + a[0]*b[3] + a[1]*b[2] - a[2]*b[1],
        a[3]*b[1] - a[0]*b[2] + a[1]*b[3] + a[2]*b[0],
        a[3]*b[2] + a[0]*b[1] - a[1]*b[0] + a[2]*b[3],
        a[3]*b[3] - a[0]*b[0] - a[1]*b[1] - a[2]*b[2],
    ];
}

/** Rotate vector ``v`` by quaternion ``q``. */
export function quatRotate(q: Quat, v: Vec3): Vec3 {
    // Standard: v' = v + 2 * cross(q.xyz, cross(q.xyz, v) + q.w * v)
    const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
    // t = 2 * cross(q.xyz, v)
    const tx = 2 * (qy * v[2] - qz * v[1]);
    const ty = 2 * (qz * v[0] - qx * v[2]);
    const tz = 2 * (qx * v[1] - qy * v[0]);
    // v' = v + qw * t + cross(q.xyz, t)
    return [
        v[0] + qw * tx + (qy * tz - qz * ty),
        v[1] + qw * ty + (qz * tx - qx * tz),
        v[2] + qw * tz + (qx * ty - qy * tx),
    ];
}

/** Conjugate (== inverse for unit quaternions). */
export function quatConjugate(q: Quat): Quat { return [-q[0], -q[1], -q[2], q[3]]; }

/**
 * Build a unit quaternion that takes the unit vector ``from`` to the
 * unit vector ``to`` along the shortest arc. Both inputs must already
 * be normalised.
 */
export function quatFromTo(from: Vec3, to: Vec3): Quat {
    const d = vec3Dot(from, to);
    if (d > 0.999999) return quatIdentity();
    if (d < -0.999999) {
        // 180° rotation: pick any axis perpendicular to ``from``.
        let axis: Vec3 = vec3Cross([1, 0, 0], from);
        if (vec3Len(axis) < 1e-6) axis = vec3Cross([0, 1, 0], from);
        axis = vec3Normalize(axis);
        return [axis[0], axis[1], axis[2], 0];
    }
    const c = vec3Cross(from, to);
    return quatNormalize([c[0], c[1], c[2], 1 + d]);
}

/** Quaternion from axis-angle. ``axis`` need not be normalised. */
export function quatFromAxisAngle(axis: Vec3, radians: number): Quat {
    const n = vec3Normalize(axis);
    const s = Math.sin(radians / 2);
    return [n[0]*s, n[1]*s, n[2]*s, Math.cos(radians / 2)];
}

/**
 * Build a quaternion from a 3x3 rotation matrix expressed as three
 * column vectors (right, up, fwd). Right-handed with right × up == fwd.
 */
export function quatFromBasis(right: Vec3, up: Vec3, fwd: Vec3): Quat {
    // Shepperd's method: pick the largest of (1+m00+m11+m22, 1+m00-m11-m22, ...).
    const m00 = right[0], m01 = up[0], m02 = fwd[0];
    const m10 = right[1], m11 = up[1], m12 = fwd[1];
    const m20 = right[2], m21 = up[2], m22 = fwd[2];
    const t = m00 + m11 + m22;
    let q: Quat;
    if (t > 0) {
        const s = 0.5 / Math.sqrt(t + 1);
        q = [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s];
    } else if (m00 > m11 && m00 > m22) {
        const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
        q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
    } else if (m11 > m22) {
        const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
        q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
    } else {
        const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
        q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
    }
    return quatNormalize(q);
}

/**
 * Spherical linear interpolation. Picks the shortest arc (negates
 * ``b`` if necessary so the dot product is non-negative), then either
 * lerps + normalises (for nearly-parallel quats) or slerps proper.
 */
export function quatSlerp(a: Quat, b: Quat, t: number): Quat {
    let bx = b[0], by = b[1], bz = b[2], bw = b[3];
    let cosOmega = a[0]*bx + a[1]*by + a[2]*bz + a[3]*bw;
    if (cosOmega < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw; cosOmega = -cosOmega; }
    let s0: number, s1: number;
    if (cosOmega > 0.9995) {
        s0 = 1 - t;
        s1 = t;
    } else {
        const omega = Math.acos(Math.max(-1, Math.min(1, cosOmega)));
        const sinOm = Math.sin(omega);
        s0 = Math.sin((1 - t) * omega) / sinOm;
        s1 = Math.sin(t * omega) / sinOm;
    }
    return quatNormalize([
        s0*a[0] + s1*bx,
        s0*a[1] + s1*by,
        s0*a[2] + s1*bz,
        s0*a[3] + s1*bw,
    ]);
}

/** Cubic-Hermite ease-in-out (smoothstep). */
export function smoothstep(t: number): number {
    const x = Math.max(0, Math.min(1, t));
    return x * x * (3 - 2 * x);
}

/** Quintic Hermite ease (smoother than smoothstep, used for camera moves). */
export function smootherstep(t: number): number {
    const x = Math.max(0, Math.min(1, t));
    return x * x * x * (x * (x * 6 - 15) + 10);
}
