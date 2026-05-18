/**
 * Loader for the SchemLang language-server WASM module.
 *
 * SchemLang is built with Embind and the linker flag
 * ``-sMODULARIZE=1 -sEXPORT_NAME=createSchemlangModule``: loading the
 * emscripten glue script defines ``self.createSchemlangModule`` (or
 * ``window.createSchemlangModule``) as a factory. The factory returns a
 * Module on which Embind has already attached two functions:
 *
 *   - ``check(source: string, filename?: string) -> { ok, diagnostics }``
 *   - ``tokenize(source: string, filename?: string) ->
 *         { ok, tokens, diagnostics }``
 *
 * As with the gmk loader we avoid bundling the glue file directly
 * because it relies on ``Function``-based code generation and
 * ``locateFile`` indirection that webpack mangles. Instead we inject the
 * script with a regular ``<script>`` tag at runtime (Theia serves the
 * wasm/ directory next to the frontend bundle), then await the factory.
 */

import {
    SchemlangCheckResult,
    SchemlangTokenizeResult,
} from '../../common/schemlang-protocol';

export interface SchemlangRuntime {
    check:    (source: string, filename?: string) => SchemlangCheckResult;
    tokenize: (source: string, filename?: string) => SchemlangTokenizeResult;
}

type SchemlangModule = {
    check:    (source: string, filename: string) => SchemlangCheckResult;
    tokenize: (source: string, filename: string) => SchemlangTokenizeResult;
};

type SchemlangModuleFactory = (
    opts?: { locateFile?: (name: string) => string }
) => Promise<SchemlangModule>;

declare global {
    interface Window {
        createSchemlangModule?: SchemlangModuleFactory;
    }
}

/**
 * The base URL where the WASM artifacts are served. The CopyPlugin in
 * browser-app/webpack.config.js copies the OpenNuts ``wasm/`` directory
 * to ``lib/frontend/wasm/``, which Theia's backend serves at
 * ``/wasm/...``. This is shared with the gmk loader.
 */
const DEFAULT_WASM_URL = 'wasm/';

let cached: Promise<SchemlangRuntime> | undefined;

export function getSchemlangWasmBaseUrl(): string {
    return DEFAULT_WASM_URL;
}

export async function loadSchemlangRuntime(): Promise<SchemlangRuntime> {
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

async function loadInternal(): Promise<SchemlangRuntime> {
    const baseUrl = getSchemlangWasmBaseUrl();
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        throw new Error('SchemLang loader requires a browser environment');
    }

    if (!window.createSchemlangModule) {
        await injectScript(baseUrl + 'schemlang_wasm.js');
    }
    if (!window.createSchemlangModule) {
        throw new Error(
            'schemlang_wasm.js failed to register window.createSchemlangModule. ' +
            'Confirm the SchemLang WASM is staged in OpenNuts/wasm/ and the ' +
            'browser-app webpack config copies it.');
    }

    const Module = await window.createSchemlangModule({
        locateFile: (name) => baseUrl + name,
    });

    return {
        check: (source, filename = '<input>.schemlang') =>
            Module.check(source, filename),
        tokenize: (source, filename = '<input>.schemlang') =>
            Module.tokenize(source, filename),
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
