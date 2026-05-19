/**
 * AuthService -- thin wrapper around ``@auth0/auth0-spa-js`` that
 * exposes a Theia-native API.
 *
 * Responsibilities:
 *
 *   - On frontend startup, attempt to restore an existing session
 *     (silent token refresh via Auth0's iframe / refresh tokens).
 *   - Drive interactive sign-in via an Auth0 popup window (no
 *     top-level redirect), so all open editors / terminals /
 *     unsaved buffers survive across login.
 *   - As a defensive fallback, if the browser ever lands back on
 *     the SPA with ``?code=…&state=…`` in the URL (e.g. from a
 *     bookmarked legacy redirect), complete the PKCE exchange and
 *     clean up the URL.
 *   - Expose the current ``AuthState`` (anonymous vs authenticated)
 *     as a reactive Theia ``Event`` so contributions can hide/show
 *     UI affordances.
 *   - Provide an async ``getAccessToken()`` helper that yields a JWT
 *     suitable for ``Authorization: Bearer …`` against the Lambda.
 *
 * Auth flow nuances:
 *
 *   - We use ``loginWithPopup`` instead of ``loginWithRedirect`` so
 *     the user never leaves the page. This requires the SPA's
 *     origin to be listed under "Allowed Web Origins" in the Auth0
 *     application settings (Auth0 enforces this for the
 *     ``response_mode=web_message`` popup flow). The
 *     ``redirect_uri`` is still validated against "Allowed Callback
 *     URLs" but is never actually navigated to.
 *   - Logout calls ``logout({ openUrl: false })`` so the SPA stays
 *     in place. This wipes the local Auth0 cache (we immediately
 *     transition to ``anonymous`` and ``getAccessToken`` returns
 *     ``undefined``) but leaves the Auth0 tenant's SSO cookie
 *     intact. The next sign-in is therefore prompt-less, which is
 *     the desired UX for an in-IDE auth button.
 *   - The Auth0 ``cacheLocation: 'localstorage'`` is intentional:
 *     it keeps the user logged in across reloads, which matches the
 *     "subtle" integration the user asked for.
 */

import {
    Auth0Client,
    createAuth0Client,
    PopupCancelledError,
    PopupTimeoutError,
    User,
} from '@auth0/auth0-spa-js';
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
     * Open an Auth0 popup for interactive sign-in. The Theia window
     * is never reloaded, so workspace state (open editors, unsaved
     * buffers, terminals) survives. Throws ``PopupCancelledError``
     * if the user closes the popup, and ``PopupTimeoutError`` if
     * the popup never finishes (or the browser blocked it). Callers
     * should treat the cancelled case as a no-op rather than an
     * error.
     */
    async login(): Promise<void> {
        if (!this.client) {
            throw new Error('AuthService not initialized');
        }
        // ``loginWithPopup`` must be called from a user-gesture stack
        // frame or the browser's popup blocker will fire. The status-
        // bar item invokes this directly from the click handler, so
        // we don't need to schedule any extra microtasks here.
        await this.client.loginWithPopup();
        const isAuthenticated = await this.client.isAuthenticated();
        if (isAuthenticated) {
            const user = await this.client.getUser();
            this.setState({ kind: 'authenticated', user: this.normalizeUser(user) });
        }
    }

    /**
     * Sign the user out *locally* without leaving the page.
     *
     * ``openUrl: false`` tells auth0-spa-js to clear its in-memory
     * + localStorage cache and skip the navigation to Auth0's
     * ``/v2/logout`` endpoint. The user's SSO cookie at the Auth0
     * tenant survives, so the next ``login()`` will silently
     * re-authenticate them without a password prompt -- which is
     * what we want for an in-IDE auth toggle. To force a full
     * Auth0-side logout, the user can clear their browser cookies
     * for the tenant domain.
     */
    async logout(): Promise<void> {
        if (!this.client) {
            return;
        }
        await this.client.logout({ openUrl: false });
        this.setState({ kind: 'anonymous' });
    }

    /**
     * Type-narrowing helper: did ``login()`` reject because the user
     * dismissed the popup? Callers use this to distinguish a "no-op"
     * from a real authentication failure when surfacing errors.
     */
    static isPopupCancelled(err: unknown): boolean {
        return err instanceof PopupCancelledError || err instanceof PopupTimeoutError;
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
