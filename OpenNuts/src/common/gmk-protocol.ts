/**
 * Type definitions shared between the GmkService client and the WASM
 * geometry server. They mirror the JSON shapes returned by the kernel's
 * server/geom_server.cpp dispatch table; if you change one side you have
 * to change the other.
 */

export type Unit = 'mm' | 'cm' | 'm' | 'um' | 'in' | 'ft';

export type Vec3 = [number, number, number];

export interface GmkDiagnostic {
    severity: 'hint' | 'info' | 'warning' | 'error';
    line:     number;   // 1-based
    column:   number;   // 1-based
    offset:   number;   // byte offset
    length:   number;
    message:  string;
    code?:    string;
}

export interface ParseResult {
    diagnostics: GmkDiagnostic[];
}

export interface EvalBody {
    name: string;
    id:   number;
}

export interface EvalResult {
    bodies:      EvalBody[];
    diagnostics: GmkDiagnostic[];
}

export interface BBoxResult {
    min: Vec3;
    max: Vec3;
}

export interface MeshResult {
    /** Flat (x0,y0,z0,x1,y1,z1,...) buffer in metres (or the unit you asked for). */
    positions:    number[];
    /** Flat (nx0,ny0,nz0,...) buffer of unit-length normals. */
    normals:      number[];
    /** Flat indices into the positions/normals buffers. */
    triangles:    number[];
    vertex_count: number;
}

export interface SessionInfo {
    bodies:     number;
    mesh_faces: number;
}

export interface VersionResult {
    version: string;
}

export interface ValidationIssue {
    severity: 'info' | 'warning' | 'error';
    message:  string;
    slot:     number;
}

export interface ValidationResult {
    ok:       boolean;
    errors:   number;
    warnings: number;
    issues:   ValidationIssue[];
}

export type GmkMethod =
    | 'gmk.version'
    | 'gmk.session.info'
    | 'gmk.session.clear'
    | 'gmk.body.delete'
    | 'gmk.body.bbox'
    | 'gmk.body.validate'
    | 'gmk.primitive.box'
    | 'gmk.primitive.sphere'
    | 'gmk.primitive.cylinder'
    | 'gmk.primitive.cone'
    | 'gmk.primitive.torus'
    | 'gmk.tessellate'
    | 'gmk.lang.parse'
    | 'gmk.lang.eval';

export interface JsonRpcRequest {
    jsonrpc: '2.0';
    id?:     number | string | null;
    method:  GmkMethod;
    params?: Record<string, unknown>;
}

export interface JsonRpcResponse<T = unknown> {
    jsonrpc: '2.0';
    id:      number | string | null;
    result?: T;
    error?:  { code: number; message: string };
}
