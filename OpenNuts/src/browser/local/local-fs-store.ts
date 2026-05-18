/**
 * IndexedDB-backed persistence for ``FileSystemDirectoryHandle``s.
 *
 * ``FileSystemDirectoryHandle`` is structured-cloneable, so we can put
 * the handle straight into IndexedDB without serializing it. After a
 * reload we read the handle back, then call ``queryPermission`` /
 * ``requestPermission`` to re-establish access (Chrome remembers the
 * grant across the same origin + same session for a couple of weeks,
 * but the user might have to click "allow" again).
 *
 * The schema is intentionally tiny: a single object store
 * ``handles`` keyed by mount id, value is ``{ id, label, handle }``.
 */

const DB_NAME = 'opennuts-local-mounts';
const STORE = 'handles';
const VERSION = 1;

export interface PersistedMount {
    readonly id: string;
    readonly label: string;
    readonly handle: FileSystemDirectoryHandle;
}

async function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE)) {
                db.createObjectStore(STORE, { keyPath: 'id' });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    });
}

async function withStore<T>(
    mode: IDBTransactionMode,
    op: (store: IDBObjectStore) => Promise<T> | T,
): Promise<T> {
    const db = await openDb();
    try {
        return await new Promise<T>((resolve, reject) => {
            const tx = db.transaction(STORE, mode);
            const store = tx.objectStore(STORE);
            Promise.resolve(op(store)).then(resolve, reject);
            tx.onerror = () => reject(tx.error ?? new Error('IndexedDB tx failed'));
            tx.onabort = () => reject(tx.error ?? new Error('IndexedDB tx aborted'));
        });
    } finally {
        db.close();
    }
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
    });
}

export async function listPersistedMounts(): Promise<PersistedMount[]> {
    return withStore('readonly', store => reqToPromise(store.getAll()) as Promise<PersistedMount[]>);
}

export async function persistMount(mount: PersistedMount): Promise<void> {
    await withStore('readwrite', store => {
        return reqToPromise(store.put(mount));
    });
}

export async function forgetMount(id: string): Promise<void> {
    await withStore('readwrite', store => reqToPromise(store.delete(id)));
}

/**
 * Re-acquire read/write permission on a previously-persisted handle.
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
