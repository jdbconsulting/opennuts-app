/**
 * Tree-node types for the OpenNuts explorer.
 *
 * The standard Theia file navigator builds a flat tree of
 * ``WorkspaceRootNode``s under a single hidden ``WorkspaceNode``. Our
 * fork inserts an extra level of grouping so the three OpenNuts file
 * "sources" -- in-browser OPFS storage, locally-mounted disk folders,
 * and cloud projects -- are visually segregated:
 *
 *   ExplorerRootNode               (hidden, top of tree)
 *   ├── ExplorerSectionNode        BROWSER STORAGE
 *   │   └── WorkspaceRootNode      file:///… (OPFS-backed)
 *   ├── ExplorerSectionNode        LOCAL FOLDERS
 *   │   ├── WorkspaceRootNode      opennuts-local:/<id1>/
 *   │   ├── WorkspaceRootNode      opennuts-local:/<id2>/
 *   │   └── ExplorerPlaceholderNode  "+ Open Local Folder…"
 *   └── ExplorerSectionNode        CLOUD STORAGE
 *       └── (anonymous)
 *           └── ExplorerPlaceholderNode  "Sign in to view cloud projects"
 *       └── (authenticated)
 *           ├── WorkspaceRootNode  opennuts-cloud:/<projectId>/
 *           └── ExplorerPlaceholderNode  "+ New Cloud Project…"
 *
 * The section and placeholder nodes are synthesized in
 * ``OpenNutsExplorerModel.createRoot`` -- nothing on disk maps to
 * them. ``OpenNutsExplorerTree.resolveChildren`` short-circuits to
 * ``parent.children`` when it sees them so we don't try to readdir a
 * non-existent URI.
 */

import { CompositeTreeNode, ExpandableTreeNode, SelectableTreeNode, TreeNode } from '@theia/core/lib/browser';
import { WorkspaceNode } from '@theia/navigator/lib/browser/navigator-tree';

/**
 * The three buckets shown in the explorer. The string values are also
 * used as DOM ``data-section`` attributes for CSS targeting and as
 * the stable part of the section nodes' tree ids.
 */
export type ExplorerSectionId = 'browser' | 'local' | 'cloud';

/** Hidden top-level node. Holds the three section children. */
export interface ExplorerRootNode extends CompositeTreeNode, SelectableTreeNode {
    children: ExplorerSectionNode[];
}

export namespace ExplorerRootNode {
    export const ID = 'OpenNutsExplorerRoot';

    export function is(node: TreeNode | undefined): node is ExplorerRootNode {
        return CompositeTreeNode.is(node) && node.id === ID;
    }

    export function create(): ExplorerRootNode {
        return {
            id: ID,
            name: ID,
            parent: undefined,
            children: [],
            visible: false,
            selected: false,
        };
    }
}

/**
 * One of the three section headers. Children are a mix of
 * ``WorkspaceRootNode``s (real file-tree roots) and
 * ``ExplorerPlaceholderNode``s (call-to-action / status rows).
 */
export interface ExplorerSectionNode extends CompositeTreeNode, SelectableTreeNode, ExpandableTreeNode {
    /** One of the three buckets. */
    section: ExplorerSectionId;
    /** Uppercase label displayed in the header. */
    label: string;
    /** codicon class (without the ``codicon-`` prefix) used in the header. */
    iconClass: string;
    /**
     * Widened from ``readonly TreeNode[]`` so the model can incrementally
     * push child workspace roots / placeholders during ``createRoot``.
     */
    children: TreeNode[];
}

export namespace ExplorerSectionNode {
    export const PREFIX = 'OpenNutsExplorerSection:';

    export function is(node: TreeNode | undefined): node is ExplorerSectionNode {
        return CompositeTreeNode.is(node) && typeof (node as ExplorerSectionNode).section === 'string'
            && node.id.startsWith(PREFIX);
    }

    export function create(args: {
        section: ExplorerSectionId;
        label: string;
        iconClass: string;
        expanded: boolean;
        parent: ExplorerRootNode;
    }): ExplorerSectionNode {
        return {
            id: PREFIX + args.section,
            name: args.label,
            section: args.section,
            label: args.label,
            iconClass: args.iconClass,
            parent: args.parent,
            children: [],
            visible: true,
            selected: false,
            expanded: args.expanded,
        };
    }
}

/**
 * Non-file leaf used for status text and inline call-to-action rows
 * ("Sign in", "Open Local Folder…", "New Cloud Project…").
 *
 * Clicking a placeholder dispatches the configured ``commandId`` via
 * the widget's ``CommandService``; if no command is configured the
 * row is purely informational (e.g. "loading cloud projects…").
 */
export interface ExplorerPlaceholderNode extends SelectableTreeNode {
    /** Free-form text shown as the row label. */
    label: string;
    /** Optional codicon class to render as a left-icon. */
    iconClass?: string;
    /** Command id to dispatch on click/enter. */
    commandId?: string;
    /** Optional CSS modifier class (``--cta``, ``--info``, ``--error``). */
    variant?: 'cta' | 'info' | 'error';
}

export namespace ExplorerPlaceholderNode {
    export const PREFIX = 'OpenNutsExplorerPlaceholder:';

    export function is(node: TreeNode | undefined): node is ExplorerPlaceholderNode {
        return !!node && typeof node.id === 'string' && node.id.startsWith(PREFIX);
    }

    export function create(args: {
        /** Stable id suffix; combined with the section so siblings don't collide. */
        idSuffix: string;
        label: string;
        iconClass?: string;
        commandId?: string;
        variant?: ExplorerPlaceholderNode['variant'];
        parent: ExplorerSectionNode;
    }): ExplorerPlaceholderNode {
        return {
            id: `${PREFIX}${args.parent.section}:${args.idSuffix}`,
            name: args.label,
            label: args.label,
            iconClass: args.iconClass,
            commandId: args.commandId,
            variant: args.variant,
            parent: args.parent,
            visible: true,
            selected: false,
        };
    }
}

/**
 * True for any of our synthetic nodes (root, section, placeholder).
 * Used by the tree to short-circuit ``readdir``-style child resolution
 * and skip non-applicable behaviour like drag-and-drop targeting.
 */
export function isSyntheticExplorerNode(node: TreeNode | undefined): boolean {
    return ExplorerRootNode.is(node)
        || ExplorerSectionNode.is(node)
        || ExplorerPlaceholderNode.is(node);
}

/**
 * Re-export of the upstream type to keep import sites localised --
 * model + tree both produce these for section children.
 */
export { WorkspaceNode };
