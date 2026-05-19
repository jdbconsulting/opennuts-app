/**
 * AccountMenuWidget -- the chip-style "you" button that sits at the
 * right edge of Theia's top panel and opens the Account dropdown.
 *
 * Design goals (in priority order):
 *
 *   1. Visually indistinguishable from a native Theia menu-bar item:
 *      same height, hover background, focus outline, typography. The
 *      stylesheet (``account-menu.css``) inherits all of these from
 *      Theia's ``--theia-*`` custom properties so light / dark / HC
 *      themes work without code changes.
 *
 *   2. Reactive to ``AuthService`` state with zero polling. The widget
 *      subscribes to ``onDidChangeState`` and lets Lumino diff the React
 *      tree via ``BaseWidget.update()``.
 *
 *   3. Self-positioning. ``account-menu.css`` sets ``order: 999`` and
 *      ``margin-left: auto`` so the chip floats to the very right of
 *      ``#theia-top-panel`` regardless of when the contribution adds
 *      it to the shell.
 *
 * The dropdown content itself is NOT defined here -- it's a regular
 * Theia menu registered at ``ACCOUNT_MENU_PATH``, so any other extension
 * can contribute extra items without touching this widget. We just open
 * that menu via ``ContextMenuRenderer.render`` when the chip is clicked.
 */

import * as React from '@theia/core/shared/react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { ContextMenuRenderer } from '@theia/core/lib/browser/context-menu-renderer';
import { ContextKeyService } from '@theia/core/lib/browser/context-key-service';
import { CommandService } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { nls } from '@theia/core/lib/common/nls';

import { AuthService, AuthState, AuthUser } from '../auth-service';
import { AUTH_SIGN_IN } from '../auth-status-bar-contribution';
import { ACCOUNT_MENU_PATH } from './account-menu-commands';

/** Stable DOM / widget id. Plain kebab-case so CSS selectors don't need
 *  escaping. */
export const ACCOUNT_MENU_WIDGET_ID = 'opennuts-account-menu';

@injectable()
export class AccountMenuWidget extends ReactWidget {

    static readonly ID = ACCOUNT_MENU_WIDGET_ID;

    @inject(AuthService)          protected readonly authService!: AuthService;
    @inject(CommandService)       protected readonly commandService!: CommandService;
    @inject(ContextMenuRenderer)  protected readonly contextMenuRenderer!: ContextMenuRenderer;
    @inject(ContextKeyService)    protected readonly contextKeyService!: ContextKeyService;
    @inject(MessageService)       protected readonly messageService!: MessageService;

    @postConstruct()
    protected init(): void {
        this.id = ACCOUNT_MENU_WIDGET_ID;
        this.addClass('opennuts-account-menu');
        // ``role="menubar"`` is not quite right (we're a single button)
        // but ``role="toolbar"`` matches what VS Code uses for its
        // account/settings affordance in the activity bar.
        this.node.setAttribute('role', 'toolbar');
        this.node.setAttribute('aria-label', nls.localize('opennuts/account/aria', 'Account'));

        this.toDispose.push(this.authService.onDidChangeState(() => this.update()));
        this.update();
    }

    protected render(): React.ReactNode {
        const state = this.authService.state;
        // The chip has two distinct interaction modes:
        //   - anonymous  -> plain button, click = sign in
        //   - authenticated -> menu trigger, click = open dropdown
        // ``aria-haspopup`` and the visible caret reflect that so screen
        // readers and sighted users get the same signal.
        const isMenuTrigger = state.kind === 'authenticated';
        return (
            <button
                type="button"
                className={`opennuts-account-menu__chip opennuts-account-menu__chip--${state.kind}`}
                title={this.computeTooltip(state)}
                aria-haspopup={isMenuTrigger ? 'menu' : undefined}
                aria-label={this.computeAriaLabel(state)}
                disabled={state.kind === 'loading'}
                onClick={this.handleClick}
                onKeyDown={this.handleKeyDown}
            >
                {this.renderIcon(state)}
                <span className="opennuts-account-menu__label">
                    {this.computeLabel(state)}
                </span>
                {isMenuTrigger && (
                    <span
                        className="opennuts-account-menu__caret codicon codicon-chevron-down"
                        aria-hidden="true"
                    />
                )}
            </button>
        );
    }

    // ---- Rendering helpers ----------------------------------------------

    protected renderIcon(state: AuthState): React.ReactNode {
        switch (state.kind) {
            case 'loading':
                return (
                    <span
                        className="opennuts-account-menu__icon codicon codicon-sync codicon-modifier-spin"
                        aria-hidden="true"
                    />
                );
            case 'anonymous':
                return (
                    <span
                        className="opennuts-account-menu__icon codicon codicon-sign-in"
                        aria-hidden="true"
                    />
                );
            case 'authenticated':
                return this.renderAvatar(state.user);
        }
    }

