/**
 * Minimal WebGL2 renderer for tessellated B-rep bodies. Each body is
 * uploaded once as VBOs and rendered with Phong-style shading driven by
 * a single directional light plus a fixed hemispheric ambient term.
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

// ===================================================================
// Tiny vector / matrix helpers (column-major 4x4, row-major Vec3).
// ===================================================================

type Mat4 = Float32Array;
type Vec3T = [number, number, number];

function mat4Identity(): Mat4 {
    const m = new Float32Array(16);
    m[0] = m[5] = m[10] = m[15] = 1;
    return m;
}

function mat4Perspective(fovYRad: number, aspect: number, near: number, far: number): Mat4 {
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

function mat4LookAt(eye: Vec3T, target: Vec3T, up: Vec3T): Mat4 {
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

function vec3Len(v: Vec3T): number { return Math.hypot(v[0], v[1], v[2]); }

// ===================================================================
// Shader sources.
// ===================================================================
const VERT_SRC = `#version 300 es
precision highp float;
in vec3 a_position;
in vec3 a_normal;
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
uniform vec3 u_light_dir;       // pointing toward the light
uniform vec3 u_base_color;
uniform vec3 u_sky_color;
uniform vec3 u_ground_color;
out vec4 fragColor;
void main() {
    vec3 N = normalize(v_normal);
    vec3 L = normalize(u_light_dir);
    vec3 V = normalize(u_camera_pos - v_world);
    vec3 H = normalize(L + V);
    float ndl = max(dot(N, L), 0.0);
    float ndh = max(dot(N, H), 0.0);
    float specular = pow(ndh, 32.0) * step(0.0, ndl);
    // Hemispheric ambient: lerp sky -> ground by surface up-ness.
    float upNess = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
    vec3 ambient = mix(u_ground_color, u_sky_color, upNess);
    vec3 diffuse = u_base_color * (0.25 * ambient + ndl);
    vec3 color   = diffuse + vec3(0.7) * specular;
    fragColor = vec4(color, 1.0);
}
`;

// ===================================================================
// Renderer + camera.
// ===================================================================

interface UploadedMesh {
    name:        string;
    vao:         WebGLVertexArrayObject;
    posBuffer:   WebGLBuffer;
    normBuffer:  WebGLBuffer;
    idxBuffer:   WebGLBuffer;
    indexCount:  number;
    centroid:    Vec3T;
    radius:      number;
}

export interface OrbitCameraState {
    /** Yaw in radians (rotation around world Y axis). */
    yaw:    number;
    /** Pitch in radians (rotation around camera right axis, clamped). */
    pitch:  number;
    /** Distance from target. */
    distance: number;
    /** What the camera is looking at, in world units. */
    target: Vec3T;
}

export class WebGLViewer {

    readonly gl: WebGL2RenderingContext;
    protected program: WebGLProgram;
    protected attrPosLoc: number;
    protected attrNormLoc: number;
    protected uniViewLoc: WebGLUniformLocation;
    protected uniProjLoc: WebGLUniformLocation;
    protected uniModelLoc: WebGLUniformLocation;
    protected uniCameraPosLoc: WebGLUniformLocation;
    protected uniLightDirLoc: WebGLUniformLocation;
    protected uniBaseColorLoc: WebGLUniformLocation;
    protected uniSkyColorLoc: WebGLUniformLocation;
    protected uniGroundColorLoc: WebGLUniformLocation;

    protected meshes: UploadedMesh[] = [];
    protected dirty = true;
    protected rafHandle = 0;
    protected disposed = false;

    camera: OrbitCameraState = {
        yaw: -Math.PI / 4,
        pitch: -Math.PI / 6,
        distance: 1.0,
        target: [0, 0, 0],
    };

