/**
 * The offline outbox (#13): changes made while offline (reading position, highlights, notes, bookmarks,
 * shelf changes, display settings) are written to IndexedDB first, then sent in order. Online it empties at once; offline
 * it waits and is sent when the connection returns. The rules are in outboxRules.ts.
 *
 * Reading position follows #7: the server keeps the newest by the time the device gives (capped at
 * its own clock). Annotations carry a last-changed time per item: the newest edit wins and a delete wins
 * over any edit.
 */
import { uncacheAnnotation } from "./annotationCache";
import { dbAll, dbDelete, dbTransaction, req } from "./deviceDb";
import { enqueue, outcomeOf, type Op, type Queued } from "./outboxRules";

export const SYNCED_EVENT = "library:synced";

export interface OutboxState {
  /** Changes waiting to be sent. */
  pending: number;
  /** The server said the session is over: the queue waits until you sign in again. */
  waitingForSignIn: boolean;
}

let state: OutboxState = { pending: 0, waitingForSignIn: false };
const listeners = new Set<() => void>();
const set = (next: Partial<OutboxState>) => {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
};
export const outboxStore = {
  subscribe(l: () => void) {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
  getSnapshot: () => state,
};

async function refreshCount() {
  set({ pending: (await dbAll("outbox").catch(() => [])).length });
}

/** Queues a change and starts sending. Resolves once it is stored (not sent). */
export async function queueOp(op: Op): Promise<void> {
  await dbTransaction(["outbox"], async (tx) => {
    const st = tx.objectStore("outbox");
    const all = await req<Queued[]>(st.getAll());
    const next = enqueue(all, op);
    const kept = new Set<number | undefined>(next.map((o) => o.seq));
    for (const o of all) if (!kept.has(o.seq)) await req(st.delete(o.seq!));
    const byseq = new Map(all.map((o) => [o.seq, o]));
    for (const o of next) {
      if (o.seq === undefined) await req(st.add(o));
      else if (JSON.stringify(byseq.get(o.seq)) !== JSON.stringify(o)) await req(st.put(o));
    }
  });
  await refreshCount();
  void flush();
}

function request(op: Queued): Promise<Response> {
  const json = (method: string, url: string, body: unknown) =>
    fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  switch (op.kind) {
    case "progress":
      return json("PUT", `/api/books/${op.bookId}/progress`, { progress: op.progress, locator: op.locator, device: op.device, at: op.at });
    case "ann-create":
      return json("POST", `/api/books/${op.bookId}/annotations`, { ...op.body, id: op.id, at: op.at });
    case "ann-update":
      return json("PATCH", `/api/annotations/${op.id}`, { ...op.patch, at: op.at });
    case "ann-delete":
      return fetch(`/api/annotations/${op.id}?at=${encodeURIComponent(op.at)}`, { method: "DELETE" });
    case "shelves":
      return json("PUT", `/api/books/${op.bookId}/shelves`, { shelfIds: op.shelfIds });
    case "pref":
      return json("PUT", "/api/prefs", { prefs: { [op.key]: op.value }, at: op.at });
  }
}

let running: Promise<void> | null = null;
let retry = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

/** Sends the queue in order until it is empty or something stops it. Safe to call any time. */
export function flush(): Promise<void> {
  running ??= send().finally(() => (running = null));
  return running;
}

async function send(): Promise<void> {
  clearTimeout(retryTimer);
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  let sent = 0;
  for (;;) {
    const op = (await dbAll<Queued>("outbox").catch(() => [] as Queued[])).sort((a, b) => a.seq! - b.seq!)[0];
    if (!op) break;
    let status: number | null;
    try {
      status = (await request(op)).status;
    } catch {
      status = null;
    }
    const outcome = outcomeOf(status);
    if (outcome === "wait-for-sign-in") {
      set({ waitingForSignIn: true });
      break;
    }
    if (outcome === "retry-later") {
      // Back off from 5 s up to 5 min; coming back online or signing in tries at once.
      retry = Math.min(retry + 1, 7);
      retryTimer = setTimeout(() => void flush(), Math.min(5000 * 2 ** (retry - 1), 300_000));
      break;
    }
    retry = 0;
    await dbDelete("outbox", op.seq!);
    // The server will never take this one: forget its local copy so the list matches the server.
    if (outcome === "drop" && (op.kind === "ann-create" || op.kind === "ann-update")) await uncacheAnnotation(op.id);
    sent++;
  }
  await refreshCount();
  if (state.waitingForSignIn && sent > 0) set({ waitingForSignIn: false });
  if (sent > 0) dispatchEvent(new Event(SYNCED_EVENT));
}

/** Drops changes to a deleted book that are still waiting (the server would only turn them away). */
export async function dropBookOps(bookId: string): Promise<void> {
  for (const o of await dbAll<Queued>("outbox").catch(() => [] as Queued[])) {
    if ("bookId" in o && o.bookId === bookId) await dbDelete("outbox", o.seq!).catch(() => {});
  }
  await refreshCount();
}

/** Signed in (again): lets the queue run. */
export function signedIn(): void {
  set({ waitingForSignIn: false });
  retry = 0;
  void flush();
}

/** Starts sending whenever the connection comes back; call once at start. */
export function startOutbox(): void {
  void refreshCount().then(() => flush());
  addEventListener("online", () => ((retry = 0), void flush()));
}
