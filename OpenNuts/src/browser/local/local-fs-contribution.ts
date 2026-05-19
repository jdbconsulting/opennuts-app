/**
 * LocalFsContribution
 *
 * Surface area:
 *
 *   - Registers the LocalFileSystemProvider against the
 *     ``opennuts-local`` URI scheme on FileService activation.
 *
 *   - Adds the "OpenNuts: Open Local Folder…" command that:
 *       1. asks the browser for a directory handle (showDirectoryPicker),
 *       2. requests readwrite permission,
 *       3. mounts it in the provider with a fresh UUID root-id.
 *     The mount lives only in the provider's in-memory registry; the
 *     explorer pulls from ``provider.listMounts()`` as its source of
 *     truth, so there is no need (and good reason not -- see below)
 *     to thread the URI through ``WorkspaceService.addRoot``.
 *
 *   - On frontend startup, scrubs the workspace state of stale entries
 *     left over from earlier builds that did register local mounts as
 *     workspace roots. Theia's ``WorkspaceData.transformToRelative``
 *     unconditionally rewrites every root URI with ``.withScheme('file')``
 *     before persisting it to the ``.theia-workspace`` file, so an
 *     ``opennuts-local:/<uuid>/`` root saved by a previous session
 *     comes back as ``file:///<uuid>/`` on reload, unresolvable but
 *     still pushed into ``WorkspaceService._roots`` as a synthetic
 *     ``FileStat.dir(path)`` -- which is the "ghost folder" the user
 *     used to see in the BROWSER STORAGE section. Cleanup also clears
 *     the legacy IndexedDB mount cache from even earlier builds.
 *
 *   - Adds the "OpenNuts: Forget Local Folder…" command for in-session
 *     cleanup.
 *
 * The contribution is intentionally feature-flagged: if the browser
 * doesn't expose ``window.showDirectoryPicker`` (Safari, Firefox <111
 * without FSA flag, mobile browsers, etc.) the command is registered
 * but disabled and prints an explanatory error when invoked.
 */

import { inject, injectable } from '@theia/core/shared/inversify';
import {
    Command,
    CommandContribution,
    CommandRegistry,
    MessageService,
} from '@theia/core/lib/common';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import URI from '@theia/core/lib/common/uri';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';

import {
    LocalFileSystemProvider,
    LocalMount,
    OPENNUTS_LOCAL_SCHEME,
} from './local-fs-provider';
import {
    clearPersistedLocalMounts,
    ensureHandlePermission,
} from './local-fs-store';

export const OPEN_LOCAL_FOLDER: Command = {
    id: 'opennuts.local.openFolder',
    label: 'OpenNuts: Open Local Folder…',
};

export const FORGET_LOCAL_FOLDER: Command = {
    id: 'opennuts.local.forgetFolder',
    label: 'OpenNuts: Forget Local Folder…',
};

function isLocalFsApiAvailable(): boolean {
    return typeof (window as any).showDirectoryPicker === 'function';
}

function generateMountId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    // Fallback: time + Math.random. Good enough for non-cryptographic ids.
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

