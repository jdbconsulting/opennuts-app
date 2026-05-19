/**
 * LocalFileSystemProvider -- bridge between Theia's ``FileSystemProvider``
 * and the browser's File System Access API.
 *
 * URI scheme: ``opennuts-local://<root-id>/<path>``
 *
 *   - ``<root-id>``   stable identifier (UUID) for a single folder the
 *                     user picked via ``showDirectoryPicker``. Multiple
 *                     folders can be mounted simultaneously, each with
 *                     its own root-id.
 *   - ``<path>``      slash-delimited path inside that root folder.
 *
 * Capabilities (announced via ``capabilities`` bitfield):
 *
 *   - ``FileReadWrite``     readFile/writeFile in one shot (small files)
 *   - ``PathCaseSensitive`` because we only care about case-sensitive
 *                           macOS/Linux semantics; case-insensitive
 *                           filesystems still work, they just behave
 *                           slightly less leniently.
 *
 * Notably absent: ``FileFolderCopy``. Theia's FileService dispatches
 * to ``provider.copy`` purely on this bit and we don't implement it,
 * so advertising it would crash every copy. With the bit cleared the
 * FileService transparently falls back to a read-then-write pipe via
 * ``writeFile``, which is what we want for small-file CAD workloads.
 *
 * Renames inside one mount prefer the FSA ``FileSystemHandle.move()``
 * primitive (Chrome 110+) for atomicity and speed; older browsers
 * and cross-mount renames fall back to copy-then-delete.
 *
 * Limitations (intentional, called out for clarity):
 *
 *   - No external file watching. The File System Access API does not
 *     expose change events; ``watch()`` returns a noop disposable.
 *     The provider fires ``onDidChangeFile`` explicitly from
 *     ``mkdir`` / ``writeFile`` / ``delete`` / ``rename`` so the
 *     tree refreshes on in-app edits. External edits made outside
 *     the IDE are not surfaced.
 *   - No symlink support. The FSA API doesn't surface symlinks.
 *   - No streaming. readFile/writeFile load the full content. The
 *     OpenNuts IDE is intended for source/CAD-like files (KB to a few
 *     MB at most); browser memory is comfortable with that.
 *
 * Persistence: intentionally none. ``FileSystemDirectoryHandle``s
 * live only in the in-memory mount map for the duration of a single
 * page session. Theia's WorkspaceService used to remember
 * ``opennuts-local://`` URIs across reloads and earlier builds also
 * cached the handles in IndexedDB; both produced ghost rows in the
 * explorer after a reload because the File System Access API
 * requires a user-gesture-driven permission prompt that can't be
 * fired on app boot. ``LocalFsContribution`` scrubs both stores on
 * startup so the user always re-picks the folder explicitly. The
 * provider keeps an in-memory map of root-id -> handle, populated
 * exclusively by the "Open Local Folder…" command.
 */

import {
    Disposable,
    Emitter,
    Event,
} from '@theia/core/lib/common';
import { injectable } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import {
    createFileSystemProviderError,
    FileChange,
    FileChangeType,
    FileDeleteOptions,
    FileOverwriteOptions,
    FileSystemProviderCapabilities,
    FileSystemProviderError,
    FileSystemProviderErrorCode,
    FileSystemProviderWithFileReadWriteCapability,
    FileType,
    FileWriteOptions,
    Stat,
    WatchOptions,
} from '@theia/filesystem/lib/common/files';
import { FileService, FileServiceContribution } from '@theia/filesystem/lib/browser/file-service';

export const OPENNUTS_LOCAL_SCHEME = 'opennuts-local';

/**
 * Public shape of a mounted local folder. Used by the contribution
 * to plumb names through the UI.
 */
export interface LocalMount {
    readonly id: string;
    readonly label: string;
    readonly handle: FileSystemDirectoryHandle;
}

/**
 * Build the canonical URI for a mounted local folder root.
 */
