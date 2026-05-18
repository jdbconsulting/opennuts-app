/**
 * GmkService -- the singleton frontend service that owns one kernel
 * session. Every other piece of the OpenNuts extension (the language
 * contribution for diagnostics, the viewer widget for tessellation)
 * routes its kernel calls through this service.
 *
 * The service is intentionally thin: it does not cache or coalesce
 * requests at this layer. Higher-level coalescing (debouncing editor
 * changes, etc.) happens in the consumers.
 */

import { injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { ILogger } from '@theia/core/lib/common/logger';
import { inject } from '@theia/core/shared/inversify';

import {
    BBoxResult,
    EvalResult,
    GmkDiagnostic,
    GmkMethod,
    JsonRpcRequest,
    JsonRpcResponse,
    MeshResult,
    ParseResult,
    SessionInfo,
    Unit,
    ValidationResult,
    VersionResult,
} from '../../common/gmk-protocol';
import { GmkRuntime, loadGmkRuntime } from './wasm-loader';

export interface GmkState {
    ready:     boolean;
    error?:    string;
    version?:  string;
}

@injectable()
export class GmkService {

    @inject(ILogger)
    protected readonly logger!: ILogger;

    protected runtime?: GmkRuntime;
    protected session = 0;
    protected requestId = 1;

    protected initPromise?: Promise<void>;
    protected stateValue: GmkState = { ready: false };
    protected onStateChangedEmitter = new Emitter<GmkState>();

    @postConstruct()
    protected init(): void {
        // Don't load eagerly; the first caller triggers it. This keeps
        // Theia's startup path quick when no .opennuts file is active.
    }

    get state(): GmkState { return this.stateValue; }
    get onStateChanged(): Event<GmkState> { return this.onStateChangedEmitter.event; }

    /**
     * Ensure the kernel WASM is loaded and a session is open. Safe to call
     * repeatedly; subsequent calls return the existing promise.
     */
    async ready(): Promise<void> {
        if (!this.initPromise) this.initPromise = this.initialise();
        return this.initPromise;
    }

    protected async initialise(): Promise<void> {
        try {
            this.runtime = await loadGmkRuntime();
            this.session = this.runtime.newSession();
            const version = this.runtime.version();
            this.setState({ ready: true, version });
            this.logger.info(`OpenNuts GMK ready (kernel ${version})`);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.setState({ ready: false, error: message });
            this.logger.error('OpenNuts GMK failed to initialise: ' + message);
            throw err;
        }
    }

    protected setState(s: GmkState): void {
        this.stateValue = s;
        this.onStateChangedEmitter.fire(s);
    }

    // ---------------------------------------------------------------
    // Typed wrappers around the JSON-RPC surface.
    // ---------------------------------------------------------------

    async version(): Promise<VersionResult> {
        return this.call('gmk.version', {});
    }
    async sessionInfo(): Promise<SessionInfo> {
        return this.call('gmk.session.info', {});
    }
    async clear(): Promise<{ ok: boolean }> {
        return this.call('gmk.session.clear', {});
    }
    async deleteBody(id: number): Promise<{ ok: boolean }> {
        return this.call('gmk.body.delete', { id });
    }
    async bbox(id: number, unit: Unit = 'mm'): Promise<BBoxResult> {
        return this.call('gmk.body.bbox', { id, unit });
    }
    async validate(id: number): Promise<ValidationResult> {
        return this.call('gmk.body.validate', { id });
    }
    async tessellate(
        id: number,
        opts: { unit?: Unit; chordTolM?: number } = {},
    ): Promise<MeshResult> {
        const params: Record<string, unknown> = { id, unit: opts.unit ?? 'mm' };
        if (opts.chordTolM !== undefined) params.chord_tol_m = opts.chordTolM;
        return this.call('gmk.tessellate', params);
    }
    async parse(source: string): Promise<ParseResult> {
        return this.call('gmk.lang.parse', { source });
    }
    async eval(source: string, clear = true): Promise<EvalResult> {
        return this.call('gmk.lang.eval', { source, clear });
    }

    /**
     * High-level convenience: parse + tessellate every body declared by
     * the source. The viewer widget calls this directly.
     */
    async evalAndTessellate(
        source: string,
        opts: { unit?: Unit; chordTolM?: number } = {},
    ): Promise<{
        bodies:      Array<{ name: string; id: number; mesh: MeshResult }>;
        diagnostics: GmkDiagnostic[];
    }> {
        const evalResult = await this.eval(source, true);
        const bodies: Array<{ name: string; id: number; mesh: MeshResult }> = [];
        for (const b of evalResult.bodies) {
            try {
                const mesh = await this.tessellate(b.id, opts);
                bodies.push({ name: b.name, id: b.id, mesh });
            } catch (e) {
                this.logger.warn(`tessellation of ${b.name} (id=${b.id}) failed`, e as Error);
            }
        }
        return { bodies, diagnostics: evalResult.diagnostics };
    }

    // ---------------------------------------------------------------
    // Raw JSON-RPC bridge.
    // ---------------------------------------------------------------
    protected async call<T>(method: GmkMethod, params: Record<string, unknown>): Promise<T> {
        await this.ready();
        if (!this.runtime || !this.session) {
            throw new Error('GMK runtime is not initialised');
        }
        const req: JsonRpcRequest = {
            jsonrpc: '2.0',
            id:      this.requestId++,
            method,
            params,
        };
        const replyText = this.runtime.dispatch(this.session, JSON.stringify(req));
        let reply: JsonRpcResponse<T>;
        try {
            reply = JSON.parse(replyText) as JsonRpcResponse<T>;
        } catch {
            throw new Error('gmk dispatch returned malformed JSON: ' + replyText);
        }
        if (reply.error) {
            const err = new Error(reply.error.message) as Error & { code?: number };
            err.code = reply.error.code;
            throw err;
        }
        if (reply.result === undefined) {
            throw new Error('gmk dispatch returned neither result nor error');
        }
        return reply.result;
    }
}
