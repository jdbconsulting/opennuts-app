/**
 * CloudFileSystemProvider -- bridges Theia's FileService to the
 * opennuts-server REST API.
 *
 * URI scheme: ``opennuts-cloud:/<projectId>/<file path>``
 *
 *   - ``<projectId>``  UUID of an opennuts-server project
 *                      (the user-scoped DynamoDB row).
 *   - ``<file path>``  optional, slash-delimited path under the project.
 *                      Empty path = the project root directory.
 *
 * S3 keys are flat, but the server lists them as relative paths that
 * may contain ``/`` -- so the provider synthesizes a virtual directory
 * tree by prefix-grouping the listing on each ``readdir``. This means:
 *
 *   readdir("opennuts-cloud:/{id}/")        -> top-level files + folders
 *   readdir("opennuts-cloud:/{id}/src/")    -> files + folders under src/
 *
 * Capabilities:
 *
 *   - ``FileReadWrite``         readFile/writeFile
 *   - ``PathCaseSensitive``     S3 keys are case-sensitive
 *
 * Not supported (will throw ``NoPermissions``):
 *
 *   - mkdir / rmdir as standalone operations (S3 has no directories;
 *     directories appear implicitly when a file with that prefix is
 *     written).
 *   - rename (the server has no copy-or-rename endpoint yet; a future
 *     iteration can add a server-side copy or do a download/re-upload
 *     in the provider).
 *
 * The provider memoizes per-project file listings for a short TTL so a
 * tree expansion + every-file-stat call doesn't fan out into N + 1
 * round trips to the Lambda. The TTL is short (5s) because in a
 * collaborative scenario fresher reads matter; we can lengthen later.
 */

import {
    Disposable,
    Emitter,
    Event,
} from '@theia/core/lib/common';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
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

import { AuthService } from '../auth/auth-service';
import { CloudApiClient, CloudApiError, FileMetadata } from './cloud-api-client';

export const OPENNUTS_CLOUD_SCHEME = 'opennuts-cloud';

const LIST_CACHE_TTL_MS = 5 * 1000;

interface CachedListing {
    readonly fetchedAt: number;
    readonly files: FileMetadata[];
}

export function cloudProjectRootUri(projectId: string): URI {
    return new URI(`${OPENNUTS_CLOUD_SCHEME}:/${projectId}/`);
}

/**
 * Doubles as the ``FileServiceContribution`` for ``opennuts-cloud://``.
 * Same rationale as ``LocalFileSystemProvider``: keep the
 * FileServiceContribution implementation on a class with minimal
 * dependencies so inversify can sync-resolve it inside
 * ``FileService.init()``. Heavier UI/command logic lives in
 * ``cloud-fs-contribution.ts``.
 */
@injectable()
export class CloudFileSystemProvider implements FileSystemProviderWithFileReadWriteCapability, FileServiceContribution {

    readonly capabilities: FileSystemProviderCapabilities =
        FileSystemProviderCapabilities.FileReadWrite
        | FileSystemProviderCapabilities.PathCaseSensitive;

    readonly onDidChangeCapabilities: Event<void> = Event.None;
    readonly onFileWatchError: Event<void> = Event.None;

    private readonly onDidChangeFileEmitter = new Emitter<readonly FileChange[]>();
    readonly onDidChangeFile = this.onDidChangeFileEmitter.event;

    private readonly listingCache = new Map<string, CachedListing>();

    @inject(AuthService)
    protected readonly authService!: AuthService;

    private api!: CloudApiClient;

    @postConstruct()
    protected init(): void {
        // The API client is a stateless wrapper around AuthService;
        // we construct it once here and reuse it for every call.
        this.api = new CloudApiClient(this.authService);
    }

    registerFileSystemProviders(service: FileService): void {
        service.registerProvider(OPENNUTS_CLOUD_SCHEME, this);
    }

    /**
     * Fetch the user's cloud projects. Delegates to the typed API
     * client and is the single entry point used by both the explorer
     * widget (to render the CLOUD STORAGE section) and the
     * ``OpenNuts: Open Cloud Project…`` quick-pick.
     *
     * Throws ``CloudApiError`` if the user is not authenticated (or
     * the token has expired and refresh failed). Callers should
     * surface that to the UI rather than swallowing it -- a 401 is
     * actionable for the user.
     */
    async listProjects(): Promise<import('./cloud-api-client').ProjectMetadata[]> {
        return this.api.listProjects();
    }

