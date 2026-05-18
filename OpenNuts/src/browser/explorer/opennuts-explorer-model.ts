/**
 * OpenNutsExplorerModel
 *
 * Drop-in replacement for ``FileNavigatorModel`` that organises the
 * tree into three named sections (browser / local / cloud) instead
 * of a single flat ``WorkspaceNode``.
 *
 * Sources of change that retrigger a root rebuild:
 *
 *   - ``workspaceService.onWorkspaceChanged``  -- standard Theia event
 *     fired when ``addRoot`` / ``spliceRoots`` / open-workspace etc.
 *     mutates ``WorkspaceService.roots``. Feeds the BROWSER STORAGE
 *     section.
 *
 *   - ``localProvider.onDidChangeMounts``  -- our own event fired when
 *     ``addMount`` / ``removeMount`` runs. Feeds LOCAL FOLDERS.
 *
 *   - ``authService.onDidChangeState``  -- toggles the CLOUD STORAGE
 *     section between the "sign in" placeholder and the live project
 *     list. On transition to authenticated we kick off a project
 *     fetch; further refreshes happen on demand (the
 *     ``opennuts.cloud.refreshProjects`` command).
 *
 * The model is intentionally tolerant of partial failure: if a cloud
 * fetch errors we surface the error as a placeholder row inside the
 * cloud section instead of failing the whole tree.
 */

import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ExpandableTreeNode, TreeNode } from '@theia/core/lib/browser';
import URI from '@theia/core/lib/common/uri';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { FileNavigatorModel } from '@theia/navigator/lib/browser/navigator-model';

import { AuthService, AuthState } from '../auth/auth-service';
import { LocalFileSystemProvider, localMountRootUri } from '../local/local-fs-provider';
import { CloudFileSystemProvider, cloudProjectRootUri } from '../cloud/cloud-fs-provider';
import { CloudApiError, ProjectMetadata } from '../cloud/cloud-api-client';
import { OPEN_LOCAL_FOLDER } from '../local/local-fs-contribution';
import { NEW_CLOUD_PROJECT } from '../cloud/cloud-fs-contribution';
import { AUTH_SIGN_IN } from '../auth/auth-status-bar-contribution';

import {
    ExplorerPlaceholderNode,
    ExplorerRootNode,
    ExplorerSectionNode,
    ExplorerSectionId,
} from './explorer-nodes';
import { OpenNutsExplorerTree } from './opennuts-explorer-tree';

@injectable()
export class OpenNutsExplorerModel extends FileNavigatorModel {

    // Re-declared so we get the *concrete* explorer tree type. The
    // base class's @inject(FileNavigatorTree) binds against the
    // abstract base; our DI container rebinds it to OpenNutsExplorerTree.
    protected override readonly tree!: OpenNutsExplorerTree;

    @inject(LocalFileSystemProvider)
    protected readonly localProvider!: LocalFileSystemProvider;

    @inject(CloudFileSystemProvider)
    protected readonly cloudProvider!: CloudFileSystemProvider;

    @inject(AuthService)
    protected readonly authService!: AuthService;

    /**
     * Cached project list. Cleared on sign-out, refilled on sign-in
     * via ``refreshCloudProjects``. The model exposes a public
     * accessor so the widget can pretty-print project names without
     * round-tripping the server.
     */
    private cloudProjects: ProjectMetadata[] = [];
    private cloudFetchError: string | undefined;
    private cloudFetching = false;

    /** Map id -> name; used by the widget's ``toNodeName`` override. */
    getCloudProjectName(projectId: string): string | undefined {
        return this.cloudProjects.find(p => p.id === projectId)?.name;
    }

    /** Used by the widget to pretty-print local mount roots. */
    getLocalMountLabel(mountId: string): string | undefined {
        return this.localProvider.listMounts().find(m => m.id === mountId)?.label;
    }

