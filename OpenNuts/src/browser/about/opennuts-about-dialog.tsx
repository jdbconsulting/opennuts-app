/**
 * Customised Help > About dialog for the OpenNuts IDE.
 *
 * Subclasses ``@theia/core``'s ``AboutDialog`` and prepends a branded
 * header (icon + tagline + attribution) above the upstream "Details"
 * and "List of extensions" sections, which we keep unmodified so the
 * version / Monaco / VS Code-API info users expect from Theia is still
 * one click away.
 *
 * Compartmentalisation:
 *
 *   - ``renderBranding()`` owns everything OpenNuts-specific (icon,
 *     copy, links). Tweak that one method to change the wording.
 *   - The upstream ``renderHeader()`` and ``renderExtensions()`` are
 *     called unchanged, so a future Theia update that adds new fields
 *     to the upstream header (e.g. plugin API rev) shows up here for
 *     free.
 *   - Styling lives in the sibling ``opennuts-about-dialog.css`` so
 *     the React code stays unstyled.
 */

import './opennuts-about-dialog.css';

import * as React from '@theia/core/shared/react';
import { injectable, inject } from '@theia/core/shared/inversify';
import { AboutDialog, ABOUT_CONTENT_CLASS } from '@theia/core/lib/browser/about-dialog';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { nls } from '@theia/core/lib/common/nls';

import { BUILD_INFO, buildRevisionString } from '../../common/build-info';

/**
 * URL of the company website. Opens in a new browser tab; the
 * service-worker / new-window plumbing is delegated to
 * ``WindowService.openNewWindow`` so Electron and browser builds both
 * route correctly.
 */
const JDBRINTON_CONSULTING_URL = 'https://jdbrinton.consulting';

/**
 * Path of the branded icon shipped under ``OpenNuts/static/``. The
 * browser-app build copies the entire ``static/`` tree to the bundle
 * root so it's reachable as ``./icon.svg`` from ``index.html``.
 *
 * Theia's ReactDialog renders into ``<body>`` directly, so a relative
 * URL resolves against the document base (i.e. the same place
 * ``index.html``'s ``<link rel="icon" href="./icon.svg">`` resolves).
 */
const OPENNUTS_ICON_URL = './icon.svg';

@injectable()
export class OpenNutsAboutDialog extends AboutDialog {

    /**
     * Re-inject the upstream service. Without re-declaring the field
     * here, our overrides would access the protected ``windowService``
     * from the base class -- which works at runtime but trips
     * ``noUnusedLocals`` if we ever stop using it via the base. Belt
     * and braces.
     */
    @inject(WindowService)
    protected override readonly windowService!: WindowService;

    protected override render(): React.ReactNode {
        return (
            <div className={ABOUT_CONTENT_CLASS}>
                {this.renderBranding()}
                {this.renderHeader()}
                {this.renderExtensions()}
            </div>
        );
    }

    /**
     * OpenNuts-specific block at the top of the About dialog: logo,
     * tagline, author + provider attribution. The links are routed
     * through ``WindowService`` (same path as the upstream
     * "VS Code Compatibility" link) so they open in a new tab in the
     * browser build and a new window in the Electron build.
     */
    protected renderBranding(): React.ReactNode {
        const tagline = nls.localize(
            'opennuts/about/tagline',
            'OpenNuts is an open-source electromechanical CAD application: ' +
            'schematic capture, PCB layout and parametric 3D mechanical ' +
            'design, all in your browser.',
        );
        const writtenByPrefix = nls.localize(
            'opennuts/about/writtenByPrefix',
            'Written by',
        );
        const writtenByName = 'JD Brinton';
        const providedByPrefix = nls.localize(
            'opennuts/about/providedByPrefix',
            'Provided by',
        );
        const providedByName = 'JD Brinton Consulting, Inc.';

        return (
            <section className="opennuts-about" aria-label="OpenNuts">
                <div className="opennuts-about__brand">
                    <img
                        className="opennuts-about__logo"
                        src={OPENNUTS_ICON_URL}
                        alt=""
                        width={96}
                        height={96}
                    />
                    <div className="opennuts-about__brand-text">
                        <h2 className="opennuts-about__title">OpenNuts</h2>
                        <p className="opennuts-about__tagline">{tagline}</p>
                    </div>
                </div>

                <dl className="opennuts-about__attribution">
                    <dt>{writtenByPrefix}</dt>
                    <dd>{writtenByName}</dd>

                    <dt>{providedByPrefix}</dt>
                    <dd>
                        {this.renderExternalLink(
                            JDBRINTON_CONSULTING_URL,
                            providedByName,
                        )}
                    </dd>

                    <dt>{nls.localize('opennuts/about/build', 'Build')}</dt>
                    <dd>
                        <code className="opennuts-about__revision">
                            {buildRevisionString()}
                        </code>
                        {BUILD_INFO.builtAt && (
                            <span className="opennuts-about__build-date">
                                {' \u2014 '}
                                {nls.localize(
                                    'opennuts/about/builtAt',
                                    'built {0}',
                                    BUILD_INFO.builtAt,
                                )}
                            </span>
                        )}
                    </dd>
                </dl>
            </section>
        );
    }

    /**
     * Renders an anchor that opens ``url`` in a new tab via Theia's
     * ``WindowService``. Matches the keyboard / mouse behaviour of the
     * upstream "VS Code Compatibility" link so screen-reader users get
     * a consistent experience across the dialog.
     */
    protected renderExternalLink(url: string, label: string): React.ReactNode {
        return (
            <a
                href={url}
                role="link"
                tabIndex={0}
                rel="noreferrer noopener"
                target="_blank"
                title={url}
                onClick={event => {
                    // Suppress the browser's default navigation -- the
                    // service worker would otherwise try to handle the
                    // top-level navigation and we'd lose the IDE.
                    event.preventDefault();
                    this.doOpenExternalLink(url);
                }}
                onKeyDown={event => this.doOpenExternalLinkEnter(event, url)}
            >
                {label}
            </a>
        );
    }
}
