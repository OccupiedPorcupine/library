/**
 * The app's one IndexedDB database for things kept on this device (#13): which books are downloaded
 * and their details. Later stores (the offline outbox, annotations) are added as new versions in
 * `UPGRADES`; an upgrade must only ever add, never remove, so an older tab still works.
 */
const NAME = "library-device";

/** `UPGRADES[n]` takes the database from version n to n + 1. */
const UPGRADES: ((db: IDBDatabase) => void)[] = [
  (db) => {
    db.createObjectStore("books", { keyPath: "id" });
  },
  // Offline changes (#13): the outbox (ordered by its auto-increment key), a copy of each book's
  // annotations, and small per-book sync marks.
  (db) => {
    db.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
    db.createObjectStore("annotations", { keyPath: "id" }).createIndex("book", "bookId");
    db.createObjectStore("sync", { keyPath: "key" });
  },
];

let opened: Promise<IDBDatabase> | null = null;

export function openDeviceDb(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB is not available"));
    const req = indexedDB.open(NAME, UPGRADES.length);
    req.onupgradeneeded = (e) => {
      for (let v = e.oldVersion; v < UPGRADES.length; v++) UPGRADES[v]!(req.result);
    };
    req.onsuccess = () => {
      const db = req.result;
      // A newer tab upgrading must not be blocked by this one.
      db.onversionchange = () => (db.close(), (opened = null));
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  opened.catch(() => (opened = null));
  return opened;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function dbGet<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
  const db = await openDeviceDb();
  return wrap<T | undefined>(db.transaction(store).objectStore(store).get(key));
}

export async function dbAll<T>(store: string): Promise<T[]> {
  const db = await openDeviceDb();
  return wrap<T[]>(db.transaction(store).objectStore(store).getAll());
}

export async function dbPut(store: string, value: unknown): Promise<void> {
  const db = await openDeviceDb();
  await wrap(db.transaction(store, "readwrite").objectStore(store).put(value));
}

export async function dbDelete(store: string, key: IDBValidKey): Promise<void> {
  const db = await openDeviceDb();
  await wrap(db.transaction(store, "readwrite").objectStore(store).delete(key));
}

/** Every value in an index with this key (e.g. a book's annotations). */
export async function dbByIndex<T>(store: string, index: string, key: IDBValidKey): Promise<T[]> {
  const db = await openDeviceDb();
  return wrap<T[]>(db.transaction(store).objectStore(store).index(index).getAll(key));
}

/** Runs `fn` in one read-write transaction over the given stores, so a read-modify-write can't interleave with another. */
export async function dbTransaction<T>(stores: string[], fn: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const db = await openDeviceDb();
  const tx = db.transaction(stores, "readwrite");
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Transaction failed"));
  });
  const result = await fn(tx);
  await done;
  return result;
}

export const req = wrap;