    @postConstruct()
    protected override init(): void {
        super.init();
        this.toDispose.push(this.localProvider.onDidChangeMounts(() => this.scheduleUpdate()));
        this.toDispose.push(this.authService.onDidChangeState(state => this.onAuthChanged(state)));
        // Kick off an initial cloud fetch if the user is already
        // authenticated at boot (AuthService rehydrates synchronously
        // from localStorage so this is the common case on reload).
        if (this.authService.state.kind === 'authenticated') {
            void this.refreshCloudProjects();
        }
    }

    /**
     * Coalesce rapid-fire change events (e.g. addRoot + onWorkspaceChanged
     * fired back-to-back) into a single tree rebuild.
     */
    private pendingUpdate?: ReturnType<typeof setTimeout>;
    private scheduleUpdate(): void {
        if (this.pendingUpdate) {
            return;
        }
        this.pendingUpdate = setTimeout(() => {
            this.pendingUpdate = undefined;
            void this.updateRoot();
        }, 0);
    }

    protected async onAuthChanged(state: AuthState): Promise<void> {
        if (state.kind === 'authenticated') {
            await this.refreshCloudProjects();
        } else {
            this.cloudProjects = [];
            this.cloudFetchError = undefined;
        }
        this.scheduleUpdate();
    }

    /**
     * Force-refresh the cloud project list. Public so the
     * "Refresh cloud projects" command (and the placeholder row's
     * click handler) can call into it.
     */
    async refreshCloudProjects(): Promise<void> {
        if (this.cloudFetching) {
            return;
        }
        this.cloudFetching = true;
        this.cloudFetchError = undefined;
        // Show an in-flight state right away so the section gets a
        // "loading…" placeholder rather than the stale list.
        this.scheduleUpdate();
        try {
            this.cloudProjects = await this.cloudProvider.listProjects();
        } catch (err) {
            this.cloudProjects = [];
            this.cloudFetchError = err instanceof CloudApiError
                ? `${err.message}`
                : (err instanceof Error ? err.message : String(err));
            console.warn('[OpenNuts explorer] failed to list cloud projects', err);
        } finally {
            this.cloudFetching = false;
            this.scheduleUpdate();
        }
    }

    // ---- Root construction --------------------------------------------

    protected override async updateRoot(): Promise<void> {
        this.root = await this.createRoot();
    }

    protected override async createRoot(): Promise<TreeNode | undefined> {
        // ``initializeRoot`` (called from the base class's
        // ``@postConstruct``) waits for ``applicationState.reachedState
        // ('initialized_layout')`` before calling us the first time, so
        // ``workspaceService.roots`` is guaranteed to be settled here.
        const root = ExplorerRootNode.create();

        const browser = this.makeSection(root, 'browser', 'BROWSER STORAGE', 'codicon-database');
        const local   = this.makeSection(root, 'local',   'LOCAL FOLDERS',    'codicon-folder-opened');
        const cloud   = this.makeSection(root, 'cloud',   'CLOUD STORAGE',    'codicon-cloud');
        root.children = [browser, local, cloud];

        await Promise.all([
            this.populateBrowserSection(browser),
            this.populateLocalSection(local),
            this.populateCloudSection(cloud),
        ]);

        return root;
    }

    private makeSection(
        parent: ExplorerRootNode,
        section: ExplorerSectionId,
        label: string,
        iconClass: string,
    ): ExplorerSectionNode {
        // Preserve the user's expansion choice across rebuilds by
        // peeking at the previous root if one exists.
        const previous = this.findPreviousSection(section);
        const expanded = previous ? !!previous.expanded : true;
        return ExplorerSectionNode.create({ section, label, iconClass, expanded, parent });
    }

    private findPreviousSection(section: ExplorerSectionId): ExplorerSectionNode | undefined {
        const root = this.root;
        if (!ExplorerRootNode.is(root)) {
            return undefined;
        }
        return root.children.find(c => c.section === section);
    }

    // ---- BROWSER STORAGE section --------------------------------------

