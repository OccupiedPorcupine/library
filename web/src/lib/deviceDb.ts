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
