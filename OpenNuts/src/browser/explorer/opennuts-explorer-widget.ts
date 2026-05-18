/**
 * OpenNutsExplorerWidget
 *
 * Extends ``FileNavigatorWidget`` to render the OpenNuts three-section
 * explorer (BROWSER STORAGE / LOCAL FOLDERS / CLOUD STORAGE).
 *
 * Customisations versus the upstream widget:
 *
 *   1. ``renderNode`` recognises ``ExplorerSectionNode`` and
 *      ``ExplorerPlaceholderNode`` and produces section-header /
 *      placeholder DOM instead of the standard file-row layout.
 *
 *   2. ``toNodeName`` rewrites the display name for synthetic roots:
 *      - ``opennuts-local:/<uuid>/`` -> the human label the user
 *        chose when opening the folder (carried by ``LocalMount``).
 *      - ``opennuts-cloud:/<projectId>/`` -> the cloud project name
 *        (carried by ``ProjectMetadata``).
 *      Everything else falls through to the standard
 *      ``LabelProvider`` so file/folder names render normally.
 *
 *   3. ``handleClickEvent`` dispatches placeholders' ``commandId``
 *      via the injected ``CommandService`` so rows like
 *      "Open a folder from your computer…" behave like buttons.
 *
 *   4. ``doUpdateRows`` resets the tab title to a fixed "OpenNuts"
 *      label so the upstream "No Folder Opened" string never shows
 *      (our explorer is always populated with at least the section
 *      headers).
 *
 *   5. ``shouldShowWelcomeView`` always returns false; we never want
 *      Theia's "no folder open" welcome screen because the explorer
 *      itself is the entry point.
 */

import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import {
    ContextMenuRenderer,
    NodeProps,
    TreeNode,
    TreeProps,
} from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common';
import { FileNavigatorWidget } from '@theia/navigator/lib/browser/navigator-widget';

import { OPENNUTS_LOCAL_SCHEME } from '../local/local-fs-provider';
import { OPENNUTS_CLOUD_SCHEME } from '../cloud/cloud-fs-provider';

import {
    ExplorerPlaceholderNode,
    ExplorerSectionNode,
} from './explorer-nodes';
import { OpenNutsExplorerModel } from './opennuts-explorer-model';

export const OPENNUTS_EXPLORER_CLASS = 'opennuts-explorer';

/** CSS classes referenced from the stylesheet. */
const SECTION_CLASS       = 'opennuts-explorer-section';
const SECTION_ICON_CLASS  = 'opennuts-explorer-section-icon';
const SECTION_LABEL_CLASS = 'opennuts-explorer-section-label';
const PLACEHOLDER_CLASS   = 'opennuts-explorer-placeholder';
const PLACEHOLDER_ICON    = 'opennuts-explorer-placeholder-icon';
const PLACEHOLDER_LABEL   = 'opennuts-explorer-placeholder-label';

@injectable()
export class OpenNutsExplorerWidget extends FileNavigatorWidget {

    @inject(CommandService)
    protected readonly commandService!: CommandService;

    constructor(
        @inject(TreeProps) props: TreeProps,
        @inject(OpenNutsExplorerModel) model: OpenNutsExplorerModel,
        @inject(ContextMenuRenderer) contextMenuRenderer: ContextMenuRenderer,
    ) {
        super(props, model, contextMenuRenderer);
        this.addClass(OPENNUTS_EXPLORER_CLASS);
    }

    /**
     * Skip the upstream rows-update title-juggling. We always show a
     * fixed label so the "Explorer" tab never flips to "No Folder
     * Opened" mid-session.
     */
    protected override doUpdateRows(): void {
        // Drive the row recomputation; mimic FileTreeWidget's super
        // chain without touching ``this.title.*``.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (Object.getPrototypeOf(FileNavigatorWidget.prototype) as any).doUpdateRows?.call(this);
        this.title.label = 'Explorer';
        this.title.caption = 'OpenNuts Explorer';
    }

    /** Never show the upstream welcome view; sections always exist. */
    protected override shouldShowWelcomeView(): boolean {
        return false;
    }

    /**
     * Pretty-print URIs for synthetic roots. Files inside those roots
     * still get their basename from the URI via the
     * ``LabelProvider``, so this only fires for the immediate
     * children of a section.
     */
    protected override toNodeName(node: TreeNode): string {
        if (ExplorerSectionNode.is(node)) {
            return node.label;
        }
        if (ExplorerPlaceholderNode.is(node)) {
            return node.label;
        }
        const uri = (node as { uri?: { scheme: string; path: { toString(): string; base?: string } } }).uri;
        if (uri) {
            // The synthetic OPFS root (file:///) has no basename to
            // pretty-print -- the label provider falls back to the
            // full URI which looks gross in the tree. Give it a
            // human-readable name and treat any other ``file://``
            // root with an empty basename the same way.
            if (uri.scheme === 'file') {
                const path = uri.path.toString();
                if (path === '/' || path === '' || (uri.path.base !== undefined && uri.path.base === '')) {
                    // Only override the OPFS root itself; child
                    // file/dir nodes go through the standard label
                    // provider so individual filenames display
                    // normally.
                    if (node.parent && ExplorerSectionNode.is(node.parent as TreeNode)) {
                        return 'Browser Files (OPFS)';
                    }
                }
            } else if (uri.scheme === OPENNUTS_LOCAL_SCHEME) {
                // ``opennuts-local:/<uuid>/`` rolls up to the human
                // label the user picked when opening the folder. Sub-
                // paths under that mount get their basename normally.
                if (node.parent && ExplorerSectionNode.is(node.parent as TreeNode)) {
                    const id = this.firstPathSegment(uri.path.toString());
                    if (id) {
                        const decoded = safeDecodeURIComponent(id);
                        const label = (this.model as OpenNutsExplorerModel).getLocalMountLabel(decoded);
                        if (label) {
                            return label;
                        }
                    }
                }
            } else if (uri.scheme === OPENNUTS_CLOUD_SCHEME) {
                // Same shape as the local case but driven by the
                // cached cloud project metadata.
                if (node.parent && ExplorerSectionNode.is(node.parent as TreeNode)) {
                    const id = this.firstPathSegment(uri.path.toString());
                    if (id) {
                        const name = (this.model as OpenNutsExplorerModel).getCloudProjectName(id);
                        if (name) {
                            return name;
                        }
                    }
                }
            }
        }
        return super.toNodeName(node);
    }