    /**
     * Create a new cloud project owned by the signed-in user. Used
     * by both the explorer placeholder row and the command palette
     * entry. Returns the freshly created project (with id) so the
     * caller can immediately add it to the workspace.
     */
    async createProject(name: string): Promise<import('./cloud-api-client').ProjectMetadata> {
        return this.api.createProject(name);
    }

    /**
     * Drop the cached listing for a project. Called after writes so the
     * subsequent readdir reflects the new file. Public for the cloud-fs
     * contribution to invalidate on user gestures.
     */
    invalidate(projectId?: string): void {
        if (projectId) {
            this.listingCache.delete(projectId);
        } else {
            this.listingCache.clear();
        }
    }

    // ---- URI parsing --------------------------------------------------

    private decode(uri: URI): { projectId: string; relativePath: string } {
        if (uri.scheme !== OPENNUTS_CLOUD_SCHEME) {
            throw createFileSystemProviderError(
                `Unexpected scheme: ${uri.scheme}`,
                FileSystemProviderErrorCode.Unknown,
            );
        }
        // URI like ``opennuts-cloud:/<projectId>/<path>`` has the
        // project id as the first non-empty path segment.
        const segments = uri.path.toString().split('/').filter(s => s.length > 0);
        if (segments.length === 0) {
            throw createFileSystemProviderError(
                'Missing project id in URI: ' + uri.toString(),
                FileSystemProviderErrorCode.FileNotFound,
            );
        }
        const projectId = segments[0];
        const relativePath = segments.slice(1).join('/');
        return { projectId, relativePath };
    }

    private async listFilesCached(projectId: string): Promise<FileMetadata[]> {
        const cached = this.listingCache.get(projectId);
        if (cached && Date.now() - cached.fetchedAt < LIST_CACHE_TTL_MS) {
            return cached.files;
        }
        const files = await this.api.listFiles(projectId);
        this.listingCache.set(projectId, { fetchedAt: Date.now(), files });
        return files;
    }

    // ---- FileSystemProvider implementation ----------------------------

    watch(_uri: URI, _opts: WatchOptions): Disposable {
        // The Lambda doesn't expose change feeds (no DynamoDB Streams
        // wired up yet); we'd want a websocket / SSE channel before
        // supporting real-time updates. For now, edits in Theia are
        // tracked locally and explicit reloads pull fresh state.
        return Disposable.NULL;
    }

