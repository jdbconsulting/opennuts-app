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
 *       3. mounts it in the provider with a fresh UUID root-id,
 *       4. persists the handle in IndexedDB for next session,
 *       5. adds the mount as a Theia workspace root.
 *
 *   - On frontend startup, rehydrates persisted handles (without
 *     prompting for permission yet -- a permission prompt requires a
 *     user gesture, so we wait for the first read/write to ask).
 *
 *   - Adds the "OpenNuts: Forget Local Folder…" command for cleanup.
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

import {
    LocalFileSystemProvider,
    LocalMount,
    localMountRootUri,
} from './local-fs-provider';
import {
    ensureHandlePermission,
    forgetMount,
    listPersistedMounts,
    persistMount,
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
        // Rehydrate persisted mounts without prompting for permissions.
        // The permission prompt requires a user gesture, so the first
        // actual file access (driven by user interaction in Theia, like
        // expanding the folder in the navigator) is where we'd request
        // it. For now we just register the mount; if permission has
        // been revoked the navigator will surface a clear error.
        try {
            const persisted = await listPersistedMounts();
            for (const mount of persisted) {
                this.provider.addMount({
                    id: mount.id,
                    label: mount.label,
                    handle: mount.handle,
                });
            }
            console.info(`[OpenNuts local] rehydrated ${persisted.length} local mount(s)`);
        } catch (err) {
            console.warn('[OpenNuts local] failed to rehydrate persisted mounts', err);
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
        this.provider.addMount(mount);
        try {
            await persistMount({ id, label: handle.name, handle });
        } catch (err) {
            // Persistence is best-effort. The mount still works for
            // this session even if we couldn't write to IndexedDB
            // (incognito mode, quota, etc.).
            console.warn('[OpenNuts local] failed to persist mount', err);
        }

        try {
            await this.workspaceService.addRoot(localMountRootUri(id));
            this.messageService.info(`Mounted "${handle.name}".`);
        } catch (err) {
            this.messageService.error(
                `Mounted "${handle.name}" but could not add it to the workspace: `
                + (err instanceof Error ? err.message : String(err)),
            );
        }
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
        this.provider.removeMount(mount.id);
        try {
            await forgetMount(mount.id);
        } catch (err) {
            console.warn('[OpenNuts local] failed to delete persisted mount', err);
        }
        try {
            const rootUri = localMountRootUri(mount.id);
            const roots = this.workspaceService.tryGetRoots();
            const targetStr = rootUri.toString();
            // ``URI.toString()`` is canonical so a string comparison
            // is safe. We only walk the array once.
            const filtered = roots.filter(r => new URI(r.resource.toString()).toString() !== targetStr);
            if (filtered.length !== roots.length) {
                await this.workspaceService.spliceRoots(0, roots.length, ...filtered.map(r => new URI(r.resource.toString())));
            }
        } catch (err) {
            console.warn('[OpenNuts local] failed to splice workspace root', err);
        }
        this.messageService.info(`Forgot local folder "${mount.label}".`);
    }
}
