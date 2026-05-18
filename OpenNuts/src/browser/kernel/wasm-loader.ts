/**
 * Loader for the gmk WASM module.
 *
 * The kernel is built with ``-sMODULARIZE=1 -sEXPORT_NAME=createGmkModule``,
 * which means loading the emscripten glue script defines
 * ``self.createGmkModule`` (or ``window.createGmkModule``) as a factory.
 * We avoid bundling the glue file directly because it relies on
 * ``Function``-based code generation and ``locateFile`` indirection that
 * webpack mangles.
 *
 * Instead we inject the script with a regular ``<script>`` tag at runtime
 * (Theia serves the wasm/ directory next to the frontend bundle), then
 * await the factory.
 */

export interface GmkRuntime {
    /** Get the kernel version (a const C string). */
    version(): string;
    /** Create a new session. Returns an opaque pointer. */
    newSession(): number;
    /** Free a previously-allocated session. */
    freeSession(handle: number): void;
    /** Dispatch a JSON-RPC payload. Returns the (compact) response JSON. */
    dispatch(handle: number, jsonRequest: string): string;
}

type EmscriptenModule = {
    ccall(
        ident: string,
        returnType: 'string' | 'number' | null,
        argTypes: Array<'string' | 'number'>,
        args: unknown[],
    ): unknown;
};

type GmkModuleFactory = (opts?: { locateFile?: (name: string) => string }) => Promise<EmscriptenModule>;

declare global {
    interface Window {
        createGmkModule?: GmkModuleFactory;
    }
}

/**
 * The base URL where the WASM artifacts are served. The CopyPlugin in
 * browser-app/webpack.config.js copies the OpenNuts ``wasm/`` directory to
 * ``lib/frontend/wasm/``, which Theia's backend serves at ``/wasm/...``.
 */
const DEFAULT_WASM_URL = 'wasm/';

let cached: Promise<GmkRuntime> | undefined;

export function getWasmBaseUrl(): string {
    return DEFAULT_WASM_URL;
}

export async function loadGmkRuntime(): Promise<GmkRuntime> {
    if (cached) return cached;
    cached = loadInternal();
    try {
        return await cached;
    } catch (err) {
        // Reset on failure so callers can retry after fixing the issue.
        cached = undefined;
        throw err;
    }
}

async function loadInternal(): Promise<GmkRuntime> {
    const baseUrl = getWasmBaseUrl();
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        throw new Error('GMK loader requires a browser environment');
    }

    if (!window.createGmkModule) {
        await injectScript(baseUrl + 'gmk_wasm.js');
    }
    if (!window.createGmkModule) {
        throw new Error(
            'gmk_wasm.js failed to register window.createGmkModule. ' +
            'Confirm the kernel WASM is staged in OpenNuts/wasm/ and the ' +
            'browser-app webpack config copies it.');
    }

    const Module = await window.createGmkModule({
        locateFile: (name) => baseUrl + name,
    });

    return {
        version: () => Module.ccall('gmk_version', 'string', [], []) as string,
        newSession: () => Module.ccall('gmk_session_new', 'number', [], []) as number,
        freeSession: (handle) => {
            Module.ccall('gmk_session_free', null, ['number'], [handle]);
        },
        dispatch: (handle, request) => Module.ccall(
            'gmk_session_dispatch',
            'string',
            ['number', 'string'],
            [handle, request],
        ) as string,
    };
}

function injectScript(src: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const tag = document.createElement('script');
        tag.src = src;
        tag.async = true;
        tag.crossOrigin = 'anonymous';
        tag.onload = () => resolve();
        tag.onerror = () => reject(new Error(`failed to load ${src}`));
        document.head.appendChild(tag);
    });
}
