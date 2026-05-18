/**
 * SchemlangService -- the singleton frontend service that owns the
 * SchemLang WASM language server. Every SchemLang-touching piece of the
 * extension (the language contribution for diagnostics and the schematic
 * viewer widget for vector art) routes its kernel calls through this
 * service.
 *
 * The service mirrors the GmkService for the geometric kernel:
 *
 *   - ``check(source, filename?)``    syntax check (returns diagnostics)
 *   - ``tokenize(source, filename?)`` lex + layout + diagnostics
 *   - ``buildModel(source, filename?)`` derives a SchematicModel from
 *     the token stream so the viewer can render boxes, lanes and
 *     inheritance arrows without re-parsing on its own
 *
 * The high-level "schematic model" is built entirely in TypeScript by
 * walking the token stream returned from the WASM tokenizer. This keeps
 * the SchemLang core C++ codebase free of UI concerns; if the language
 * grows a real elaborator that emits a typed AST, ``buildModel`` is the
 * single place to upgrade.
 */

import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { ILogger } from '@theia/core/lib/common/logger';

import {
    SchemlangCheckResult,
    SchemlangDiagnostic,
    SchemlangToken,
    SchemlangTokenizeResult,
    SchematicBlock,
    SchematicLane,
    SchematicLaneDir,
    SchematicModel,
} from '../../common/schemlang-protocol';
import { SchemlangRuntime, loadSchemlangRuntime } from './schemlang-wasm-loader';

export interface SchemlangState {
    ready: boolean;
    error?: string;
}

@injectable()
export class SchemlangService {

    @inject(ILogger)
    protected readonly logger!: ILogger;

    protected runtime?: SchemlangRuntime;
    protected initPromise?: Promise<void>;
    protected stateValue: SchemlangState = { ready: false };
    protected onStateChangedEmitter = new Emitter<SchemlangState>();

    @postConstruct()
    protected init(): void {
        // Lazy load: defer WASM fetch until the first .schemlang file is
        // touched, exactly like GmkService.
    }

    get state(): SchemlangState { return this.stateValue; }
    get onStateChanged(): Event<SchemlangState> { return this.onStateChangedEmitter.event; }

    /**
     * Ensure the SchemLang WASM is loaded. Safe to call repeatedly.
     */
    async ready(): Promise<void> {
        if (!this.initPromise) this.initPromise = this.initialise();
        return this.initPromise;
    }

    protected async initialise(): Promise<void> {
        try {
            this.runtime = await loadSchemlangRuntime();
            this.setState({ ready: true });
            this.logger.info('SchemLang LSP WASM ready');
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.setState({ ready: false, error: message });
            this.logger.error('SchemLang LSP WASM failed to initialise: ' + message);
            throw err;
        }
    }

    protected setState(s: SchemlangState): void {
        this.stateValue = s;
        this.onStateChangedEmitter.fire(s);
    }

    // ---------------------------------------------------------------
    // Typed wrappers around the WASM surface.
    // ---------------------------------------------------------------

    async check(source: string, filename = '<input>.schemlang'): Promise<SchemlangCheckResult> {
        await this.ready();
        if (!this.runtime) throw new Error('SchemLang runtime is not initialised');
        const out = this.runtime.check(source, filename);
        // The Embind result is a fresh JS object, but the diagnostics
        // array uses indexed setters; re-materialize as a plain Array.
        return {
            ok:          !!out.ok,
            diagnostics: this.normaliseDiagnostics(out.diagnostics),
        };
    }

    async tokenize(source: string, filename = '<input>.schemlang'): Promise<SchemlangTokenizeResult> {
        await this.ready();
        if (!this.runtime) throw new Error('SchemLang runtime is not initialised');
        const out = this.runtime.tokenize(source, filename);
        return {
            ok:          !!out.ok,
            tokens:      this.normaliseTokens(out.tokens),
            diagnostics: this.normaliseDiagnostics(out.diagnostics),
        };
    }

    /**
     * Convenience: tokenize once and return both the diagnostic stream
     * and a SchematicModel derived from the tokens. The viewer widget
     * calls this directly on every editor change.
     */
    async buildModel(
        source: string,
        filename = '<input>.schemlang',
    ): Promise<{ model: SchematicModel; diagnostics: SchemlangDiagnostic[] }> {
        const tok = await this.tokenize(source, filename);
        return {
            model:       extractModel(tok.tokens),
            diagnostics: tok.diagnostics,
        };
    }

