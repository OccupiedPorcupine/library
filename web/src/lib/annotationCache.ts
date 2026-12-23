/**
 * A copy of each book's annotations on this device (#13), so highlights and notes show with no
 * connection, and a catch-up pull from the server (only what changed since the last one).
 */
import type { Annotation } from "./annotations";
import { dbAll, dbByIndex, dbDelete, dbGet, dbPut } from "./deviceDb";
import { pendingAnnotationIds, type Queued } from "./outboxRules";

/** An annotation as the server sends it during a pull (tombstones carry `deletedAt`). */
type Pulled = Annotation & { changedAt: string; deletedAt: string | null };

export const cachedAnnotations = (bookId: string) => dbByIndex<Annotation>("annotations", "book", bookId).catch(() => [] as Annotation[]);
export const cacheAnnotation = (a: Annotation) => dbPut("annotations", a).catch(() => {});
export const uncacheAnnotation = (id: string) => dbDelete("annotations", id).catch(() => {});

const EPOCH = "1970-01-01T00:00:00.000Z";
const cursorKey = (bookId: string) => `ann:${bookId}`;

/** Forgets a book's annotations and where its last pull got to (the book was deleted). */
export async function uncacheBook(bookId: string): Promise<void> {
  for (const a of await cachedAnnotations(bookId)) await uncacheAnnotation(a.id);
  await dbDelete("sync", cursorKey(bookId)).catch(() => {});
}

/**
 * Fetches what changed on the server since the last pull and folds it into the copy. Items with changes
 * still waiting in the outbox are left alone (they are about to be sent, and win by their own time).
 * Throws if the server can't be reached.
 */
export async function pullAnnotations(bookId: string): Promise<Annotation[]> {
  const mark = await dbGet<{ key: string; cursor: string }>("sync", cursorKey(bookId)).catch(() => undefined);
  const res = await fetch(`/api/books/${bookId}/annotations?since=${encodeURIComponent(mark?.cursor ?? EPOCH)}`);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const changes = (await res.json()) as Pulled[];
  const pending = pendingAnnotationIds(await dbAll<Queued>("outbox").catch(() => []));
  let cursor = mark?.cursor ?? EPOCH;
  for (const c of changes) {
    if (c.changedAt > cursor) cursor = c.changedAt;
    if (pending.has(c.id)) continue;
    if (c.deletedAt) await uncacheAnnotation(c.id);
    else await cacheAnnotation(c);
  }
  await dbPut("sync", { key: cursorKey(bookId), cursor }).catch(() => {});
  return cachedAnnotations(bookId);
}
