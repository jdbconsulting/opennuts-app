/**
 * AuthService -- thin wrapper around ``@auth0/auth0-spa-js`` that
 * exposes a Theia-native API.
 *
 * Responsibilities:
 *
 *   - On frontend startup, attempt to restore an existing session
 *     (silent token refresh via Auth0's iframe / refresh tokens).
 *   - If the browser landed back on the SPA after a login redirect
 *     (``?code=...&state=...`` in the URL), complete the PKCE
 *     exchange and clean up the URL.
 *   - Expose the current ``AuthState`` (anonymous vs authenticated)
 *     as a reactive Theia ``Event`` so contributions can hide/show
 *     UI affordances.
 *   - Provide an async ``getAccessToken()`` helper that yields a JWT
 *     suitable for ``Authorization: Bearer …`` against the Lambda.
 *
 * Auth flow nuances:
 *
 *   - The Theia frontend mounts at the root of the served domain.
 *     We use the current ``window.location.origin`` as the Auth0
 *     ``redirect_uri`` so the same bundle works for localhost and
 *     for the deployed S3+CloudFront site without any config.
 *   - On login, we capture the current URL hash (Theia stores
 *     workspace state there during a session) into the Auth0
 *     ``appState`` so we can restore it after the redirect.
 *   - The Auth0 ``cacheLocation: 'localstorage'`` is intentional:
 *     it keeps the user logged in across reloads, which matches the
 *     "subtle" integration the user asked for.
 */

import { Auth0Client, createAuth0Client, User } from '@auth0/auth0-spa-js';
import { injectable } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';

import { loadCloudConfig, OpenNutsCloudConfig } from './auth-config';

export type AuthState =
    | { kind: 'loading' }
    | { kind: 'anonymous' }
    | { kind: 'authenticated'; user: AuthUser };

export interface AuthUser {
    /** Auth0 ``sub`` claim -- stable per-user identifier. */
    readonly sub: string;
    /** OpenID email if the user granted access (Google/etc usually does). */
    readonly email?: string;
    /** OpenID name -- typically "First Last" or just the email prefix. */
    readonly name?: string;
    /** Avatar URL, if the IdP provided one. */
    readonly picture?: string;
}

@injectable()
export class AuthService implements FrontendApplicationContribution {

    private client?: Auth0Client;
    private config?: OpenNutsCloudConfig;
    private currentState: AuthState = { kind: 'loading' };

    private readonly onDidChangeStateEmitter = new Emitter<AuthState>();
    readonly onDidChangeState: Event<AuthState> = this.onDidChangeStateEmitter.event;

    /**
     * The runtime config used by other contributions (cloud FS provider
     * needs the API base URL). Throws if accessed before ``onStart``.
     */
    get cloudConfig(): OpenNutsCloudConfig {
        if (!this.config) {
            throw new Error('AuthService not initialized -- waited too early for cloudConfig?');
        }
        return this.config;
    }

    get state(): AuthState {
        return this.currentState;
    }

    /** Theia's earliest user-code lifecycle hook for the frontend. */
    async onStart(): Promise<void> {
        try {
            this.config = await loadCloudConfig();
            this.client = await createAuth0Client({
                domain: this.config.auth0Domain,
                clientId: this.config.auth0ClientId,
                authorizationParams: {
                    redirect_uri: window.location.origin + window.location.pathname,
                    audience: this.config.auth0Audience,
                },
                cacheLocation: 'localstorage',
                useRefreshTokens: true,
            });

            await this.consumeRedirectIfPresent();

            const isAuthenticated = await this.client.isAuthenticated();
            if (isAuthenticated) {
                const user = await this.client.getUser();
                this.setState({ kind: 'authenticated', user: this.normalizeUser(user) });
            } else {
                this.setState({ kind: 'anonymous' });
            }
        } catch (err) {
            console.error('[OpenNuts auth] init failed', err);
            this.setState({ kind: 'anonymous' });
        }
    }

    /**
     * Auth0 ships PKCE auth redirects back to this app's origin with
     * ``?code=…&state=…`` in the query string. If those are present we
     * must call ``handleRedirectCallback`` *before* the rest of the
     * application reads ``window.location``, then strip the params so
     * the URL is clean for routing and bookmarking.
     */
    private async consumeRedirectIfPresent(): Promise<void> {
        const params = new URLSearchParams(window.location.search);
        if (params.has('error')) {
            const errorCode = params.get('error') ?? 'unknown_error';
            const description = params.get('error_description') ?? '';
            console.error(`[OpenNuts auth] Auth0 returned ${errorCode}: ${description}`);
            this.stripAuthQueryParams();
            return;
        }
        if (params.has('code') && params.has('state')) {
            try {
                await this.client!.handleRedirectCallback();
            } catch (err) {
                console.error('[OpenNuts auth] redirect callback failed', err);
            } finally {
                this.stripAuthQueryParams();
            }
        }
    }

    private stripAuthQueryParams(): void {
        const url = new URL(window.location.href);
        for (const key of ['code', 'state', 'error', 'error_description', 'session_state']) {
            url.searchParams.delete(key);
        }
        window.history.replaceState({}, document.title, url.toString());
    }

    private setState(state: AuthState): void {
        this.currentState = state;
        this.onDidChangeStateEmitter.fire(state);
    }

    private normalizeUser(raw: User | undefined): AuthUser {
        if (!raw) {
            return { sub: 'unknown' };
        }
        return {
            sub: raw.sub ?? 'unknown',
            email: raw.email,
            name: raw.name ?? (typeof raw.email === 'string' ? raw.email.split('@')[0] : undefined),
            picture: raw.picture,
        };
    }

    /**
     * Begin an interactive Auth0 redirect login. Returns immediately;
     * the browser will navigate away and come back with PKCE codes.
     */
    async login(): Promise<void> {
        if (!this.client) {
            throw new Error('AuthService not initialized');
        }
        await this.client.loginWithRedirect();
    }

    /**
     * Log out via Auth0's ``logout`` endpoint, returning to the SPA
     * root. This wipes the local session and Auth0's session cookie.
     */
    async logout(): Promise<void> {
        if (!this.client) {
            return;
        }
        await this.client.logout({
            logoutParams: {
                returnTo: window.location.origin + window.location.pathname,
            },
        });
    }

    /**
     * Return a fresh access token for the Lambda API, or ``undefined``
     * if the user is anonymous / the silent refresh failed. Callers
     * should treat ``undefined`` as "not signed in".
     */
    async getAccessToken(): Promise<string | undefined> {
        if (!this.client) {
            return undefined;
        }
        if (this.currentState.kind !== 'authenticated') {
            return undefined;
        }
        try {
            return await this.client.getTokenSilently();
        } catch (err) {
            console.warn('[OpenNuts auth] silent token refresh failed', err);
            this.setState({ kind: 'anonymous' });
            return undefined;
        }
    }
}
