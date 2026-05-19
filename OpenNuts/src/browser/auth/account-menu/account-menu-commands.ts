/**
 * Constants for the OpenNuts top-bar Account dropdown.
 *
 * Kept in their own file so any other contribution that wants to plug
 * an item into the dropdown can import the path / command without
 * dragging in React or Lumino transitively.
 *
 * Concretely the dropdown is composed of three ordered groups:
 *
 *   ACCOUNT_MENU_SESSION_GROUP   "Sign In…" (when anonymous)
 *   ACCOUNT_MENU_ACCOUNT_GROUP   "Account Preferences…"
 *   ACCOUNT_MENU_LOGOUT_GROUP    "Sign Out"               (when authenticated)
 *
 * The numeric prefix on each group's leaf id (``1_…``, ``2_…``, ``3_…``)
 * is what Lumino sorts on when it inserts the visual separator lines.
 */

import { Command, MenuPath } from '@theia/core/lib/common';

/**
 * Root of the account dropdown. Deliberately NOT under ``MAIN_MENU_BAR``
 * -- that path is reserved for the File/Edit/View top-level menus. Our
 * widget invokes ``ContextMenuRenderer.render`` with this path directly,
 * which sidesteps the menu bar entirely.
 */
export const ACCOUNT_MENU_PATH: MenuPath = ['opennuts:account-menu'];

export const ACCOUNT_MENU_SESSION_GROUP: MenuPath = [
    ...ACCOUNT_MENU_PATH, '1_session',
];

export const ACCOUNT_MENU_ACCOUNT_GROUP: MenuPath = [
    ...ACCOUNT_MENU_PATH, '2_account',
];

export const ACCOUNT_MENU_LOGOUT_GROUP: MenuPath = [
    ...ACCOUNT_MENU_PATH, '3_logout',
];

/**
 * Opens Theia's settings UI scoped to the current user. The handler
 * delegates to the upstream ``preferences:open`` command from
 * ``@theia/preferences`` so the same view is reused everywhere.
 *
 * If we ever ship a bespoke "Cloud account" panel, swap the handler --
 * the command id stays stable so menus, keybindings and command-palette
 * discoverability don't churn.
 */
export const ACCOUNT_OPEN_PREFERENCES: Command = {
    id: 'opennuts.account.openPreferences',
    label: 'Account Preferences…',
    category: 'OpenNuts',
};
