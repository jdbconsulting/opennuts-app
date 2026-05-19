/**
 * Auth status-bar contribution.
 *
 * Renders a single, unobtrusive item at the right end of Theia's status
 * bar that doubles as the entire user-visible Auth0 surface:
 *
 *   - Anonymous  : "$(sign-in) Sign in to OpenNuts"     -> opens Auth0
 *   - Loading    : "$(sync~spin) Authenticating…"       -> non-clickable
 *   - Logged in  : "$(account) <name or email>"         -> opens "Sign out" menu
 *
 * The integration is "subtle" by design (per the project brief): the
 * IDE works the same way whether or not you're signed in -- logging in
 * just mounts an extra ``opennuts-cloud://…`` root in the workspace.
 *
 * Implementation note: we don't try to register a Theia menu for the
 * logged-in case; a plain ``window.confirm`` keeps the dependency
 * surface tiny and matches Theia's own status-bar UX (the language
 * pickers, etc. all use modal pickers rather than context menus).
 */

import { inject, injectable } from '@theia/core/shared/inversify';
import {
    Command,
    CommandContribution,
    CommandRegistry,
    MessageService,
} from '@theia/core/lib/common';
import {
    FrontendApplicationContribution,
    StatusBar,
    StatusBarAlignment,
} from '@theia/core/lib/browser';

import { AuthService, AuthState } from './auth-service';

const STATUS_BAR_ID = 'opennuts.auth-status';

export const AUTH_SIGN_IN: Command = {
    id: 'opennuts.auth.signIn',
    label: 'OpenNuts: Sign In…',
};

export const AUTH_SIGN_OUT: Command = {
    id: 'opennuts.auth.signOut',
    label: 'OpenNuts: Sign Out',
};

@injectable()
export class AuthStatusBarContribution implements FrontendApplicationContribution, CommandContribution {

    @inject(AuthService)
    protected readonly authService!: AuthService;

    @inject(StatusBar)
    protected readonly statusBar!: StatusBar;

    @inject(MessageService)
    protected readonly messageService!: MessageService;

    registerCommands(commands: CommandRegistry): void {
        // ``isVisible`` is set in addition to ``isEnabled`` so that the
        // account dropdown in the top bar (and the command palette)
        // hide the inapplicable action entirely instead of showing it
        // greyed-out. The status-bar item is unaffected because it
        // never consults ``isVisible`` -- it just sets ``command:`` on
        // its element when the state warrants it.
        commands.registerCommand(AUTH_SIGN_IN, {
            isVisible: () => this.authService.state.kind === 'anonymous',
            isEnabled: () => this.authService.state.kind === 'anonymous',
            execute: () => this.signIn(),
        });
        commands.registerCommand(AUTH_SIGN_OUT, {
            isVisible: () => this.authService.state.kind === 'authenticated',
            isEnabled: () => this.authService.state.kind === 'authenticated',
            execute: () => this.signOut(),
        });
    }

    onStart(): void {
        // First paint reflects whatever onStart of AuthService has
        // already determined; subsequent state changes flip the item.
        this.render(this.authService.state);
        this.authService.onDidChangeState(state => this.render(state));
    }

    private render(state: AuthState): void {
        switch (state.kind) {
            case 'loading':
                this.statusBar.setElement(STATUS_BAR_ID, {
                    text: '$(sync~spin) Authenticating…',
                    alignment: StatusBarAlignment.RIGHT,
                    priority: 100,
                    tooltip: 'Checking your OpenNuts cloud session',
                });
                return;
            case 'anonymous':
                this.statusBar.setElement(STATUS_BAR_ID, {
                    text: '$(sign-in) Sign in to OpenNuts',
                    alignment: StatusBarAlignment.RIGHT,
                    priority: 100,
                    tooltip: 'Sign in to access your private OpenNuts cloud folders. Local files keep working either way.',
                    command: AUTH_SIGN_IN.id,
                });
                return;
            case 'authenticated': {
                const label = state.user.name || state.user.email || state.user.sub;
                this.statusBar.setElement(STATUS_BAR_ID, {
                    text: `$(account) ${label}`,
                    alignment: StatusBarAlignment.RIGHT,
                    priority: 100,
                    tooltip: `Signed in to OpenNuts as ${label}. Click to sign out.`,
                    command: AUTH_SIGN_OUT.id,
                });
                return;
            }
        }
    }

    private async signIn(): Promise<void> {
        try {
            await this.authService.login();
        } catch (err) {
            // The user closing the Auth0 popup, or the browser's popup
            // blocker timing it out, is a benign "nevermind" -- don't
            // alarm them with a red error toast.
            if (AuthService.isPopupCancelled(err)) {
                return;
            }
            console.error('[OpenNuts auth] sign-in failed', err);
            this.messageService.error(
                `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    private async signOut(): Promise<void> {
        try {
            await this.authService.logout();
        } catch (err) {
            console.error('[OpenNuts auth] sign-out failed', err);
            this.messageService.error(
                `Sign-out failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }
}
