/**
 * Browser-side helpers for ``FileSystemDirectoryHandle`` permissions.
 *
 * Local folders mounted via the File System Access API are *not*
 * persisted across page reloads. Even though
 * ``FileSystemDirectoryHandle`` is structured-cloneable and could in
 * principle be stashed in IndexedDB, restoring it requires the user
 * to re-confirm the permission grant via a user-gesture-driven prompt
 * (Chrome's grant is per-session). Hiding the resulting prompt behind
 * an "implicit rehydrate" left ghost rows in the explorer after every
 * reload -- rows the user did not consciously open. Treating each
 * session as a clean slate matches the FSA permission lifecycle and
 * eliminates the ghosts entirely; users re-pick the folder, which is
 * the same user gesture they would have needed to grant the
 * permission anyway.
 *
 * This module is therefore intentionally minimal:
 *
 *   - ``ensureHandlePermission`` checks/requests read+write permission
 *     on a handle the user just picked.
 *   - ``clearPersistedLocalMounts`` deletes the legacy IndexedDB
 *     database (``opennuts-local-mounts``) so users upgrading from a
 *     build that did persist don't see stale data linger.
 */

const LEGACY_DB_NAME = 'opennuts-local-mounts';

/**
 * Drop the legacy mount-handle IndexedDB database, if it exists.
 *
 * Safe to call unconditionally on every startup: ``deleteDatabase``
 * is a no-op when the database doesn't exist. We swallow blocked /
 * errored callbacks (rather than rejecting) because we never want
 * cleanup to break the IDE -- the user can always re-pick their
 * folder regardless.
 */
export async function clearPersistedLocalMounts(): Promise<void> {
    await new Promise<void>(resolve => {
        let request: IDBOpenDBRequest;
        try {
            request = indexedDB.deleteDatabase(LEGACY_DB_NAME);
        } catch {
            resolve();
            return;
        }
        request.onsuccess = () => resolve();
        // ``onblocked`` fires if another tab still holds the DB open;
        // we don't want to wait forever in that case, just move on.
        request.onblocked = () => resolve();
        request.onerror = () => resolve();
    });
}

/**
 * Re-acquire read/write permission on a freshly-picked handle.
 * Returns true if the user (silently or interactively) granted it.
 */
export async function ensureHandlePermission(
    handle: FileSystemDirectoryHandle,
    mode: 'read' | 'readwrite' = 'readwrite',
): Promise<boolean> {
    const opts = { mode } as const;
    const status = await (handle as any).queryPermission(opts);
    if (status === 'granted') {
        return true;
    }
    const result = await (handle as any).requestPermission(opts);
    return result === 'granted';
}