    private async populateBrowserSection(section: ExplorerSectionNode): Promise<void> {
        // Always show the OPFS root. Theia's browser-only target binds
        // ``file://`` to the OPFS provider; the root at ``file:///``
        // contains every file the user has ever created through the
        // IDE. We expose it eagerly so files exist *before* the user
        // does any explicit "Open Folder" gesture -- the standard
        // Theia behaviour of refusing to show anything until a
        // workspace is opened is a poor fit for a browser-IDE where
        // the browser itself *is* the persistence layer.
        const opfsRootUri = new URI('file:///');
        const opfsStat = FileStat.dir(opfsRootUri);
        const opfsNode = await this.tree.createWorkspaceRoot(opfsStat, section as unknown as Parameters<typeof this.tree.createWorkspaceRoot>[1]);
        section.children.push(opfsNode);

        // If the user has explicitly opened a workspace (multi-root
        // workspace via .code-workspace, or a subfolder of OPFS), list
        // those *in addition* to the OPFS root. We dedupe against the
        // OPFS root so we don't list the same URI twice when the
        // workspace itself points at ``file:///``.
        const roots = await this.workspaceService.roots;
        for (const stat of roots) {
            if (stat.resource.scheme !== 'file') {
                continue;
            }
            if (stat.resource.toString() === opfsRootUri.toString()) {
                continue;
            }
            const node = await this.tree.createWorkspaceRoot(stat, section as unknown as Parameters<typeof this.tree.createWorkspaceRoot>[1]);
            section.children.push(node);
        }
    }

    // ---- LOCAL FOLDERS section ----------------------------------------

    private async populateLocalSection(section: ExplorerSectionNode): Promise<void> {
        const mounts = this.localProvider.listMounts();
        for (const mount of mounts) {
            const uri = localMountRootUri(mount.id);
            const stat = FileStat.dir(uri);
            const node = await this.tree.createWorkspaceRoot(stat, section as unknown as Parameters<typeof this.tree.createWorkspaceRoot>[1]);
            section.children.push(node);
        }
        section.children.push(ExplorerPlaceholderNode.create({
            idSuffix: 'open',
            label: mounts.length === 0
                ? 'Open a folder from your computer…'
                : 'Open another folder from your computer…',
            iconClass: 'codicon-add',
            commandId: OPEN_LOCAL_FOLDER.id,
            variant: 'cta',
            parent: section,
        }));
    }

    // ---- CLOUD STORAGE section ----------------------------------------

    private async populateCloudSection(section: ExplorerSectionNode): Promise<void> {
        const state = this.authService.state;
        if (state.kind !== 'authenticated') {
            section.children.push(ExplorerPlaceholderNode.create({
                idSuffix: 'signin',
                label: state.kind === 'loading'
                    ? 'Connecting to Auth0…'
                    : 'Sign in to access cloud storage',
                iconClass: state.kind === 'loading' ? 'codicon-loading' : 'codicon-sign-in',
                commandId: state.kind === 'loading' ? undefined : AUTH_SIGN_IN.id,
                variant: 'cta',
                parent: section,
            }));
            return;
        }

        if (this.cloudFetching && this.cloudProjects.length === 0) {
            section.children.push(ExplorerPlaceholderNode.create({
                idSuffix: 'loading',
                label: 'Loading cloud projects…',
                iconClass: 'codicon-loading',
                variant: 'info',
                parent: section,
            }));
            return;
        }

        if (this.cloudFetchError) {
            section.children.push(ExplorerPlaceholderNode.create({
                idSuffix: 'error',
                label: `Failed to list projects: ${this.cloudFetchError}`,
                iconClass: 'codicon-error',
                variant: 'error',
                parent: section,
            }));
            section.children.push(ExplorerPlaceholderNode.create({
                idSuffix: 'retry',
                label: 'Retry',
                iconClass: 'codicon-refresh',
                commandId: 'opennuts.cloud.refreshProjects',
                variant: 'cta',
                parent: section,
            }));
            return;
        }

        for (const project of this.cloudProjects) {
            const uri = cloudProjectRootUri(project.id);
            const stat = FileStat.dir(uri);
            const node = await this.tree.createWorkspaceRoot(stat, section as unknown as Parameters<typeof this.tree.createWorkspaceRoot>[1]);
            section.children.push(node);
        }

        section.children.push(ExplorerPlaceholderNode.create({
            idSuffix: 'new',
            label: 'New cloud folder…',
            iconClass: 'codicon-add',
            commandId: NEW_CLOUD_PROJECT.id,
            variant: 'cta',
            parent: section,
        }));
    }

