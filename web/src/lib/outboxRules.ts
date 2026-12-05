/**
 * The offline outbox's rules (#13), kept free of the browser so they can be tested.
 *
 * Changes made with no connection are queued in order and sent when it returns. While queued, changes
 * to the same thing are folded together (ten progress saves are one; an item made and then deleted
 * offline never reaches the server), but the order of the rest is kept.
 */
import type { NewAnnotation } from "./annotations";

export type Op =
  | { kind: "progress"; bookId: string; progress: number; locator?: string; device?: string; at: string }
  | { kind: "ann-create"; bookId: string; id: string; body: NewAnnotation; at: string }
  | { kind: "ann-update"; bookId: string; id: string; patch: { note?: string | null; color?: string | null }; at: string }
  | { kind: "ann-delete"; bookId: string; id: string; at: string }
  | { kind: "shelves"; bookId: string; shelfIds: string[]; at: string }
  /** A display setting synced per user (#19), e.g. the theme. */
  | { kind: "pref"; key: string; value: unknown; at: string };

/** A queued op: the same, plus its place in the queue once stored. */
export type Queued = Op & { seq?: number };

const annId = (o: Queued) => (o.kind === "ann-create" || o.kind === "ann-update" || o.kind === "ann-delete" ? o.id : null);

/**
 * The queue after adding `op`. Queued ops keep their `seq` when they survive; a folded op takes the
 * place of the one it merged into. The input is not changed.
 */
export function enqueue(queue: readonly Queued[], op: Op): Queued[] {
  const q = queue.map((o) => ({ ...o }) as Queued);
  switch (op.kind) {
    case "progress":
      // Only the latest position per book matters (the server keeps the newest anyway).
      return [...q.filter((o) => !(o.kind === "progress" && o.bookId === op.bookId)), op];
    case "shelves":
      return [...q.filter((o) => !(o.kind === "shelves" && o.bookId === op.bookId)), op];
    case "pref":
      // Only the latest value of each setting matters.
      return [...q.filter((o) => !(o.kind === "pref" && o.key === op.key)), op];
    case "ann-create":
      return [...q, op];
    case "ann-update": {
      const created = q.find((o) => o.kind === "ann-create" && o.id === op.id);
      if (created && created.kind === "ann-create") {
        // Not on the server yet: send it once, already edited.
        created.body = { ...created.body, ...op.patch } as NewAnnotation;
        return q;
      }
      const earlier = q.find((o) => o.kind === "ann-update" && o.id === op.id);
      if (earlier && earlier.kind === "ann-update") {
        earlier.patch = { ...earlier.patch, ...op.patch };
        earlier.at = op.at;
        return q;
      }
      return [...q, op];
    }
    case "ann-delete": {
      const hadCreate = q.some((o) => o.kind === "ann-create" && o.id === op.id);
      const rest = q.filter((o) => annId(o) !== op.id);
      // Made and deleted before ever being sent: nothing to say.
      return hadCreate ? rest : [...rest, op];
    }
  }
}

/** What to do after a queued op's request answered (or failed to). */
export type Outcome = "done" | "retry-later" | "wait-for-sign-in" | "drop";

/**
 * `status` is the HTTP status, or null when the request never got an answer (no connection).
 * 401 stops the whole queue until signed in again; other 4xx mean the server will never accept this
 * op (the book was deleted, the item is gone), so it is dropped instead of blocking the rest; 5xx
 * and no answer are tried again later.
 */
export function outcomeOf(status: number | null): Outcome {
  if (status === null) return "retry-later";
  if (status >= 200 && status < 300) return "done";
  if (status === 401) return "wait-for-sign-in";
  if (status === 408 || status === 429 || status >= 500) return "retry-later";
  return "drop";
}

/** Ids of annotations with changes still queued (a pull must not overwrite them). */
export function pendingAnnotationIds(queue: readonly Queued[]): Set<string> {
  const ids = new Set<string>();
  for (const o of queue) {
    const id = annId(o);
    if (id) ids.add(id);
  }
  return ids;
}
