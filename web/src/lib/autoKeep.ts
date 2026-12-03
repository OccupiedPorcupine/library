/**
 * Applies the automatic keep rules (#13): after the library loads, when the preferences change, and when
 * the connection returns, it downloads the books that should be on the device and removes automatic picks
 * that no longer qualify. Books kept by hand are never touched. One run at a time; a change that comes in
 * during a run makes it go round again.
 */
import { api, type Book, type LibraryOverview } from "./api";
import { plan, type AutoBook } from "./autoKeepRules";
import { getAutoPrefs, setAutoPrefs } from "./devicePrefs";
import { deviceStore, keepBook, keptSources, removeDownload } from "./deviceBooks";
import { deviceSupported } from "./deviceFiles";

/** Formats the reader opens (the same list as READABLE in Reader.tsx, which this file can't import without pulling in the reader). */
const READABLE = new Set(["epub", "mobi", "azw3", "fb2", "cbz", "pdf", "txt", "md"]);

let library: LibraryOverview | null = null;
let busy = false;
let again = false;

/** Why the last run stopped early (no room, no connection), for Settings. */
export let autoKeepNote: string | null = null;

const toAuto = (b: Book): AutoBook => ({ id: b.id, progress: b.progress, finishedAt: b.finishedAt, progressUpdatedAt: b.progressUpdatedAt, readable: READABLE.has(b.format) });

/** Hands over the latest library and applies the rules. */
export function applyAutoKeep(overview?: LibraryOverview): Promise<void> {
  if (overview) library = overview;
  if (!library || !deviceSupported() || !navigator.onLine) return Promise.resolve();
  if (busy) {
    again = true;
    return Promise.resolve();
  }
  busy = true;
  return run().finally(() => {
    busy = false;
    if (again) {
      again = false;
      void applyAutoKeep();
    }
  });
}

async function run(): Promise<void> {
  const lib = library!;
  const prefs = getAutoPrefs();
  const books = new Map<string, Book>();
  for (const b of [...lib.shelves.flatMap((s) => s.books), ...lib.unshelved]) books.set(b.id, b);
  const { add, remove } = plan(
    [...books.values()].map(toAuto),
    lib.shelves.map((s) => ({ id: s.id, bookIds: s.books.map((b) => b.id) })),
    prefs,
    await keptSources(),
    new Set(deviceStore.getSnapshot().downloads.keys()),
  );
  autoKeepNote = null;
  for (const id of remove) await removeDownload(id).catch(() => {});
  for (const id of add) {
    if (!navigator.onLine) break;
    // Same rules are applied again if they changed meanwhile.
    try {
      await keepBook(await api.book(id), "auto");
    } catch (e) {
      // No room (or no connection): stop rather than fail the same way for every book.
      autoKeepNote = (e as Error).message;
      break;
    }
  }
}

/** Turns a shelf's automatic keeping on or off. */
export function setShelfKept(shelfId: string, on: boolean) {
  const p = getAutoPrefs();
  setAutoPrefs({ ...p, shelves: on ? [...new Set([...p.shelves, shelfId])] : p.shelves.filter((s) => s !== shelfId) });
  void applyAutoKeep();
}

export function setKeepReading(on: boolean) {
  setAutoPrefs({ ...getAutoPrefs(), keepReading: on });
  void applyAutoKeep();
}
