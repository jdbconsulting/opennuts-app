/**
 * OpenNuts Light theme.
 *
 * Registers an extra entry in Theia's standard colour-theme picker
 * (``workbench.colorTheme``) named "OpenNuts Light". It reuses
 * upstream "Light (Theia)"'s Monaco editor theme verbatim and only
 * differs in the surrounding chrome:
 *
 *   - Stronger borders on every major layout seam (sidebar ↔ editor,
 *     editor group ↔ editor group, editor ↔ bottom panel, status
 *     bar, view-container parts, inputs, widgets).
 *   - Darker sidebar background so it stays visibly distinct from
 *     the white editor area on low-contrast monitors (the default
 *     ``#F3F3F3`` vs ``#FFFFFF`` gap is ~5 % luminance and
 *     disappears on cheap panels).
 *   - Darker Monaco scrollbar slider so it's never confused with
 *     the edge of a split editor pane.
 *
 * The visual deltas live in ``style/opennuts-light-theme.css`` and
 * are scoped under the ``body.opennuts-light`` class that
 * ``activate()`` toggles on. That keeps "Light (Theia)" untouched
 * for users who prefer the upstream look and coexists cleanly with
 * Theia's ``ColorApplicationContribution`` (which also stamps a
 * ``theia-light`` class on the body for ``type: 'light'`` themes).
 *
 * Lifecycle note: ``initialize()`` runs early in
 * ``FrontendApplication.startContributions``, before the workbench
 * paints, but after ``ThemeService.@postConstruct`` has already run
 * ``loadUserTheme`` against ``localStorage``. If the user previously
 * selected ``opennuts-light`` Theia briefly falls back to the default
 * theme until ``register()`` here (and the follow-up
 * ``preferences.ready.then(validateActiveTheme)`` in ThemeService)
 * switch it back. The flash is unavoidable for any non-builtin theme
 * and is short enough to be unnoticeable in practice.
 */

import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { Theme } from '@theia/core/lib/common/theme';

export const OPENNUTS_LIGHT_THEME_ID = 'opennuts-light';
const OPENNUTS_LIGHT_BODY_CLASS = 'opennuts-light';

@injectable()
export class OpenNutsLightThemeContribution implements FrontendApplicationContribution {

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    initialize(): void {
        const theme: Theme = {
            id: OPENNUTS_LIGHT_THEME_ID,
            type: 'light',
            label: 'OpenNuts Light',
            description:
                'Light (Theia) with stronger borders, a darker sidebar '
                + 'and a more visible editor scrollbar.',
            // Reuse the upstream Monaco syntax theme verbatim -- only
            // the chrome around the editor changes. ``light-theia`` is
            // registered by @theia/monaco's textmate theme registry.
            editorTheme: 'light-theia',
            activate: () => {
                document.body.classList.add(OPENNUTS_LIGHT_BODY_CLASS);
            },
            deactivate: () => {
                document.body.classList.remove(OPENNUTS_LIGHT_BODY_CLASS);
            },
        };
        this.themeService.register(theme);
    }
}