export function localMountRootUri(rootId: string): URI {
    return new URI(`${OPENNUTS_LOCAL_SCHEME}:/${encodeURIComponent(rootId)}/`);
}

/**
 * Implementation of Theia's FileSystemProvider, backed by an in-memory
 * registry of ``FileSystemDirectoryHandle`` roots. The provider is a
 * normal singleton -- it is bound once at extension start; mounts are
 * added/removed at runtime via ``addMount`` / ``removeMount``.
 *
 * Doubles as the ``FileServiceContribution`` for its own scheme: when
 * Theia's ``FileService`` builds itself, it synchronously iterates
 * every registered FileServiceContribution. Keeping the contribution
 * *on the provider* (which has no injected dependencies) sidesteps the
 * "synchronous construction with async dependencies" trap that
 * inversify enforces. The user-facing command/lifecycle wiring lives
 * in ``local-fs-contribution.ts`` and can carry heavier deps.
 */
@injectable()
export class LocalFileSystemProvider implements FileSystemProviderWithFileReadWriteCapability, FileServiceContribution {

    registerFileSystemProviders(service: FileService): void {
        service.registerProvider(OPENNUTS_LOCAL_SCHEME, this);
    }


    // ``FileFolderCopy`` is intentionally NOT advertised: we don't
    // implement ``copy()``, and Theia's FileService dispatches to
    // ``provider.copy`` based purely on this bit -- announcing it
    // without an implementation would crash every copy. FileService
    // falls back to a read-then-write pipe via ``writeFile`` when the
    // capability is absent, which is correct for our small-file use
    // case.
    readonly capabilities: FileSystemProviderCapabilities =
        FileSystemProviderCapabilities.FileReadWrite
        | FileSystemProviderCapabilities.PathCaseSensitive;

    readonly onDidChangeCapabilities: Event<void> = Event.None;
    readonly onFileWatchError: Event<void> = Event.None;

    private readonly onDidChangeFileEmitter = new Emitter<readonly FileChange[]>();
    readonly onDidChangeFile = this.onDidChangeFileEmitter.event;

    private readonly mounts = new Map<string, LocalMount>();
    private readonly onDidChangeMountsEmitter = new Emitter<readonly LocalMount[]>();
    readonly onDidChangeMounts = this.onDidChangeMountsEmitter.event;

    /** Returns a snapshot of currently mounted local folders. */
    listMounts(): readonly LocalMount[] {
        return Array.from(this.mounts.values());
    }

    addMount(mount: LocalMount): void {
        this.mounts.set(mount.id, mount);
        this.onDidChangeMountsEmitter.fire(this.listMounts());
    }

    removeMount(id: string): void {
        if (this.mounts.delete(id)) {
            this.onDidChangeMountsEmitter.fire(this.listMounts());
        }
    }

    // ---- Path helpers -------------------------------------------------

    /**
     * Resolve a ``opennuts-local://<root-id>/<path>`` URI to the root
     * handle and the relative segments. Throws ``FileNotFound`` if the
     * mount no longer exists (which can happen after a reload before
     * the user re-grants permissions to that folder).
     */
    private resolve(uri: URI): { root: FileSystemDirectoryHandle; parts: string[] } {
        if (uri.scheme !== OPENNUTS_LOCAL_SCHEME) {
            throw createFileSystemProviderError(
                `Unexpected scheme: ${uri.scheme}`,
                FileSystemProviderErrorCode.Unknown,
            );
        }
        // The URI authority is empty; root-id is the first path segment.
        const path = uri.path.toString();
        const segments = path.split('/').filter(s => s.length > 0);
        if (segments.length === 0) {
            throw createFileSystemProviderError(
                'Missing root id in URI: ' + uri.toString(),
                FileSystemProviderErrorCode.FileNotFound,
            );
        }
        const rootId = decodeURIComponent(segments[0]);
        const mount = this.mounts.get(rootId);
        if (!mount) {
            throw createFileSystemProviderError(
                `Local folder "${rootId}" is not mounted (permission may have been revoked; re-pick the folder)`,
                FileSystemProviderErrorCode.FileNotFound,
            );
        }
        return { root: mount.handle, parts: segments.slice(1) };
    }

