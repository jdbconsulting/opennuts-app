/**
 * Wiring for the OpenNuts top-bar Account dropdown.
 *
 * Three Theia contributions, plus a single ``bindAccountMenu`` helper
 * that the root frontend module calls so the binding site stays a
 * one-liner:
 *
 *   1. AccountMenuCommandContribution
 *      Registers ``ACCOUNT_OPEN_PREFERENCES`` (and any future
 *      account-only commands) and forwards the handler to upstream
 *      Theia commands. Sign-in / sign-out commands are NOT redefined
 *      here -- they already live in ``auth-status-bar-contribution.ts``
 *      so the status-bar item and this dropdown share the same source
 *      of truth.
 *
 *   2. AccountMenuMenuContribution
 *      Populates ``ACCOUNT_MENU_PATH`` with the dropdown items. Group
 *      ordering (1_session / 2_account / 3_logout) drives the visual
 *      separators Lumino renders between sections.
 *
 *   3. AccountMenuTopBarContribution
 *      A ``FrontendApplicationContribution`` that, on app start,
 *      instantiates ``AccountMenuWidget`` (per-binding, so each Theia
 *      shell gets its own copy) and adds it to the ``top`` shell area.
 *      Right-alignment is handled by CSS, not by insertion order.
 */

import './account-menu.css';

import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import {
    Command,
    CommandContribution,
    CommandRegistry,
    MenuContribution,
    MenuModelRegistry,
} from '@theia/core/lib/common';
import {
    ApplicationShell,
    FrontendApplication,
    FrontendApplicationContribution,
} from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common/command';

import { AuthService } from '../auth-service';
import {
    AUTH_SIGN_IN,
    AUTH_SIGN_OUT,
} from '../auth-status-bar-contribution';
import {
    ACCOUNT_MENU_ACCOUNT_GROUP,
    ACCOUNT_MENU_LOGOUT_GROUP,
    ACCOUNT_MENU_PATH,
    ACCOUNT_MENU_SESSION_GROUP,
    ACCOUNT_OPEN_PREFERENCES,
} from './account-menu-commands';
import { AccountMenuWidget } from './account-menu-widget';

/**
 * Upstream Theia command that opens the settings UI. We resolve it by
 * id rather than importing the constant so we keep our dependency
 * surface to ``@theia/core`` (and don't force ``@theia/preferences`` on
 * downstream consumers of this extension).
 */
const PREFERENCES_OPEN_COMMAND_ID = 'preferences:open';

// ---------------------------------------------------------------------
// 1. Commands
// ---------------------------------------------------------------------

@injectable()
export class AccountMenuCommandContribution implements CommandContribution {

    @inject(AuthService)    protected readonly authService!: AuthService;
    @inject(CommandService) protected readonly commandService!: CommandService;

    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand(ACCOUNT_OPEN_PREFERENCES, {
            isVisible: () => this.authService.state.kind === 'authenticated',
            isEnabled: () => this.authService.state.kind === 'authenticated',
            execute: () => this.openPreferences(),
        });
    }

    protected async openPreferences(): Promise<void> {
        try {
            await this.commandService.executeCommand(PREFERENCES_OPEN_COMMAND_ID);
        } catch (err) {
            // ``@theia/preferences`` is normally part of the bundle, but
            // if a downstream packager drops it we still want a clean
            // failure rather than a console error blob.
            console.error('[OpenNuts account] failed to open preferences', err);
        }
    }
}

// ---------------------------------------------------------------------
// 2. Menu
// ---------------------------------------------------------------------

@injectable()
export class AccountMenuMenuContribution implements MenuContribution {

    registerMenus(menus: MenuModelRegistry): void {
        // The path itself doesn't need a label / icon -- it's never
        // rendered as a parent menu item, only opened directly by the
        // widget. Still, register it so the registry knows the path
        // is a real menu.
        menus.registerSubmenu(ACCOUNT_MENU_PATH, 'Account');

        registerLabeledAction(menus, ACCOUNT_MENU_SESSION_GROUP, AUTH_SIGN_IN, 'Sign In…');
        registerLabeledAction(menus, ACCOUNT_MENU_ACCOUNT_GROUP, ACCOUNT_OPEN_PREFERENCES);
        registerLabeledAction(menus, ACCOUNT_MENU_LOGOUT_GROUP, AUTH_SIGN_OUT, 'Sign Out');
    }
}

/** Tiny helper so each item registration is a single readable line. */
function registerLabeledAction(
    menus: MenuModelRegistry,
    group: ReturnType<typeof Array.prototype.concat> | readonly string[],
    command: Command,
    overrideLabel?: string,
): void {
    menus.registerMenuAction(group as string[], {
        commandId: command.id,
        label: overrideLabel ?? command.label,
        order: '1',
    });
}

// ---------------------------------------------------------------------
// 3. Top-bar mount
// ---------------------------------------------------------------------

@injectable()
export class AccountMenuTopBarContribution implements FrontendApplicationContribution {

    @inject(AccountMenuWidget) protected readonly widget!: AccountMenuWidget;

    onStart(app: FrontendApplication): void {
        const shell: ApplicationShell = app.shell;
        // ``area: 'top'`` puts us inside ``#theia-top-panel`` -- the
        // flex container that also hosts the logo and the menu bar.
        // CSS (``order: 999`` + ``margin-left: auto``) parks us on the
        // right regardless of insertion order, so we don't depend on
        // any particular contribution-startup ordering.
        shell.addWidget(this.widget, { area: 'top' });
    }
}

// ---------------------------------------------------------------------
// Bindings
// ---------------------------------------------------------------------

/**
 * Plug the Account dropdown into an Inversify container. Designed to be
 * called from the extension's root frontend module:
 *
 *     bindAccountMenu(bind);
 *
 * All cross-cutting concerns (widget, command, menu, top-bar mount,
 * stylesheet) live behind this single call so the root module never
 * has to grow when we add new items to the dropdown.
 */
export function bindAccountMenu(bind: interfaces.Bind): void {
    bind(AccountMenuWidget).toSelf().inSingletonScope();

    bind(AccountMenuCommandContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(AccountMenuCommandContribution);

    bind(AccountMenuMenuContribution).toSelf().inSingletonScope();
    bind(MenuContribution).toService(AccountMenuMenuContribution);

    bind(AccountMenuTopBarContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(AccountMenuTopBarContribution);
}