@injectable()
export class LocalFsContribution
    implements FrontendApplicationContribution, CommandContribution {

    @inject(LocalFileSystemProvider)
    protected readonly provider!: LocalFileSystemProvider;

    @inject(WorkspaceService)
    protected readonly workspaceService!: WorkspaceService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(MessageService)
    protected readonly messageService!: MessageService;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(OPEN_LOCAL_FOLDER, {
            isEnabled: () => isLocalFsApiAvailable(),
            execute: () => this.openLocalFolder(),
        });
        commands.registerCommand(FORGET_LOCAL_FOLDER, {
            isEnabled: () => this.provider.listMounts().length > 0,
            execute: () => this.forgetLocalFolderInteractive(),
        });
    }

    async onStart(): Promise<void> {
        // Local folders are session-scoped on purpose: the File System
        // Access API requires a user-gesture-driven permission prompt
        // to access a directory handle, and we can't fire that prompt
        // on app boot. The user re-picks any folder they want via
        // "OpenNuts: Open Local Folder…" on each session.
        //
        // We must wait for ``workspaceService.ready`` before reading
        // ``tryGetRoots()`` -- it returns an empty array until
        // ``doInit`` finishes computing roots from the saved workspace
        // file, and FrontendApplicationContribution.onStart() hooks
        // race with the workspace service's own initialization.
        try {
            await this.workspaceService.ready;
            await this.cleanupStaleWorkspaceRoots();
        } catch (err) {
            console.warn('[OpenNuts local] failed to clean up stale workspace roots', err);
        }
        try {
            await clearPersistedLocalMounts();
        } catch (err) {
            console.warn('[OpenNuts local] failed to clear legacy mount cache', err);
        }
    }

    /**
     * Drop two classes of orphan from the workspace:
     *
     *   1. Any ``opennuts-local://`` root sitting in ``_roots``. On a
     *      fresh session the provider has no mounted handles, so the
     *      root is unresolvable; ``computeRoots`` synthesises a
     *      ``FileStat.dir`` placeholder that the explorer would
     *      otherwise display.
     *
     *   2. Any non-OPFS ``file://`` root that fails ``fileService.exists``.
     *      These are the post-mangle ghosts described in the class
     *      header: an ``opennuts-local:/<uuid>/`` (or
     *      ``opennuts-cloud:/<id>/``) URI that an older build pushed
     *      through ``addRoot`` came back as ``file:///<uuid>/`` because
     *      ``WorkspaceData.transformToRelative`` rewrites every root
     *      with ``.withScheme('file')`` before serialising. They never
     *      resolve in OPFS, so they're safe to drop. We deliberately
     *      keep the OPFS root (``file:///``) and any legitimate OPFS
     *      subfolder the user did open as a workspace folder.
     *
     * If there's nothing to drop -- the common case for a single-root
     * OPFS workspace -- we avoid touching the workspace file (which
     * would otherwise pointlessly upgrade it to an untitled multi-root
     * workspace via ``spliceRoots``'s implicit ``save``).
     */
    private async cleanupStaleWorkspaceRoots(): Promise<void> {
        const workspace = this.workspaceService.workspace;
        if (!workspace || workspace.isDirectory) {
            // Single-root workspace: ``_roots`` reflects ``_workspace``
            // directly, no persisted multi-root file to scrub.
            return;
        }
        const roots = this.workspaceService.tryGetRoots();
        const opfsRootStr = new URI('file:///').toString();
        const keep: URI[] = [];
        for (const root of roots) {
            const uri = new URI(root.resource.toString());
            if (uri.scheme === OPENNUTS_LOCAL_SCHEME) {
                continue;
            }
            if (uri.scheme === 'file' && uri.toString() !== opfsRootStr) {
                let resolves = false;
                try {
                    resolves = await this.fileService.exists(uri);
                } catch {
                    resolves = false;
                }
                if (!resolves) {
                    continue;
                }
            }
            keep.push(uri);
        }
        if (keep.length !== roots.length) {
            await this.workspaceService.spliceRoots(0, roots.length, ...keep);
        }
    }

    private async openLocalFolder(): Promise<void> {
        if (!isLocalFsApiAvailable()) {
            this.messageService.error(
                'Your browser does not support the File System Access API. '
                + 'OpenNuts can still run, but local-disk folders require Chrome, Edge, or another Chromium-based browser.',
            );
            return;
        }
        let handle: FileSystemDirectoryHandle;
        try {
            handle = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
        } catch (err) {
            // The user pressing "cancel" throws AbortError; that's fine.
            if (err instanceof DOMException && err.name === 'AbortError') {
                return;
            }
            this.messageService.error(
                `Could not open folder: ${err instanceof Error ? err.message : String(err)}`,
            );
            return;
        }

        const granted = await ensureHandlePermission(handle, 'readwrite');
        if (!granted) {
            this.messageService.warn(
                `Read/write permission was not granted for "${handle.name}". The folder was not mounted.`,
            );
            return;
        }

        const id = generateMountId();
        const mount: LocalMount = { id, label: handle.name, handle };
        // Source of truth for the LOCAL FOLDERS section is the
        // provider's in-memory mount map; the explorer model
        // subscribes to ``onDidChangeMounts`` and rebuilds the tree
        // when ``addMount`` fires. We deliberately do NOT call
        // ``workspaceService.addRoot`` here -- Theia's workspace file
        // serialisation rewrites every URI to ``file://`` (see
        // ``WorkspaceData.transformToRelative``), which would re-emerge
        // as a ghost ``file:///<uuid>/`` row in BROWSER STORAGE on the
        // next reload. Session-scoped mounts don't need workspace
        // persistence anyway.
        this.provider.addMount(mount);
        this.messageService.info(`Mounted "${handle.name}".`);
    }

    private async forgetLocalFolderInteractive(): Promise<void> {
        const mounts = this.provider.listMounts();
        if (mounts.length === 0) {
            this.messageService.info('No local folders are mounted.');
            return;
        }
        // Simple disambiguation: if there is exactly one mount, forget
        // it; otherwise prompt the user to type the label. A nicer
        // quick-pick UI is a future refinement.
        let target: LocalMount;
        if (mounts.length === 1) {
            target = mounts[0];
        } else {
            const labels = mounts.map((m, i) => `${i + 1}. ${m.label}`).join('\n');
            const choice = window.prompt(
                `Which local folder do you want to forget?\n${labels}\n\nEnter the number:`,
            );
            const idx = Number(choice) - 1;
            if (!Number.isFinite(idx) || idx < 0 || idx >= mounts.length) {
                return;
            }
            target = mounts[idx];
        }
        await this.forgetMount(target);
    }

    private async forgetMount(mount: LocalMount): Promise<void> {
        // No workspace-root bookkeeping mirrors ``openLocalFolder``:
        // the LOCAL FOLDERS section is driven entirely by the
        // provider's mount map, so dropping the mount is sufficient
        // and the explorer rebuilds via ``onDidChangeMounts``.
        this.provider.removeMount(mount.id);
        this.messageService.info(`Forgot local folder "${mount.label}".`);
    }
}
