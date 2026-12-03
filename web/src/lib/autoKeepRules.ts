/**
 * Which books the device should keep without being asked (#13), kept free of the browser so it can be tested.
 *
 * Two automatic sources: every book on a shelf marked "Keep downloaded", and the "Continue reading" row
 * (when that setting is on). A book the reader chose to keep by hand is never removed here; one that was
 * kept automatically is removed when it no longer qualifies, so the device doesn't fill up with old picks.
 */
export interface AutoBook {
  id: string;
  progress: number;
  finishedAt: string | null;
  progressUpdatedAt?: string | null;
  readable: boolean;
}

export interface AutoPrefs {
  /** Keep the books in the Continue reading row. */
  keepReading: boolean;
  /** Ids of shelves whose books are all kept. */
  shelves: string[];
}

export interface AutoShelf {
  id: string;
  bookIds: string[];
}

/** How many books the Continue reading row shows, and so how many are kept for it. */
export const CONTINUE_LIMIT = 12;

/** The Continue reading row: started, not finished, most recently read first. */
export function continueReading(books: readonly AutoBook[]): AutoBook[] {
  const seen = new Set<string>();
  return books
    .filter((b) => b.progress > 0 && b.progress < 1 && !b.finishedAt && b.readable && !seen.has(b.id) && !!seen.add(b.id))
    .sort((a, b) => (Date.parse(b.progressUpdatedAt ?? "") || 0) - (Date.parse(a.progressUpdatedAt ?? "") || 0))
    .slice(0, CONTINUE_LIMIT);
}

/** Ids that should be on the device. */
export function wanted(books: readonly AutoBook[], shelves: readonly AutoShelf[], prefs: AutoPrefs): Set<string> {
  const ids = new Set<string>();
  const known = new Set(books.map((b) => b.id));
  for (const s of shelves) if (prefs.shelves.includes(s.id)) for (const id of s.bookIds) if (known.has(id)) ids.add(id);
  if (prefs.keepReading) for (const b of continueReading(books)) ids.add(b.id);
  return ids;
}

/**
 * What to download and what to drop. `kept` maps each book on the device to how it got there.
 * Books being downloaded already count as kept (`downloading`) so they are not started twice.
 */
export function plan(
  books: readonly AutoBook[],
  shelves: readonly AutoShelf[],
  prefs: AutoPrefs,
  kept: ReadonlyMap<string, "manual" | "auto">,
  downloading: ReadonlySet<string> = new Set(),
): { add: string[]; remove: string[] } {
  const want = wanted(books, shelves, prefs);
  const add = [...want].filter((id) => !kept.has(id) && !downloading.has(id));
  const remove = [...kept].filter(([id, how]) => how === "auto" && !want.has(id)).map(([id]) => id);
  return { add, remove };
}