    async stat(uri: URI): Promise<Stat> {
        const { projectId, relativePath } = this.decode(uri);
        try {
            if (relativePath === '') {
                return { type: FileType.Directory, ctime: 0, mtime: 0, size: 0 };
            }
            const files = await this.listFilesCached(projectId);
            const exactMatch = files.find(f => f.path === relativePath);
            if (exactMatch) {
                const mtime = Date.parse(exactMatch.updatedAt) || 0;
                return {
                    type: FileType.File,
                    ctime: mtime,
                    mtime,
                    size: exactMatch.size,
                };
            }
            const prefix = relativePath.endsWith('/') ? relativePath : relativePath + '/';
            const isDirectory = files.some(f => f.path.startsWith(prefix));
            if (isDirectory) {
                return { type: FileType.Directory, ctime: 0, mtime: 0, size: 0 };
            }
            throw createFileSystemProviderError(
                `Not found: ${uri.toString()}`,
                FileSystemProviderErrorCode.FileNotFound,
            );
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    async readdir(uri: URI): Promise<[string, FileType][]> {
        const { projectId, relativePath } = this.decode(uri);
        try {
            const files = await this.listFilesCached(projectId);
            const prefix = relativePath === '' ? '' : relativePath.replace(/\/+$/, '') + '/';
            const seenDirs = new Set<string>();
            const result: [string, FileType][] = [];
            for (const file of files) {
                if (!file.path.startsWith(prefix)) continue;
                const rest = file.path.slice(prefix.length);
                if (rest.length === 0) continue;
                const slashIdx = rest.indexOf('/');
                if (slashIdx < 0) {
                    result.push([rest, FileType.File]);
                } else {
                    const dirName = rest.slice(0, slashIdx);
                    if (!seenDirs.has(dirName)) {
                        seenDirs.add(dirName);
                        result.push([dirName, FileType.Directory]);
                    }
                }
            }
            return result;
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    async mkdir(_uri: URI): Promise<void> {
        // S3 has no first-class directories; in this provider a
        // directory exists only when a file with that prefix exists.
        // The IDE's "New Folder" gesture creates a placeholder file
        // by convention; we let Theia handle that flow via writeFile.
        return;
    }

    async delete(uri: URI, opts: FileDeleteOptions): Promise<void> {
        const { projectId, relativePath } = this.decode(uri);
        if (relativePath === '') {
            // The cloud root (whole project) is intentionally not
            // deletable here -- that gesture belongs to the
            // ``OpenNuts: Delete Cloud Folder`` command, which goes
            // through ``DELETE /projects/{id}`` after confirmation.
            throw createFileSystemProviderError(
                'Use "OpenNuts: Delete Cloud Folder" to remove an entire cloud folder',
                FileSystemProviderErrorCode.NoPermissions,
            );
        }
        try {
            // Distinguish file-vs-directory by consulting the cached
            // listing. S3 has no first-class folders, so a "directory"
            // delete must enumerate keys under the prefix and delete
            // each one. With ``recursive: false`` we refuse to delete
            // a non-empty prefix to match POSIX semantics.
            const files = await this.listFilesCached(projectId);
            const exactMatch = files.find(f => f.path === relativePath);
            if (exactMatch) {
                await this.api.deleteFile(projectId, relativePath);
                this.invalidate(projectId);
                this.onDidChangeFileEmitter.fire([{ resource: uri, type: FileChangeType.DELETED }]);
                return;
            }
            // Treat as a prefix-delete: any file whose path starts
            // with ``relativePath + "/"``.
            const prefix = relativePath.endsWith('/') ? relativePath : relativePath + '/';
            const children = files.filter(f => f.path.startsWith(prefix));
            if (children.length === 0) {
                throw createFileSystemProviderError(
                    `Cloud path not found: ${uri.toString()}`,
                    FileSystemProviderErrorCode.FileNotFound,
                );
            }
            if (!opts.recursive && children.length > 0) {
                throw createFileSystemProviderError(
                    'Directory not empty; pass recursive=true to delete contents',
                    FileSystemProviderErrorCode.Unknown,
                );
            }
            // Server doesn't yet do bulk delete on a prefix smaller
            // than a whole project -- issue per-file deletes in
            // parallel. Capped concurrency keeps us from hammering
            // Lambda; 8 is well below the default reserved
            // concurrency and matches how VS Code's S3 plugins page.
            const queue = [...children];
            const workers: Promise<void>[] = [];
            const concurrency = Math.min(8, queue.length);
            for (let i = 0; i < concurrency; i++) {
                workers.push((async () => {
                    while (queue.length > 0) {
                        const next = queue.shift();
                        if (!next) {
                            return;
                        }
                        await this.api.deleteFile(projectId, next.path);
                    }
                })());
            }
            await Promise.all(workers);
            this.invalidate(projectId);
            this.onDidChangeFileEmitter.fire([{ resource: uri, type: FileChangeType.DELETED }]);
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    async rename(from: URI, to: URI, _opts: FileOverwriteOptions): Promise<void> {
        const src = this.decode(from);
        const dst = this.decode(to);
        if (src.projectId !== dst.projectId) {
            // Cross-project rename would force us to invent semantics
            // for "which project owns the result". We surface this as
            // an unsupported operation so the FileService falls back
            // to its copy+delete cross-provider path.
            throw createFileSystemProviderError(
                'Cross-project cloud renames are not supported',
                FileSystemProviderErrorCode.Unavailable,
            );
        }
        if (src.relativePath === '' || dst.relativePath === '') {
            throw createFileSystemProviderError(
                'Cannot rename a cloud-folder root',
                FileSystemProviderErrorCode.NoPermissions,
            );
        }
        try {
            const files = await this.listFilesCached(src.projectId);
            const exactMatch = files.find(f => f.path === src.relativePath);
            if (exactMatch) {
                // Single-file rename: server-side copy + delete.
                await this.api.copyFile(src.projectId, src.relativePath, dst.relativePath);
                await this.api.deleteFile(src.projectId, src.relativePath);
                this.invalidate(src.projectId);
                this.onDidChangeFileEmitter.fire([
                    { resource: from, type: FileChangeType.DELETED },
                    { resource: to, type: FileChangeType.ADDED },
                ]);
                return;
            }
            // Directory rename: rewrite every key under the prefix.
            const srcPrefix = src.relativePath.endsWith('/') ? src.relativePath : src.relativePath + '/';
            const dstPrefix = dst.relativePath.endsWith('/') ? dst.relativePath : dst.relativePath + '/';
            const children = files.filter(f => f.path.startsWith(srcPrefix));
            if (children.length === 0) {
                throw createFileSystemProviderError(
                    `Cloud path not found: ${from.toString()}`,
                    FileSystemProviderErrorCode.FileNotFound,
                );
            }
            for (const child of children) {
                const newPath = dstPrefix + child.path.slice(srcPrefix.length);
                await this.api.copyFile(src.projectId, child.path, newPath);
                await this.api.deleteFile(src.projectId, child.path);
            }
            this.invalidate(src.projectId);
            this.onDidChangeFileEmitter.fire([
                { resource: from, type: FileChangeType.DELETED },
                { resource: to, type: FileChangeType.ADDED },
            ]);
        } catch (err) {
            throw this.toProviderError(err, from);
        }
    }

    async readFile(uri: URI): Promise<Uint8Array> {
        const { projectId, relativePath } = this.decode(uri);
        try {
            if (relativePath === '') {
                throw createFileSystemProviderError(
                    'Cannot read a directory as a file',
                    FileSystemProviderErrorCode.FileIsADirectory,
                );
            }
            const presigned = await this.api.presignDownload(projectId, relativePath);
            return await this.api.downloadFromPresigned(presigned.url);
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    async writeFile(uri: URI, content: Uint8Array, opts: FileWriteOptions): Promise<void> {
        const { projectId, relativePath } = this.decode(uri);
        if (relativePath === '') {
            throw createFileSystemProviderError(
                'Cannot write a directory',
                FileSystemProviderErrorCode.FileIsADirectory,
            );
        }
        try {
            // Honor opts.create / opts.overwrite by consulting the
            // current listing before signing the upload.
            const files = await this.listFilesCached(projectId);
            const existing = files.find(f => f.path === relativePath);
            if (existing && !opts.overwrite) {
                throw createFileSystemProviderError(
                    'File exists and overwrite is disabled: ' + uri.toString(),
                    FileSystemProviderErrorCode.FileExists,
                );
            }
            if (!existing && !opts.create) {
                throw createFileSystemProviderError(
                    'File does not exist and create is disabled: ' + uri.toString(),
                    FileSystemProviderErrorCode.FileNotFound,
                );
            }
            const inferredType = inferContentType(relativePath);
            const presigned = await this.api.presignUpload(projectId, relativePath, inferredType, content.byteLength);
            await this.api.uploadToPresigned(presigned.url, content, inferredType);
            this.invalidate(projectId);
            this.onDidChangeFileEmitter.fire([{ resource: uri, type: existing ? FileChangeType.UPDATED : FileChangeType.ADDED }]);
        } catch (err) {
            throw this.toProviderError(err, uri);
        }
    }

    // ---- Helpers ------------------------------------------------------

    private toProviderError(err: unknown, uri: URI): FileSystemProviderError {
        if (err instanceof FileSystemProviderError) {
            return err;
        }
        if (err instanceof CloudApiError) {
            if (err.status === 401 || err.status === 403) {
                return createFileSystemProviderError(
                    `OpenNuts cloud auth failed: ${err.message}`,
                    FileSystemProviderErrorCode.NoPermissions,
                );
            }
            if (err.status === 404) {
                return createFileSystemProviderError(
                    `Cloud resource not found: ${uri.toString()}`,
                    FileSystemProviderErrorCode.FileNotFound,
                );
            }
            return createFileSystemProviderError(
                `Cloud error on ${uri.toString()}: ${err.message}`,
                FileSystemProviderErrorCode.Unavailable,
            );
        }
        const message = err instanceof Error ? err.message : String(err);
        return createFileSystemProviderError(
            `Cloud FS error on ${uri.toString()}: ${message}`,
            FileSystemProviderErrorCode.Unknown,
        );
    }
}

function inferContentType(path: string): string {
    const dot = path.lastIndexOf('.');
    if (dot < 0) return 'application/octet-stream';
    switch (path.slice(dot + 1).toLowerCase()) {
        case 'json': return 'application/json';
        case 'txt': return 'text/plain';
        case 'md': return 'text/markdown';
        case 'opennuts': return 'application/x-opennuts';
        case 'schemlang': return 'application/x-schemlang';
        case 'svg': return 'image/svg+xml';
        case 'png': return 'image/png';
        case 'jpg':
        case 'jpeg': return 'image/jpeg';
        default: return 'application/octet-stream';
    }
}
