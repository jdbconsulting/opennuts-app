/**
 * Thin typed wrapper around the opennuts-server REST API.
 *
 * The server (see ../../../opennuts-server/api/handler.ts) exposes:
 *
 *   GET    /me
 *   GET    /projects                              -> ProjectMetadata[]
 *   POST   /projects   { name }                   -> ProjectMetadata
 *   GET    /projects/{id}                         -> ProjectMetadata
 *   PATCH  /projects/{id}   { name }              -> ProjectMetadata
 *   DELETE /projects/{id}                         -> { ok: true }
 *   GET    /projects/{id}/files                   -> { files: FileMetadata[] }
 *   DELETE /projects/{id}/files?path=<p>          -> { deleted: boolean }
 *   POST   /projects/{id}/files/presign-upload    -> { url, key, expiresIn }
 *   GET    /projects/{id}/files/presign-download?path=<p>
 *                                                 -> { url, expiresIn }
 *   POST   /projects/{id}/files/copy   { from, to } -> { ok: true }
 *
 * Every request must carry a fresh Auth0 access token in the
 * ``Authorization`` header. The token is obtained from the AuthService
 * which caches it locally (Auth0 SPA SDK refreshes silently).
 */

import { AuthService } from '../auth/auth-service';
import { apiUrl } from '../auth/auth-config';

export interface ProjectMetadata {
    readonly id: string;
    readonly name: string;
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly ownerSub: string;
}

export interface FileMetadata {
    /** Path relative to the project root (may contain slashes), e.g. ``src/main.opennuts``. */
    readonly path: string;
    /** Byte length of the file. */
    readonly size: number;
    /** ISO-8601 timestamp of the last modification. */
    readonly updatedAt: string;
    /** Optional ETag from S3. */
    readonly etag?: string;
}

export interface PresignedUpload {
    /** The PUT URL that S3 expects. The browser must do a plain ``fetch(url, { method: 'PUT', body })``. */
    readonly url: string;
    /** The full S3 key the file will land at. */
    readonly key: string;
    readonly expiresIn: number;
}

export interface PresignedDownload {
    readonly url: string;
    readonly key: string;
    readonly expiresIn: number;
}

/**
 * An error thrown by the cloud API client.
 */
export class CloudApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: unknown) {
        super(message);
        this.name = 'CloudApiError';
    }
}

export class CloudApiClient {

    constructor(private readonly auth: AuthService) {}

    private async authedHeaders(): Promise<Record<string, string>> {
        const token = await this.auth.getAccessToken();
        if (!token) {
            throw new CloudApiError('Not signed in', 401);
        }
        return {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
        };
    }

    private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
        const url = apiUrl(this.auth.cloudConfig, path);
        const headers = await this.authedHeaders();
        const response = await fetch(url, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            // Lambda Function URLs don't accept credentials and we don't
            // need cookies (auth is in the Authorization header).
            credentials: 'omit',
        });
        if (!response.ok) {
            let parsed: unknown;
            try {
                parsed = await response.json();
            } catch {
                parsed = await response.text();
            }
            const message = (typeof parsed === 'object' && parsed && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string')
                ? (parsed as { error: string }).error
                : response.statusText;
            throw new CloudApiError(`${method} ${path} -> ${response.status}: ${message}`, response.status, parsed);
        }
        if (response.status === 204) {
            return undefined as T;
        }
        return await response.json() as T;
    }

    // ---- Projects -----------------------------------------------------

    async listProjects(): Promise<ProjectMetadata[]> {
        const result = await this.request<{ projects: ProjectMetadata[] }>('GET', '/projects');
        return result.projects ?? [];
    }

    async createProject(name: string): Promise<ProjectMetadata> {
        return await this.request<ProjectMetadata>('POST', '/projects', { name });
    }

    async getProject(id: string): Promise<ProjectMetadata> {
        return await this.request<ProjectMetadata>('GET', `/projects/${id}`);
    }

    async deleteProject(id: string): Promise<void> {
        await this.request<void>('DELETE', `/projects/${id}`);
    }

    // ---- Files --------------------------------------------------------

    async listFiles(projectId: string): Promise<FileMetadata[]> {
        const result = await this.request<{ files: FileMetadata[] }>('GET', `/projects/${projectId}/files`);
        return result.files ?? [];
    }

    async presignUpload(
        projectId: string,
        path: string,
        contentType?: string,
        contentLength?: number,
    ): Promise<PresignedUpload> {
        return await this.request<PresignedUpload>(
            'POST',
            `/projects/${projectId}/files/presign-upload`,
            { path, contentType, contentLength },
        );
    }

    async presignDownload(projectId: string, path: string): Promise<PresignedDownload> {
        const encoded = encodeURIComponent(path);
        return await this.request<PresignedDownload>(
            'GET',
            `/projects/${projectId}/files/presign-download?path=${encoded}`,
        );
    }

    /**
     * Delete a single file within a cloud project. Idempotent on the
     * server -- the returned ``deleted`` flag tells you whether the
     * file existed before the call. Used by the FS provider's
     * ``delete()`` and (indirectly) by the second half of a
     * cross-provider drag-to-move.
     */
    async deleteFile(projectId: string, path: string): Promise<{ deleted: boolean }> {
        const encoded = encodeURIComponent(path);
        return await this.request<{ deleted: boolean }>(
            'DELETE',
            `/projects/${projectId}/files?path=${encoded}`,
        );
    }

    /**
     * Server-side copy within a project (S3 ``CopyObject``). Used
     * for in-cloud rename and same-section drag-to-copy. The bytes
     * never traverse the browser, so this is constant-time in file
     * size.
     */
    async copyFile(projectId: string, from: string, to: string): Promise<void> {
        await this.request<{ ok: true }>(
            'POST',
            `/projects/${projectId}/files/copy`,
            { from, to },
        );
    }

    // ---- Raw S3 helpers -----------------------------------------------

    /**
     * Upload bytes via a presigned PUT URL. The browser bypasses our
     * Lambda entirely for the body bytes (the URL points directly at
     * S3), so this scales with S3, not with Lambda concurrency.
     */
    async uploadToPresigned(url: string, content: Uint8Array, contentType?: string): Promise<void> {
        const response = await fetch(url, {
            method: 'PUT',
            body: content,
            headers: contentType ? { 'Content-Type': contentType } : undefined,
        });
        if (!response.ok) {
            throw new CloudApiError(`S3 PUT failed: ${response.status}`, response.status);
        }
    }

    /** Fetch bytes from a presigned GET URL. */
    async downloadFromPresigned(url: string): Promise<Uint8Array> {
        const response = await fetch(url, { method: 'GET' });
        if (!response.ok) {
            throw new CloudApiError(`S3 GET failed: ${response.status}`, response.status);
        }
        return new Uint8Array(await response.arrayBuffer());
    }
}