    protected renderAvatar(user: AuthUser): React.ReactNode {
        if (user.picture) {
            return (
                <img
                    className="opennuts-account-menu__avatar"
                    src={user.picture}
                    alt=""
                    referrerPolicy="no-referrer"
                    onError={this.handleAvatarError}
                />
            );
        }
        return (
            <span
                className="opennuts-account-menu__icon codicon codicon-account"
                aria-hidden="true"
            />
        );
    }

    /** Avatar URLs (Gravatar etc) sometimes 404. Drop the broken image
     *  and let the next render fall back to the codicon. */
    protected handleAvatarError = (e: React.SyntheticEvent<HTMLImageElement>): void => {
        e.currentTarget.style.display = 'none';
    };

    protected computeLabel(state: AuthState): string {
        switch (state.kind) {
            case 'loading':
                return nls.localize('opennuts/account/loading', 'Signing in…');
            case 'anonymous':
                return nls.localize('opennuts/account/signIn', 'Sign in');
            case 'authenticated':
                return state.user.name || state.user.email || nls.localize(
                    'opennuts/account/signedIn', 'Signed in',
                );
        }
    }

    protected computeTooltip(state: AuthState): string {
        switch (state.kind) {
            case 'loading':
                return nls.localize(
                    'opennuts/account/tooltipLoading',
                    'Checking your OpenNuts cloud session…',
                );
            case 'anonymous':
                return nls.localize(
                    'opennuts/account/tooltipAnonymous',
                    'Sign in to access your private OpenNuts cloud folders. Local files keep working either way.',
                );
            case 'authenticated':
                return nls.localize(
                    'opennuts/account/tooltipAuthenticated',
                    'Signed in to OpenNuts as {0}',
                    state.user.email ?? state.user.name ?? state.user.sub,
                );
        }
    }

    protected computeAriaLabel(state: AuthState): string {
        switch (state.kind) {
            case 'loading':
                return nls.localize('opennuts/account/ariaLoading', 'Account: signing in');
            case 'anonymous':
                return nls.localize('opennuts/account/ariaAnonymous', 'Sign in to OpenNuts');
            case 'authenticated':
                return nls.localize(
                    'opennuts/account/ariaAuthenticated',
                    'Account: {0}',
                    state.user.email ?? state.user.name ?? state.user.sub,
                );
        }
    }

    // ---- Click / keyboard handling --------------------------------------

    protected handleClick = (event: React.MouseEvent<HTMLButtonElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        this.dispatchChipPress(event.currentTarget);
    };

    protected handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
        // Match native menu-button keyboard semantics: when there IS a
        // dropdown (authenticated), ArrowDown opens it. Enter / Space
        // are handled by the browser's default click behaviour on the
        // <button>, which routes through ``handleClick`` above.
        if (event.key === 'ArrowDown' && this.authService.state.kind === 'authenticated') {
            event.preventDefault();
            this.openMenuFor(event.currentTarget);
        }
    };

    /**
     * Decide what "press the chip" means in the current auth state.
     *
     * Anonymous users should be one click away from sign-in; opening a
     * one-item dropdown that just says "Sign In…" is redundant and slow.
     * Authenticated users get the dropdown because they have multiple
     * actions to choose from. Loading state is a no-op (the button is
     * also visually disabled).
     */
    protected dispatchChipPress(anchorNode: HTMLElement): void {
        const state = this.authService.state;
        switch (state.kind) {
            case 'loading':
                return;
            case 'anonymous':
                void this.triggerSignIn();
                return;
            case 'authenticated':
                this.openMenuFor(anchorNode);
                return;
        }
    }

    /**
     * Open the account dropdown anchored to the chip.
     *
     * Anchor strategy: we pass the chip's bottom-right corner. Lumino's
     * Menu.open clamps the menu inside the viewport, so when the chip
     * is at the right edge of the screen (its normal position) the
     * menu's right edge ends up flush with the screen edge -- which is
     * exactly where the chip's right edge already lives. Net effect:
     * the dropdown is right-aligned to the chip without us having to
     * measure the menu width ourselves.
     */
    protected openMenuFor(anchorNode: HTMLElement): void {
        const state = this.authService.state;
        if (state.kind === 'loading') {
            return;
        }
        const rect = anchorNode.getBoundingClientRect();
        this.contextMenuRenderer.render({
            menuPath: ACCOUNT_MENU_PATH,
            anchor: { x: Math.round(rect.right), y: Math.round(rect.bottom) },
            context: anchorNode,
            contextKeyService: this.contextKeyService,
            onHide: () => anchorNode.focus({ preventScroll: true }),
        });
    }

    /**
     * Anonymous-state fast path: invoke the existing
     * ``AUTH_SIGN_IN`` command directly so the chip behaves like a real
     * "Sign in" link instead of dropping down a one-item menu. Routing
     * through ``CommandService`` keeps cancellation, error reporting
     * and command-palette parity with the status-bar trigger.
     */
    async triggerSignIn(): Promise<void> {
        try {
            await this.commandService.executeCommand(AUTH_SIGN_IN.id);
        } catch (err) {
            console.error('[OpenNuts auth] sign-in command failed', err);
            this.messageService.error(
                `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }
}