    // ---- Overrides for upstream WorkspaceNode/WorkspaceRootNode assumptions

    /**
     * The base ``getNodesByUri`` iterates ``WorkspaceNode.children``
     * assuming a single top-level ``WorkspaceNode``. We have three
     * sections instead, so we walk each section's children
     * individually.
     *
     * The id scheme has to match what ``OpenNutsExplorerTree.toNodeId``
     * produces -- ``<root.id>:<uri.path>`` -- so file-change refreshes
     * (which call this via ``FileTreeModel.getAffectedNodes``) find
     * the parent directory and re-list it.
     */
    override *getNodesByUri(uri: URI): IterableIterator<TreeNode> {
        const root = this.root;
        if (!ExplorerRootNode.is(root)) {
            return;
        }
        for (const section of root.children) {
            for (const child of section.children) {
                if (ExplorerPlaceholderNode.is(child)) {
                    continue;
                }
                // Skip roots whose scheme can't possibly own ``uri``.
                // Avoids spurious lookups (and the risk of false
                // matches if two roots share a path prefix on
                // different schemes).
                const childUri = (child as { uri?: URI }).uri;
                if (childUri && childUri.scheme !== uri.scheme) {
                    continue;
                }
                // Upstream ``createId`` expects a WorkspaceRootNode;
                // our section-parented roots have the same DirNode
                // shape so the structural cast is safe even when
                // ``WorkspaceRootNode.is`` would return false.
                const id = this.tree.createId(child as Parameters<typeof this.tree.createId>[0], uri);
                const node = this.getNode(id);
                if (node) {
                    yield node;
                }
            }
        }
    }

    /**
     * Block moves whose source is a section-level (root-like) node.
     * The upstream check uses ``WorkspaceRootNode.is`` which requires
     * a ``WorkspaceNode`` parent -- our roots are parented by an
     * ``ExplorerSectionNode`` so we re-implement the guard here.
     */
    override async move(source: TreeNode, target: TreeNode): Promise<URI | undefined> {
        if (source.parent && ExplorerSectionNode.is(source.parent)) {
            return undefined;
        }
        return super.move(source, target);
    }

    /**
     * The base ``revealFile`` recurses until it hits a
     * ``WorkspaceRootNode``. Our roots are parented by a section so
     * that stop-condition never fires; we mirror the upstream
     * algorithm but stop at any direct child of an
     * ``ExplorerSectionNode`` instead.
     */
    override async revealFile(uri: URI): Promise<TreeNode | undefined> {
        if (!uri.path.isAbsolute) {
            return undefined;
        }
        let node = this.getNodeClosestToRootByUri(uri);
        if (node && ExplorerSectionNode.is(node.parent as TreeNode)) {
            if (ExpandableTreeNode.is(node)) {
                if (!node.expanded) {
                    node = await this.expandNode(node);
                }
                return node;
            }
            return undefined;
        }
        if (uri.path.isRoot) {
            return undefined;
        }
        if (await this.revealFile(uri.parent)) {
            if (node === undefined) {
                node = this.getNodeClosestToRootByUri(uri);
            }
            if (ExpandableTreeNode.is(node) && !node.expanded) {
                node = await this.expandNode(node);
            }
            return node;
        }
        return undefined;
    }

    // Make ``getNodeClosestToRootByUri`` reachable via super; it's
    // protected on the base. (Used by our revealFile override above.)
    protected override getNodeClosestToRootByUri(uri: URI): TreeNode | undefined {
        return super.getNodeClosestToRootByUri(uri);
    }
}

// Re-export so the widget can poke at section-typed selections.
export { ExplorerPlaceholderNode, ExplorerRootNode, ExplorerSectionNode } from './explorer-nodes';