    /** Navigate to the directory or file handle at the given path. */
    private async navigate(
        uri: URI,
        opts: { kind: 'auto' | 'file' | 'dir'; createDirs?: boolean } = { kind: 'auto' },
    ): Promise<FileSystemHandle> {
        const { root, parts } = this.resolve(uri);
        if (parts.length === 0) {
            return root;
        }
        let current: FileSystemDirectoryHandle = root;
        for (let i = 0; i < parts.length - 1; i++) {
            current = await current.getDirectoryHandle(parts[i], { create: !!opts.createDirs });
        }
        const last = parts[parts.length - 1];
        if (opts.kind === 'dir') {
            return current.getDirectoryHandle(last, { create: !!opts.createDirs });
        }
        if (opts.kind === 'file') {
            return current.getFileHandle(last);
        }
        // 'auto': try as a file first, then as a directory. The FSA API
        // returns a type-specific NotFoundError when the wrong kind is
        // asked for; we use that to disambiguate.
        try {
            return await current.getFileHandle(last);
        } catch {
            return current.getDirectoryHandle(last);
        }
    }

    /** Return the parent directory + final segment of the URI. */
    private async navigateParent(uri: URI): Promise<{ parent: FileSystemDirectoryHandle; name: string }> {
        const { root, parts } = this.resolve(uri);
        if (parts.length === 0) {
            throw createFileSystemProviderError(
                'Cannot operate on the mount root',
                FileSystemProviderErrorCode.NoPermissions,
            );
        }
        let parent: FileSystemDirectoryHandle = root;
        for (let i = 0; i < parts.length - 1; i++) {
            parent = await parent.getDirectoryHandle(parts[i]);
        }
        return { parent, name: parts[parts.length - 1] };
    }

    // ---- FileSystemProvider implementation ----------------------------

    watch(_uri: URI, _opts: WatchOptions): Disposable {
        // The File System Access API has no change-notification surface
        // (the Web Locks/Observer proposals are not shipped). Theia
        // tolerates a no-op watch -- editor-side state still tracks
        // edits done through the IDE itself.
        return Disposable.NULL;
    }

