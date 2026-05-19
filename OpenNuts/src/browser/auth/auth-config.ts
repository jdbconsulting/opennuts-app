/**
 * Runtime configuration loader for the OpenNuts cloud integration.
 *
 * The whole point of the browser-only Theia target is that the same
 * static bundle can be deployed to any number of environments. Rather
 * than bake Auth0 + Lambda URLs into the bundle, we fetch a small JSON
 * config file at app startup. The file is served alongside the bundle
 * (browser-app/lib/frontend/auth-config.json after the build) and can
 * be swapped per-environment by replacing one file on S3.
 *
 * The Auth0 client_id, domain, and audience are *public values* by
 * Auth0's own design -- they're embedded in every redirect URL the
 * library generates -- so there is no harm in shipping them in
 * static config. The Lambda Function URL is similarly public.
 *
 * If the config file cannot be fetched (for example during local
 * development before the build has copied the file), we fall back to
 * a hardcoded development default so the IDE still boots offline.
 */

export interface OpenNutsCloudConfig {
    /** Auth0 tenant domain, e.g. ``dev-xxxxx.us.auth0.com``. */
    readonly auth0Domain: string;
    /** Auth0 Single Page Application client id. */
    readonly auth0ClientId: string;
    /** Auth0 audience -- must match the API "Identifier" in Auth0. */
    readonly auth0Audience: string;
    /** Lambda Function URL of the main opennuts-server API (no trailing slash). */
    readonly apiBaseUrl: string;
    /**
     * Lambda Function URL of the *AI proxy* (opennuts-server's
     * ``AiProxyFunction``, with ``InvokeMode: RESPONSE_STREAM``). The
     * Theia Coder language-model implementation POSTs chat-completions
     * requests here, authenticated with the same Auth0 access token as
     * the rest of the API. Empty string disables the cloud LLM (the
     * "No Language Model Providers" message will surface in chat).
     */
    readonly aiProxyBaseUrl: string;
}

/**
 * Default values pulled from the project's current SAM deploy. These
 * make the IDE work out of the box when running ``theia start`` against
 * the existing prod stack. Production deploys should override these by
 * replacing ``lib/frontend/auth-config.json`` after the build.
 */
const FALLBACK: OpenNutsCloudConfig = {
    auth0Domain: 'dev-ff4fpyree0snqror.us.auth0.com',
    auth0ClientId: 'KpTNzClrRmdCRtiK95GJvZjkOW8fuHqs',
    auth0Audience: 'https://api.opennuts.com',
    apiBaseUrl: 'https://pxfm5quemi66sqw6mzpfpa4yra0eksgr.lambda-url.us-west-2.on.aws',
    aiProxyBaseUrl: '',
};

let cached: OpenNutsCloudConfig | undefined;

/**
 * Fetch ``auth-config.json`` from the same origin that served the
 * bundle, with a hardcoded fallback for local development. Subsequent
 * calls are memoized.
 */
export async function loadCloudConfig(): Promise<OpenNutsCloudConfig> {
    if (cached) {
        return cached;
    }
    let resolved: OpenNutsCloudConfig = FALLBACK;
    try {
        const response = await fetch('./auth-config.json', { cache: 'no-store' });
        if (response.ok) {
            const fromServer = await response.json();
            resolved = { ...FALLBACK, ...fromServer };
        } else {
            console.warn('[OpenNuts] auth-config.json not found, using fallback');
        }
    } catch (err) {
        console.warn('[OpenNuts] failed to fetch auth-config.json, using fallback', err);
    }
    cached = resolved;
    return resolved;
}

/** Normalize the API base URL by stripping trailing slashes. */
export function apiUrl(config: OpenNutsCloudConfig, ...segments: string[]): string {
    const base = config.apiBaseUrl.replace(/\/+$/, '');
    const tail = segments
        .filter(s => s.length > 0)
        .map(s => s.replace(/^\/+/, '').replace(/\/+$/, ''))
        .join('/');
    return tail ? `${base}/${tail}` : base;
}
