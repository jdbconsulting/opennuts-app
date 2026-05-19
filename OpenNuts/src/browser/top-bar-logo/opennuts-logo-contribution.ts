/**
 * OpenNuts top-bar logo.
 *
 * Replaces Theia's default ``#theia:icon`` widget (a 32x18 empty
 * <div> on the far left of the top panel) with an OpenNuts branded
 * mark that:
 *
 *   - Renders the SVG from ``OpenNuts/static/icon.svg`` -- the same
 *     vector used as the favicon, PWA icon and About-dialog logo, so
 *     there's exactly one canonical brand asset.
 *   - Shows the build revision (SemVer + git SHA + dirty flag +
 *     timestamp) as a native browser tooltip on hover.
 *   - Opens the Help > About dialog when clicked (keyboard activatable
 *     too -- Enter / Space). Mirrors the natural "click the logo to
 *     learn more" pattern users expect from desktop apps.
 *
 * Implementation strategy:
 *
 *   We subclass ``BrowserMenuBarContribution`` and override the
 *   protected ``createLogo()`` factory method. Theia binds the
 *   contribution with ``bind(BrowserMenuBarContribution).toSelf()``
 *   then ``bind(FrontendApplicationContribution).toService(...)`` --
 *   a single ``rebind`` (driven by ``bindOpenNutsLogo``) routes both
 *   to our subclass without touching upstream sources.
 */

import './opennuts-logo.css';

import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { Widget } from '@theia/core/shared/@lumino/widgets';
import {
    BrowserMainMenuFactory,
    BrowserMenuBarContribution,
} from '@theia/core/lib/browser/menu/browser-menu-plugin';
import { CommandService } from '@theia/core/lib/common/command';
import { CommonCommands } from '@theia/core/lib/browser/common-frontend-contribution';

import { BUILD_INFO, buildRevisionString, buildTooltipString } from '../../common/build-info';

/** CSS class shared by the widget node and the inner <svg>. Keep in
 *  sync with ``opennuts-logo.css``. */
const LOGO_CLASS = 'opennuts-top-bar-logo';

/**
 * The OpenNuts brand mark, inlined.
 *
 * We render the SVG inline (as opposed to ``<img src="./icon.svg">``)
 * for two reasons:
 *
 *   1. Crispness. When a CSS ``filter`` (drop-shadow, etc.) is applied
 *      to an ``<img>``, browsers first rasterise the image at its CSS
 *      pixel size and then run the filter on the bitmap -- which means
 *      the SVG loses its vector resolution and looks blurry. Inline
 *      SVG goes through the page's normal rendering pipeline and stays
 *      crisp at any size / DPR.
 *   2. Themeability. Inline SVG nodes can pick up ``currentColor`` and
 *      CSS variables, so a future theme override can recolour the
 *      glyph without re-uploading the asset. (We keep the brand cyan
 *      fixed for now -- the option is there if we ever want it.)
 *
 * The path is the cyan hex-nut from ``OpenNuts/static/icon.svg``. If
 * you change the asset, regenerate by hand: it lives here as a string
 * because it's a brand asset, not user content.
 */
const OPENNUTS_LOGO_SVG = `
<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
  <path fill="#06b6d4" fill-rule="evenodd" clip-rule="evenodd"
        d="M20 2L35.32 10.85V28.55L20 37.4L4.68 28.55V10.85L20 2ZM20 6.6L8.68 13.15V26.25L20 32.8L31.32 26.25V13.15L20 6.6ZM20 12a8 8 0 110 16 8 8 0 010-16Zm0 3a5 5 0 100 10 5 5 0 000-10Z"/>
</svg>`;

@injectable()
export class OpenNutsLogoContribution extends BrowserMenuBarContribution {

    @inject(CommandService) protected readonly commandService!: CommandService;

    /**
     * Inversify doesn't inherit ``@inject``-decorated constructor
     * parameters across subclasses, so re-declare the upstream
     * dependency and forward it to ``super``.
     */
    constructor(
        @inject(BrowserMainMenuFactory) factory: BrowserMainMenuFactory,
    ) {
        super(factory);
    }

    protected override createLogo(): Widget {
        const widget = new Widget();
        // Keep the upstream id so any third-party CSS that targets
        // ``#theia\:icon`` still works.
        widget.id = 'theia:icon';
        widget.addClass('theia-icon');
        widget.addClass(LOGO_CLASS);

        // Inline the SVG via a wrapper so we can class the <svg> root
        // without touching the brand-asset string itself. ``innerHTML``
        // parses the SVG in the SVG namespace (the wrapper is a
        // <div> so the result is a child <svg> element, exactly what
        // we want).
        const glyph = document.createElement('span');
        glyph.className = `${LOGO_CLASS}__glyph`;
        glyph.innerHTML = OPENNUTS_LOGO_SVG.trim();
        widget.node.appendChild(glyph);

        const revision = buildRevisionString();
        widget.node.title = buildTooltipString();
        widget.node.setAttribute('role', 'button');
        widget.node.setAttribute('aria-label', `OpenNuts ${revision}. Open the About dialog.`);
        widget.node.tabIndex = 0;
        widget.node.dataset.opennutsVersion = BUILD_INFO.version;
        widget.node.dataset.opennutsCommit  = BUILD_INFO.commit;

        const openAbout = (): void => {
            void this.commandService.executeCommand(CommonCommands.ABOUT_COMMAND.id);
        };
        widget.node.addEventListener('click', openAbout);
        widget.node.addEventListener('keydown', (event: KeyboardEvent) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openAbout();
            }
        });

        return widget;
    }
}

/**
 * Plug the branded logo into an Inversify container. Called from the
 * extension's root frontend module:
 *
 *     bindOpenNutsLogo(rebind);
 *
 * The single ``rebind`` is enough: Theia's existing
 * ``bind(FrontendApplicationContribution).toService(BrowserMenuBar-
 * Contribution)`` indirection re-resolves through inversify on every
 * lookup, so rebinding the class swaps in our subclass everywhere.
 */
export function bindOpenNutsLogo(rebind: interfaces.Rebind): void {
    rebind(BrowserMenuBarContribution).to(OpenNutsLogoContribution).inSingletonScope();
}
