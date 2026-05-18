/**
 * Type definitions shared between the SchemlangService client and the
 * SchemLang WASM language server. They mirror the JS objects produced by
 * ``src/wasm_entry.cpp`` (Embind bindings) in the schemlang repository.
 *
 * Severity follows the LSP convention:
 *   1 = Error, 2 = Warning, 3 = Information.
 */

export type SchemlangSeverity = 1 | 2 | 3;

export interface SchemlangDiagnostic {
    severity:  SchemlangSeverity;
    /** 1-based source line. */
    line:      number;
    /** 1-based column on that line. */
    column:    number;
    /** 1-based end line. */
    endLine:   number;
    /** 1-based end column (exclusive). */
    endColumn: number;
    message:   string;
    file:      string;
}

/**
 * One token emitted by the SchemLang lexer + layout pass. ``kind`` is the
 * stringified ``schemlang::TokenKind`` enum (see schemlang/src/tokens.hpp).
 */
export interface SchemlangToken {
    kind:   string;
    text:   string;
    /** 1-based source line. */
    line:   number;
    /** 1-based column. */
    column: number;
}

export interface SchemlangCheckResult {
    ok:          boolean;
    diagnostics: SchemlangDiagnostic[];
}

export interface SchemlangTokenizeResult {
    ok:          boolean;
    tokens:      SchemlangToken[];
    diagnostics: SchemlangDiagnostic[];
}

// -------------------------------------------------------------------
// Higher-level "schematic model" extracted by the frontend from the
// token stream. This is what the vector-art viewer consumes; it is NOT
// produced by the WASM module directly.
// -------------------------------------------------------------------

/** Direction of a lane / port relative to the role that declares it. */
export type SchematicLaneDir = 'in' | 'out' | 'inout' | 'unknown';

/** One logical pin / lane stub on a schematic block. */
export interface SchematicLane {
    /** Lane identifier (e.g. ``TX``). */
    name:      string;
    /** Optional protocol type (e.g. ``digital``, ``analog``). */
    laneType?: string;
    /** Direction inferred from the surrounding ``role`` block. */
    dir:       SchematicLaneDir;
    /** 1-based source line where the lane was declared. */
    line:      number;
}

/**
 * One ``define <Name>`` block lifted out of the token stream. Inheritance
 * is captured via ``base`` (e.g. ``define <UART_FC> : <UART>`` -> ``base
 * = "UART"``). Roles and lanes are aggregated across the whole block.
 */
export interface SchematicBlock {
    /** Circuit name without the angle brackets. */
    name:    string;
    /** 1-based source line of the ``define`` keyword. */
    line:    number;
    /** Inherited circuit (without angle brackets), if any. */
    base?:   string;
    /** Lanes declared anywhere inside the block. Direction is the union
     *  of the directions implied by every role that mentions it. */
    lanes:   SchematicLane[];
    /** Distinct role names declared in the block (host, peripheral, ...). */
    roles:   string[];
}

/** The whole document, as understood by the schematic viewer. */
export interface SchematicModel {
    blocks: SchematicBlock[];
}