    private firstPathSegment(path: string): string | undefined {
        const segments = path.split('/').filter(s => s.length > 0);
        return segments[0];
    }

    /**
     * Route placeholder clicks to commands. Section and file rows
     * fall through to the upstream click handler so context menus,
     * selection, drag & drop, etc. all keep working unchanged.
     */
    protected override handleClickEvent(
        node: TreeNode | undefined,
        event: React.MouseEvent<HTMLElement>,
    ): void {
        if (node && ExplorerPlaceholderNode.is(node)) {
            event.preventDefault();
            event.stopPropagation();
            if (node.commandId) {
                void this.commandService.executeCommand(node.commandId);
            }
            return;
        }
        super.handleClickEvent(node, event);
    }

    /**
     * Render section headers and placeholder rows ourselves; defer to
     * the base widget for everything else (file / dir nodes,
     * workspace roots).
     */
    protected override renderNode(node: TreeNode, props: NodeProps): React.ReactNode {
        if (ExplorerSectionNode.is(node)) {
            return this.renderSectionHeader(node, props);
        }
        if (ExplorerPlaceholderNode.is(node)) {
            return this.renderPlaceholder(node, props);
        }
        return super.renderNode(node, props);
    }

    /** Header row at the top of each of the three sections. */
    protected renderSectionHeader(node: ExplorerSectionNode, props: NodeProps): React.ReactNode {
        const expanded = !!node.expanded;
        const toggleClass = expanded
            ? 'codicon codicon-chevron-down'
            : 'codicon codicon-chevron-right';
        return React.createElement(
            'div',
            {
                'data-node-id': node.id,
                'data-section': node.section,
                className: `theia-TreeNode ${SECTION_CLASS}`,
                onClick: (event: React.MouseEvent<HTMLElement>) => {
                    event.preventDefault();
                    event.stopPropagation();
                    this.model.toggleNodeExpansion(node);
                },
            },
            React.createElement('span', {
                key: 'toggle',
                className: `${SECTION_ICON_CLASS} ${toggleClass}`,
            }),
            React.createElement('span', {
                key: 'icon',
                className: `${SECTION_ICON_CLASS} codicon ${node.iconClass}`,
            }),
            React.createElement('span', {
                key: 'label',
                className: SECTION_LABEL_CLASS,
            }, node.label),
        );
    }

    /** Call-to-action / status row inside a section. */
    protected renderPlaceholder(node: ExplorerPlaceholderNode, props: NodeProps): React.ReactNode {
        const variantClass = node.variant ? `${PLACEHOLDER_CLASS}--${node.variant}` : '';
        const clickable = !!node.commandId;
        const iconClass = node.iconClass ? `${PLACEHOLDER_ICON} codicon ${node.iconClass}` : PLACEHOLDER_ICON;

        const dispatch = (): void => {
            if (node.commandId) {
                void this.commandService.executeCommand(node.commandId);
            }
        };

        // We can't rely on the base widget's createNodeAttributes ->
        // onClick chain here because we render our own outer div for
        // placeholders. Wire click + keyboard-activate inline so the
        // "Open Local Folder…" / "New Cloud Folder…" / "Sign in" rows
        // behave like buttons.
        return React.createElement(
            'div',
            {
                'data-node-id': node.id,
                className: `theia-TreeNode ${PLACEHOLDER_CLASS} ${variantClass} ${clickable ? 'is-clickable' : 'is-static'}`.trim(),
                role: clickable ? 'button' : undefined,
                tabIndex: clickable ? 0 : undefined,
                onClick: clickable
                    ? (event: React.MouseEvent<HTMLElement>) => {
                        event.preventDefault();
                        event.stopPropagation();
                        dispatch();
                    }
                    : undefined,
                onKeyDown: clickable
                    ? (event: React.KeyboardEvent<HTMLElement>) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            event.stopPropagation();
                            dispatch();
                        }
                    }
                    : undefined,
            },
            node.iconClass
                ? React.createElement('span', { key: 'icon', className: iconClass })
                : undefined,
            React.createElement('span', { key: 'label', className: PLACEHOLDER_LABEL }, node.label),
        );
    }
}

function safeDecodeURIComponent(s: string): string {
    try {
        return decodeURIComponent(s);
    } catch {
        return s;
    }
}
