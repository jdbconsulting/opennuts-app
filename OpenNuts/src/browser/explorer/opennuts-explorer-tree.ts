/**
 * Custom tree class for the OpenNuts explorer.
 *
 * Mostly inherits ``FileNavigatorTree`` behaviour (file listing,
 * filtering, compression). The only departures from the upstream
 * tree are:
 *
 *   1. ``resolveChildren`` short-circuits for our three synthetic
 *      node types -- root, section, placeholder. Sections own their
 *      children directly; the underlying ``FileTree.resolveChildren``
 *      would try to ``readdir`` a fake URI and throw ENOPRO.
 *
 *   2. ``toNodeId`` -- and the matching ``findOpenNutsWorkspaceRoot``
 *      helper -- override the upstream id scheme so it works with
 *      our section-parented roots. Upstream's
 *      ``WorkspaceRootNode.find`` only recognises a root whose
 *      *direct* parent is a ``WorkspaceNode``; our roots sit under
 *      an ``ExplorerSectionNode``, so the upstream walk fails and
 *      every child node would be keyed by the bare ``uri.path``
 *      (no scheme/root prefix). That breaks
 *      ``FileTreeModel.getAffectedNodes`` (and therefore tree
 *      refresh on file changes) because the model looks nodes up
 *      via ``createId(root, uri)``. Detect our roots ourselves and
 *      compose the same ``<root.id>:<uri.path>`` id upstream uses.
 *
 * Everything else (filter wiring, compression toggle, decorator
 * support) is inherited unchanged so the upstream
 * ``FileNavigatorDecoratorService`` and friends keep working.
 */

import { injectable } from '@theia/core/shared/inversify';
import { CompositeTreeNode, TreeNode } from '@theia/core/lib/browser';
import { DirNode } from '@theia/filesystem/lib/browser/file-tree';
import URI from '@theia/core/lib/common/uri';
import { FileNavigatorTree, WorkspaceRootNode } from '@theia/navigator/lib/browser/navigator-tree';

import {
    ExplorerPlaceholderNode,
    ExplorerRootNode,
    ExplorerSectionNode,
} from './explorer-nodes';

@injectable()
export class OpenNutsExplorerTree extends FileNavigatorTree {

    override async resolveChildren(parent: CompositeTreeNode): Promise<TreeNode[]> {
        if (ExplorerRootNode.is(parent) || ExplorerSectionNode.is(parent)) {
            // Synthetic composites own their children list outright;
            // there is no underlying directory to read.
            return parent.children.slice();
        }
        if (ExplorerPlaceholderNode.is(parent as TreeNode)) {
            // Defensive: placeholders are leaves, but the type system
            // can't always prove it at this call-site.
            return [];
        }
        return super.resolveChildren(parent);
    }

    override toNodeId(uri: URI, parent: CompositeTreeNode): string {
        // Upstream first: handles the (theoretical) case of a
        // standard WorkspaceNode-rooted subtree, if anything ever
        // produces one in our container.
        const upstreamRoot = WorkspaceRootNode.find(parent);
        if (upstreamRoot) {
            return this.createId(upstreamRoot, uri);
        }
        // Our case: any DirNode whose direct parent is a section is
        // the "workspace root" for that subtree. Use the same
        // ``<root.id>:<uri.path>`` composition the upstream model
        // expects so ``OpenNutsExplorerModel.getNodesByUri`` (and
        // therefore on-change refreshes) can find the resulting
        // nodes by URI.
        const opennutsRoot = findOpenNutsWorkspaceRoot(parent);
        if (opennutsRoot) {
            return this.createId(opennutsRoot as unknown as WorkspaceRootNode, uri);
        }
        return super.toNodeId(uri, parent);
    }
}

/**
 * Walk up the parent chain to find the first node that looks like
 * one of our explorer "workspace roots" -- a ``DirNode`` whose
 * direct parent is an ``ExplorerSectionNode``. Returns ``undefined``
 * when called on synthetic levels (root / section / placeholder)
 * because those don't sit under any file-system root.
 */
export function findOpenNutsWorkspaceRoot(node: TreeNode | undefined): TreeNode | undefined {
    let current: TreeNode | undefined = node;
    while (current) {
        if (DirNode.is(current) && current.parent && ExplorerSectionNode.is(current.parent as TreeNode)) {
            return current;
        }
        current = current.parent ?? undefined;
    }
    return undefined;
}