    background: [number, number, number, number] = [0.13, 0.14, 0.18, 1.0];
    bodyColor:  Vec3T = [0.78, 0.83, 0.9];
    skyColor:   Vec3T = [0.85, 0.95, 1.0];
    groundColor: Vec3T = [0.30, 0.27, 0.22];
    lightDir:   Vec3T = [0.6, 0.9, 0.4];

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
        this.attrPosLoc  = gl.getAttribLocation(this.program, 'a_position');
        this.attrNormLoc = gl.getAttribLocation(this.program, 'a_normal');
        const uniform = (name: string): WebGLUniformLocation => {
            const u = gl.getUniformLocation(this.program, name);
            if (!u) throw new Error(`uniform ${name} missing from shader`);
            return u;
        };
        this.uniViewLoc        = uniform('u_view');
        this.uniProjLoc        = uniform('u_proj');
        this.uniModelLoc       = uniform('u_model');
        this.uniCameraPosLoc   = uniform('u_camera_pos');
        this.uniLightDirLoc    = uniform('u_light_dir');
        this.uniBaseColorLoc   = uniform('u_base_color');
        this.uniSkyColorLoc    = uniform('u_sky_color');
        this.uniGroundColorLoc = uniform('u_ground_color');

        this.startLoop();
    }

    dispose(): void {
        this.disposed = true;
        cancelAnimationFrame(this.rafHandle);
        const gl = this.gl;
        for (const m of this.meshes) {
            gl.deleteBuffer(m.posBuffer);
            gl.deleteBuffer(m.normBuffer);
            gl.deleteBuffer(m.idxBuffer);
            gl.deleteVertexArray(m.vao);
        }
        this.meshes = [];
        gl.deleteProgram(this.program);
    }

    /** Replace the scene contents with a new set of body meshes. */
    setMeshes(meshes: Array<{ name: string; mesh: MeshResult }>): void {
        const gl = this.gl;
        for (const m of this.meshes) {
            gl.deleteBuffer(m.posBuffer);
            gl.deleteBuffer(m.normBuffer);
            gl.deleteBuffer(m.idxBuffer);
            gl.deleteVertexArray(m.vao);
        }
        this.meshes = [];
        for (const { name, mesh } of meshes) {
            if (mesh.positions.length === 0 || mesh.triangles.length === 0) continue;
            this.meshes.push(this.uploadMesh(name, mesh));
        }
        this.frameAll();
        this.markDirty();
    }

    /** Reset the orbit camera so the scene fits the viewport. */
    frameAll(): void {
        if (this.meshes.length === 0) {
            this.camera.target = [0, 0, 0];
            this.camera.distance = 1.0;
            return;
        }
        let cx = 0, cy = 0, cz = 0, totalRadius = 0;
        for (const m of this.meshes) {
            cx += m.centroid[0];
            cy += m.centroid[1];
            cz += m.centroid[2];
            totalRadius = Math.max(totalRadius, vec3Len(m.centroid) + m.radius);
        }
        const n = this.meshes.length;
        this.camera.target = [cx / n, cy / n, cz / n];
        const r = Math.max(totalRadius, 1e-3);
        this.camera.distance = r * 2.8;
    }

    /**
     * Orbit the camera. Inputs are pixel deltas; we scale them so a
     * full canvas drag rotates roughly +/- pi.
     */
    rotate(dxPx: number, dyPx: number): void {
        const w = Math.max(1, this.canvas.clientWidth);
        const h = Math.max(1, this.canvas.clientHeight);
        this.camera.yaw   -= (dxPx / w) * Math.PI * 2;
        this.camera.pitch -= (dyPx / h) * Math.PI;
        const lim = Math.PI / 2 - 0.05;
        if (this.camera.pitch >  lim) this.camera.pitch =  lim;
        if (this.camera.pitch < -lim) this.camera.pitch = -lim;
        this.markDirty();
    }

    /** Pan along the camera plane. */
    pan(dxPx: number, dyPx: number): void {
        const h = Math.max(1, this.canvas.clientHeight);
        const scale = this.camera.distance / h;
        // Build the camera right/up vectors directly from yaw/pitch.
        const cy = Math.cos(this.camera.yaw), sy = Math.sin(this.camera.yaw);
        const cp = Math.cos(this.camera.pitch), sp = Math.sin(this.camera.pitch);
        const forward: Vec3T = [-cp * sy, -sp, -cp * cy];
        const right:   Vec3T = [cy, 0, -sy];
        const up: Vec3T = [
            right[1] * forward[2] - right[2] * forward[1],
            right[2] * forward[0] - right[0] * forward[2],
            right[0] * forward[1] - right[1] * forward[0],
        ];
        this.camera.target[0] -= (right[0] * dxPx + up[0] * dyPx) * scale;
        this.camera.target[1] -= (right[1] * dxPx + up[1] * dyPx) * scale;
        this.camera.target[2] -= (right[2] * dxPx + up[2] * dyPx) * scale;
        this.markDirty();
    }

    /** Wheel delta zoom (positive = zoom in). */
    zoom(delta: number): void {
        const factor = Math.exp(-delta * 0.0015);
        this.camera.distance = Math.max(1e-3, this.camera.distance * factor);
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
            if (this.dirty) {
                this.draw();
                this.dirty = false;
            }
            this.rafHandle = requestAnimationFrame(tick);
        };
        this.rafHandle = requestAnimationFrame(tick);
    }

    protected draw(): void {
        const gl = this.gl;
        const w = this.canvas.width, h = this.canvas.height;
        gl.viewport(0, 0, w, h);
        const [r, g, b, a] = this.background;
        gl.clearColor(r, g, b, a);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        if (this.meshes.length === 0) return;

        gl.useProgram(this.program);

        const aspect = w / Math.max(1, h);
        const proj = mat4Perspective(Math.PI / 4, aspect, this.camera.distance * 0.01, this.camera.distance * 100);
        const cy = Math.cos(this.camera.yaw), sy = Math.sin(this.camera.yaw);
        const cp = Math.cos(this.camera.pitch), sp = Math.sin(this.camera.pitch);
        const dir: Vec3T = [cp * sy, sp, cp * cy];
        const eye: Vec3T = [
            this.camera.target[0] + dir[0] * this.camera.distance,
            this.camera.target[1] + dir[1] * this.camera.distance,
            this.camera.target[2] + dir[2] * this.camera.distance,
        ];
        const view = mat4LookAt(eye, this.camera.target, [0, 1, 0]);
        const model = mat4Identity();

        gl.uniformMatrix4fv(this.uniProjLoc,  false, proj);
        gl.uniformMatrix4fv(this.uniViewLoc,  false, view);
        gl.uniformMatrix4fv(this.uniModelLoc, false, model);
        gl.uniform3f(this.uniCameraPosLoc,  eye[0], eye[1], eye[2]);
        // light_dir is the direction TOWARD the light, normalised.
        const ld = this.lightDir;
        const lr = 1 / Math.max(1e-6, Math.hypot(ld[0], ld[1], ld[2]));
        gl.uniform3f(this.uniLightDirLoc,   ld[0] * lr, ld[1] * lr, ld[2] * lr);
        gl.uniform3f(this.uniBaseColorLoc,  this.bodyColor[0],   this.bodyColor[1],   this.bodyColor[2]);
        gl.uniform3f(this.uniSkyColorLoc,   this.skyColor[0],    this.skyColor[1],    this.skyColor[2]);
        gl.uniform3f(this.uniGroundColorLoc,this.groundColor[0], this.groundColor[1], this.groundColor[2]);

        for (const m of this.meshes) {
            gl.bindVertexArray(m.vao);
            gl.drawElements(gl.TRIANGLES, m.indexCount, gl.UNSIGNED_INT, 0);
        }
        gl.bindVertexArray(null);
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

        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const posBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(this.attrPosLoc);
        gl.vertexAttribPointer(this.attrPosLoc, 3, gl.FLOAT, false, 0, 0);
        const normBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
        gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(this.attrNormLoc);
        gl.vertexAttribPointer(this.attrNormLoc, 3, gl.FLOAT, false, 0, 0);
        const idxBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
        gl.bindVertexArray(null);

        // Centroid + radius for the framing helper.
        let cx = 0, cy = 0, cz = 0;
        const n = positions.length / 3;
        for (let i = 0; i < positions.length; i += 3) {
            cx += positions[i];
            cy += positions[i + 1];
            cz += positions[i + 2];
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
            idxBuffer:  idxBuf,
            indexCount: indices.length,
            centroid:   [cx, cy, cz],
            radius:     Math.sqrt(r2),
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