    // ---------------------------------------------------------------
    // Embind <-> plain-JS normalisation.
    // ---------------------------------------------------------------
    protected normaliseDiagnostics(raw: unknown): SchemlangDiagnostic[] {
        const out: SchemlangDiagnostic[] = [];
        if (!raw) return out;
        const arr = raw as ArrayLike<SchemlangDiagnostic>;
        for (let i = 0; i < arr.length; ++i) {
            const d = arr[i];
            if (!d) continue;
            out.push({
                severity:  (d.severity ?? 1) as 1 | 2 | 3,
                line:      Number(d.line ?? 1),
                column:    Number(d.column ?? 1),
                endLine:   Number(d.endLine ?? d.line ?? 1),
                endColumn: Number(d.endColumn ?? (d.column ?? 1) + 1),
                message:   String(d.message ?? ''),
                file:      String(d.file ?? ''),
            });
        }
        return out;
    }

    protected normaliseTokens(raw: unknown): SchemlangToken[] {
        const out: SchemlangToken[] = [];
        if (!raw) return out;
        const arr = raw as ArrayLike<SchemlangToken>;
        for (let i = 0; i < arr.length; ++i) {
            const t = arr[i];
            if (!t) continue;
            out.push({
                kind:   String(t.kind ?? ''),
                text:   String(t.text ?? ''),
                line:   Number(t.line ?? 1),
                column: Number(t.column ?? 1),
            });
        }
        return out;
    }
}

// =====================================================================
// Schematic-model extraction (TypeScript only -- no kernel involvement).
// =====================================================================
//
// The strategy is intentionally tolerant: we never reject a token
// stream, we just glean as much structure as we can. If the file has
// errors mid-block we still surface every block we could parse before
// the broken one. This is what makes the viewer feel "live" while the
// user is mid-edit.

const HOST_KEYWORDS = new Set(['host', 'main', 'master', 'controller', 'source']);
const PERI_KEYWORDS = new Set(['peripheral', 'peri', 'slave', 'target', 'sink', 'device']);

function extractModel(tokens: SchemlangToken[]): SchematicModel {
    const blocks: SchematicBlock[] = [];
    let i = 0;
    while (i < tokens.length) {
        const t = tokens[i];
        if (t.kind === 'KwDefine') {
            const consumed = parseDefineBlock(tokens, i);
            if (consumed) {
                blocks.push(consumed.block);
                i = consumed.nextIndex;
                continue;
            }
        }
        ++i;
    }
    return { blocks };
}

interface ParsedDefine {
    block:     SchematicBlock;
    nextIndex: number;
}

/**
 * Parse one ``define <Name> [: <Base>] <NEWLINE> <INDENT> ... <DEDENT>``
 * block. Returns ``undefined`` if the token at ``start`` doesn't open a
 * recognisable block.
 */