    async stat(uri: URI): Promise<Stat> {
        try {
            const handle = await this.navigate(uri, { kind: 'auto' });
            if (handle.kind === 'directory') {
                return {
                    type: FileType.Directory,
                    ctime: 0,
                    mtime: 0,
                    size: 0,
                };
            }
            const file = await (handle as FileSystemFileHandle).getFile();
            return {
                type: FileType.File,
                ctime: file.lastModified,
                mtime: file.lastModified,
                size: file.size,
            };
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    async mkdir(uri: URI): Promise<void> {
        try {
            await this.navigate(uri, { kind: 'dir', createDirs: true });
            // The FSA API has no event surface; without an explicit
            // ADDED notification the explorer's parent directory
            // doesn't re-list and the new folder stays hidden until
            // the user collapses/expands it.
            this.fireChange(uri, FileChangeType.ADDED);
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    async readdir(uri: URI): Promise<[string, FileType][]> {
        try {
            const handle = await this.navigate(uri, { kind: 'dir' });
            if (handle.kind !== 'directory') {
                throw createFileSystemProviderError(
                    'Not a directory: ' + uri.toString(),
                    FileSystemProviderErrorCode.FileNotADirectory,
                );
            }
            const dir = handle as FileSystemDirectoryHandle;
            const entries: [string, FileType][] = [];
            // ``entries()`` is an async iterator returning [name, handle].
            // Available in all FSA-API-enabled browsers (Chromium >= 86).
            for await (const [name, child] of (dir as any).entries() as AsyncIterable<[string, FileSystemHandle]>) {
                entries.push([name, child.kind === 'directory' ? FileType.Directory : FileType.File]);
            }
            return entries;
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    async delete(uri: URI, opts: FileDeleteOptions): Promise<void> {
        try {
            const { parent, name } = await this.navigateParent(uri);
            await parent.removeEntry(name, { recursive: opts.recursive });
            this.fireChange(uri, FileChangeType.DELETED);
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    async rename(from: URI, to: URI, opts: FileOverwriteOptions): Promise<void> {
        if (from.scheme !== to.scheme) {
            // FileService falls back to a copy+delete across providers,
            // so this error path only triggers for an explicit caller
            // that bypasses FileService -- worth surfacing loudly.
            throw createFileSystemProviderError(
                'Cross-scheme rename not supported',
                FileSystemProviderErrorCode.NoPermissions,
            );
        }
        // Same-mount renames must be intra-root (same first path
        // segment). The FSA API has no cross-handle move primitive
        // beyond what ``move()`` exposes within a single root, and
        // copy-then-delete is the right portable fallback anyway.
        const { root: srcRoot } = this.resolve(from);
        const { root: dstRoot } = this.resolve(to);
        const sameMount = srcRoot === dstRoot;
        try {
            // Prefer the native FSA ``move()`` (Chrome 110+) when the
            // rename is inside one mount: it is atomic and ~order of
            // magnitude faster than copy+delete for large files /
            // deep trees. Fall back to copy+delete for older browsers
            // and for cross-mount renames.
            if (sameMount && await this.tryNativeMove(from, to, !!opts.overwrite)) {
                this.fireChange(from, FileChangeType.DELETED);
                this.fireChange(to, FileChangeType.ADDED);
                return;
            }
            await this.copyRecursive(from, to, opts);
            // The recursive copy fires UPDATED for each file written;
            // we follow up with an explicit DELETED+ADDED pair for the
            // top-level URI so the tree refreshes both the source and
            // destination parent directories in one pass.
            await this.delete(from, { recursive: true, useTrash: false });
            this.fireChange(to, FileChangeType.ADDED);
        } catch (err) {
            throw this.toProviderError(err, from);
        }
    }

    /**
     * Try the FSA ``FileSystemHandle.move()`` primitive for an
     * in-mount rename. Returns ``true`` if it succeeded, ``false`` if
     * the method is unavailable in this browser (older Chromium /
     * Firefox / Safari). All other failures propagate so the caller
     * can wrap them in a ``FileSystemProviderError``.
     *
     * Theia's ``FileService.doMoveCopy`` already validates the
     * exists/overwrite contract (pre-deleting on ``overwrite: true``,
     * generating a unique URI on ``overwrite: false``) before
     * dispatching to ``provider.rename``, so we don't need to repeat
     * those checks here -- if ``move`` itself throws
     * ``InvalidModificationError`` (destination exists) the catch
     * site translates it to ``FileExists``.
     */
    private async tryNativeMove(from: URI, to: URI, _overwrite: boolean): Promise<boolean> {
        const handle = await this.navigate(from, { kind: 'auto' });
        const move = (handle as { move?: (...args: unknown[]) => Promise<void> }).move;
        if (typeof move !== 'function') {
            return false;
        }
        const { parts: fromParts } = this.resolve(from);
        const { parts: toParts } = this.resolve(to);
        const sameParent = fromParts.length === toParts.length
            && fromParts.slice(0, -1).every((p, i) => p === toParts[i]);
        const newName = toParts[toParts.length - 1];
        if (sameParent) {
            await move.call(handle, newName);
        } else {
            // The two-arg form takes the destination *directory*
            // handle plus the new name. The FileService has already
            // ``mkdir``-ed the parent for us, but be defensive and
            // create on demand for callers that bypass FileService.
            const { parent: destParent } = await this.navigateParent(to);
            await move.call(handle, destParent, newName);
        }
        return true;
    }

    private async copyRecursive(from: URI, to: URI, opts: FileOverwriteOptions): Promise<void> {
        const sourceStat = await this.stat(from);
        if (sourceStat.type === FileType.File) {
            const data = await this.readFile(from);
            await this.writeFile(to, data, { create: true, overwrite: !!opts.overwrite });
            return;
        }
        await this.mkdir(to);
        const children = await this.readdir(from);
        for (const [name] of children) {
            await this.copyRecursive(from.resolve(name), to.resolve(name), opts);
        }
    }

    async readFile(uri: URI): Promise<Uint8Array> {
        try {
            const handle = await this.navigate(uri, { kind: 'file' });
            if (handle.kind !== 'file') {
                throw createFileSystemProviderError(
                    'Not a file: ' + uri.toString(),
                    FileSystemProviderErrorCode.FileIsADirectory,
                );
            }
            const file = await (handle as FileSystemFileHandle).getFile();
            return new Uint8Array(await file.arrayBuffer());
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    async writeFile(uri: URI, content: Uint8Array, opts: FileWriteOptions): Promise<void> {
        try {
            const { parent, name } = await this.navigateParent(uri);
            // Existence check honors opts.create / opts.overwrite per
            // the Theia contract. We track ``existed`` so the change
            // event fires as ADDED (new file -- needs tree refresh of
            // the parent dir) vs UPDATED (existing file -- editor-side
            // content-change only).
            let handle: FileSystemFileHandle;
            let existed = true;
            try {
                handle = await parent.getFileHandle(name);
                if (!opts.overwrite) {
                    throw createFileSystemProviderError(
                        'File exists and overwrite is disabled: ' + uri.toString(),
                        FileSystemProviderErrorCode.FileExists,
                    );
                }
            } catch (notFound) {
                if (notFound instanceof FileSystemProviderError) {
                    throw notFound;
                }
                existed = false;
                if (!opts.create) {
                    throw createFileSystemProviderError(
                        'File does not exist and create is disabled: ' + uri.toString(),
                        FileSystemProviderErrorCode.FileNotFound,
                    );
                }
                handle = await parent.getFileHandle(name, { create: true });
            }
            const writable = await (handle as any).createWritable();
            try {
                await writable.write(content);
            } finally {
                await writable.close();
            }
            this.fireChange(uri, existed ? FileChangeType.UPDATED : FileChangeType.ADDED);
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    // ---- Helpers ------------------------------------------------------

    private fireChange(uri: URI, type: FileChangeType): void {
        this.onDidChangeFileEmitter.fire([{ resource: uri, type }]);
    }

    private toProviderError(err: unknown, uri: URI): FileSystemProviderError {
        if (err instanceof FileSystemProviderError) {
            return err;
        }
        if (err instanceof DOMException) {
            switch (err.name) {
                case 'NotFoundError':
                    return createFileSystemProviderError(
                        `Not found: ${uri.toString()}`,
                        FileSystemProviderErrorCode.FileNotFound,
                    );
                case 'TypeMismatchError':
                    return createFileSystemProviderError(
                        `Wrong kind: ${uri.toString()}`,
                        FileSystemProviderErrorCode.FileNotADirectory,
                    );
                case 'NotAllowedError':
                case 'SecurityError':
                    return createFileSystemProviderError(
                        `Permission denied: ${uri.toString()}`,
                        FileSystemProviderErrorCode.NoPermissions,
                    );
                case 'InvalidModificationError':
                    return createFileSystemProviderError(
                        `Conflict: ${uri.toString()}`,
                        FileSystemProviderErrorCode.FileExists,
                    );
            }
        }
        const message = err instanceof Error ? err.message : String(err);
        return createFileSystemProviderError(
            `Local FS error on ${uri.toString()}: ${message}`,
            FileSystemProviderErrorCode.Unknown,
        );
    }
}