function parseDefineBlock(tokens: SchemlangToken[], start: number): ParsedDefine | undefined {
    const defineTok = tokens[start];
    if (!defineTok || defineTok.kind !== 'KwDefine') return undefined;

    // Expect: '<' Identifier '>'  (with optional ':' '<' Base '>')
    const name = readAngleName(tokens, start + 1);
    if (!name) return undefined;

    let cursor = name.nextIndex;
    let base: string | undefined;
    if (tokens[cursor]?.kind === 'Colon') {
        const baseRead = readAngleName(tokens, cursor + 1);
        if (baseRead) {
            base = baseRead.name;
            cursor = baseRead.nextIndex;
        }
    }

    // Skip to the indented body. We do this defensively: if the user is
    // mid-edit and the indent block hasn't materialised yet, we still
    // record the bare circuit so the viewer shows an empty box.
    let indentDepth = 0;
    while (cursor < tokens.length && tokens[cursor].kind === 'Newline') ++cursor;
    if (tokens[cursor]?.kind === 'Indent') {
        indentDepth = 1;
        ++cursor;
    }

    const block: SchematicBlock = {
        name:  name.name,
        line:  defineTok.line,
        base,
        lanes: [],
        roles: [],
    };

    /** Lookup of laneName -> the SchematicLane already in block.lanes. */
    const laneIndex = new Map<string, SchematicLane>();
    /** Direction of the role currently being parsed, if any. */
    let currentRoleDir: SchematicLaneDir | undefined;

    while (cursor < tokens.length && indentDepth > 0) {
        const tok = tokens[cursor];
        if (tok.kind === 'Indent') { ++indentDepth; ++cursor; continue; }
        if (tok.kind === 'Dedent') { --indentDepth; ++cursor; continue; }

        // ``lane <id> [':' <id>]``
        if (tok.kind === 'KwLane') {
            const laneNameTok = tokens[cursor + 1];
            if (laneNameTok?.kind === 'Identifier') {
                let laneType: string | undefined;
                let next = cursor + 2;
                if (tokens[next]?.kind === 'Colon' && tokens[next + 1]?.kind === 'Identifier') {
                    laneType = tokens[next + 1].text;
                    next += 2;
                }
                const lane = upsertLane(block, laneIndex, {
                    name:      laneNameTok.text,
                    laneType,
                    dir:       'unknown',
                    line:      laneNameTok.line,
                });
                // Lane declarations carry no direction on their own;
                // direction is set by drives/receives in roles.
                void lane;
                cursor = next;
                continue;
            }
        }

        // ``role <id>`` -- record the role and remember its inferred
        // direction so subsequent drives/receives clauses can stamp the
        // matching lanes.
        if (tok.kind === 'KwRole') {
            const idTok = tokens[cursor + 1];
            if (idTok?.kind === 'Identifier') {
                if (!block.roles.includes(idTok.text)) block.roles.push(idTok.text);
                currentRoleDir = inferRoleDir(idTok.text);
                cursor += 2;
                continue;
            }
        }

        // ``drives { A, B, C }`` -- mark each enclosed identifier as
        // an output (host) or input (peripheral) depending on the
        // current role.
        if (tok.kind === 'KwDrives' || tok.kind === 'KwReceives') {
            const isDrives = tok.kind === 'KwDrives';
            const dirIfDrives: SchematicLaneDir =
                currentRoleDir === 'in' ? 'in' : currentRoleDir === 'inout' ? 'inout' : 'out';
            const dirIfReceives: SchematicLaneDir =
                currentRoleDir === 'in' ? 'out' : currentRoleDir === 'inout' ? 'inout' : 'in';
            const direction = isDrives ? dirIfDrives : dirIfReceives;
            cursor = consumeLaneSet(tokens, cursor + 1, (laneName, laneLine) => {
                const lane = upsertLane(block, laneIndex, {
                    name: laneName,
                    dir:  'unknown',
                    line: laneLine,
                });
                lane.dir = combineDir(lane.dir, direction);
            });
            continue;
        }

        // Any newline ends the current role's "active" status until we
        // see another role keyword. This avoids leaking a host's
        // direction into peripheral-side clauses on the next line.
        if (tok.kind === 'Newline' && indentDepth === 1) {
            // Top-level newlines inside the block: nothing to do. We
            // keep ``currentRoleDir`` because drives/receives can sit
            // on lines following the role header.
        }

        ++cursor;
    }

    return { block, nextIndex: cursor };
}

/** Read ``< Identifier >`` starting at ``start``; returns name + cursor. */
function readAngleName(tokens: SchemlangToken[], start: number):
    { name: string; nextIndex: number } | undefined {
    if (tokens[start]?.kind !== 'LAngle') return undefined;
    const idTok = tokens[start + 1];
    if (idTok?.kind !== 'Identifier') return undefined;
    if (tokens[start + 2]?.kind !== 'RAngle') return undefined;
    return { name: idTok.text, nextIndex: start + 3 };
}

/** Run ``cb`` for every ``Identifier`` token inside a brace-delimited list,
 *  returning the cursor *after* the closing brace. */
function consumeLaneSet(
    tokens: SchemlangToken[],
    start: number,
    cb: (name: string, line: number) => void,
): number {
    let cursor = start;
    if (tokens[cursor]?.kind !== 'LBrace') {
        // No brace -- single identifier form: drives X
        if (tokens[cursor]?.kind === 'Identifier') {
            cb(tokens[cursor].text, tokens[cursor].line);
            return cursor + 1;
        }
        return cursor;
    }
    ++cursor;
    while (cursor < tokens.length && tokens[cursor].kind !== 'RBrace') {
        if (tokens[cursor].kind === 'Identifier') {
            cb(tokens[cursor].text, tokens[cursor].line);
        }
        ++cursor;
    }
    if (tokens[cursor]?.kind === 'RBrace') ++cursor;
    return cursor;
}

function inferRoleDir(roleName: string): SchematicLaneDir {
    const lc = roleName.toLowerCase();
    if (HOST_KEYWORDS.has(lc)) return 'out';
    if (PERI_KEYWORDS.has(lc)) return 'in';
    return 'unknown';
}

function combineDir(prev: SchematicLaneDir, incoming: SchematicLaneDir): SchematicLaneDir {
    if (prev === 'unknown') return incoming;
    if (incoming === 'unknown') return prev;
    if (prev === incoming) return prev;
    return 'inout';
}

function upsertLane(
    block: SchematicBlock,
    index: Map<string, SchematicLane>,
    seed: SchematicLane,
): SchematicLane {
    const existing = index.get(seed.name);
    if (existing) {
        if (seed.laneType && !existing.laneType) existing.laneType = seed.laneType;
        return existing;
    }
    block.lanes.push(seed);
    index.set(seed.name, seed);
    return seed;
}
