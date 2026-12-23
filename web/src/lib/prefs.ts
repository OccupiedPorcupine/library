/**
 * Display settings that follow you between devices (#19): the theme, the reading-progress dimming, and
 * the animation picked for each slot plus the experimental-animations flag (#18).
 *
 * The instant path stays local: each setting lives in localStorage and on <html> (index.html applies it
 * before React mounts, so there is no flash), and a change applies at once, online or not. It is then
 * sent through the offline outbox (#13) and reaches the server when there is a connection.
 *
 * Each setting is last-write-wins on its own, by when it was changed. This device remembers when it last
 * changed (or adopted) each one; a pull after sign-in and whenever the app comes back into view takes the
 * server's value when it is at least as new, and re-sends ours when ours is newer.
 */
import { useSyncExternalStore } from "react";
import { getDimByProgress, setDimByProgress } from "./settings";
import { getTheme, setTheme, type ThemeChoice } from "./theme";

export interface Prefs {
  theme: ThemeChoice;
  dimByProgress: boolean;
  /** Animation module ids per slot (animations/registry.ts). */
  animOpen: string;
  animTurn: string;
  animShelf: string;
  /** Experimental animation modules are listed. */
  labs: boolean;
}
export type PrefKey = keyof Prefs;

/** Settings that only the app reads, kept as JSON in localStorage under library:<key>. */
const PLAIN = ["animOpen", "animTurn", "animShelf", "labs"] as const;
const KEYS: PrefKey[] = ["theme", "dimByProgress", ...PLAIN];
const DEFAULTS: Prefs = { theme: "system", dimByProgress: true, animOpen: "default", animTurn: "default", animShelf: "default", labs: false };
const AT_KEY = "library:prefs-at";

// Module ids; the server checks their form, and an id the app doesn't know plays the default.
const isId = (v: unknown): v is string => typeof v === "string";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const valid: { [K in PrefKey]: (v: unknown) => v is Prefs[K] } = {
  theme: (v): v is ThemeChoice => v === "system" || v === "light" || v === "dark",
  dimByProgress: isBool,
  animOpen: isId,
  animTurn: isId,
  animShelf: isId,
  labs: isBool,
};

function readPlain<K extends (typeof PLAIN)[number]>(key: K): Prefs[K] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(`library:${key}`) ?? "null");
    return valid[key](v) ? v : DEFAULTS[key];
  } catch {
    return DEFAULTS[key];
  }
}

const readLocal = (): Prefs => ({
  theme: getTheme(),
  dimByProgress: getDimByProgress(),
  ...(Object.fromEntries(PLAIN.map((k) => [k, readPlain(k)])) as Pick<Prefs, (typeof PLAIN)[number]>),
});

function applyLocal<K extends PrefKey>(key: K, value: Prefs[K]) {
  if (key === "theme") setTheme(value as ThemeChoice);
  else if (key === "dimByProgress") setDimByProgress(value as boolean);
  else
    try {
      localStorage.setItem(`library:${key}`, JSON.stringify(value));
    } catch {
      // private mode: applies for this visit only
    }
}

type Stamps = Partial<Record<PrefKey, string>>;
function readAt(): Stamps {
  try {
    const v = JSON.parse(localStorage.getItem(AT_KEY) ?? "{}") as Stamps;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}
function writeAt(at: Stamps) {
  try {
    localStorage.setItem(AT_KEY, JSON.stringify(at));
  } catch {
    // private mode: syncing still works for this visit
  }
}

let current = readLocal();
const listeners = new Set<() => void>();
const notify = () => {
  current = readLocal();
  listeners.forEach((l) => l());
};

export const getPrefs = () => current;

/** Calls `l` whenever a setting changes. Returns an unsubscribe function. */
export const subscribePrefs = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

/** Re-reads the settings and tells every subscriber, for things they depend on that changed elsewhere. */
export const refreshPrefs = notify;

/** The current settings; re-renders when they change here, in another tab or from another device. */
export const usePrefs = () => useSyncExternalStore(subscribePrefs, () => current);

/** Sends one setting, through the outbox when it can be used (so it survives going offline). */
async function push(key: PrefKey, value: unknown, at: string) {
  try {
    const { queueOp } = await import("./outbox");
    await queueOp({ kind: "pref", key, value, at });
  } catch {
    // No IndexedDB (private mode): one direct try; the next pull re-sends it if this fails.
    void fetch("/api/prefs", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ prefs: { [key]: value }, at }) }).catch(() => {});
  }
}

/** Changes a setting: applies it here now, then syncs it. */
export function setPref<K extends PrefKey>(key: K, value: Prefs[K]) {
  const at = new Date().toISOString();
  applyLocal(key, value);
  writeAt({ ...readAt(), [key]: at });
  notify();
  void push(key, value, at);
}

let pulling: Promise<void> | null = null;

/** Fetches the account's settings and merges them with this device's. Safe to call often. */
export function pullPrefs(): Promise<void> {
  if (typeof navigator !== "undefined" && !navigator.onLine) return Promise.resolve();
  pulling ??= pull().finally(() => (pulling = null));
  return pulling;
}

async function pull() {
  let data: { prefs: Partial<Record<PrefKey, unknown>>; at: Stamps };
  try {
    const res = await fetch("/api/prefs", { cache: "no-store" });
    if (!res.ok) return;
    data = (await res.json()) as typeof data;
  } catch {
    return;
  }
  const at = readAt();
  const local = readLocal();
  for (const key of KEYS) {
    const remote = data.prefs?.[key];
    const remoteAt = data.at?.[key];
    const localAt = at[key];
    if (remoteAt && valid[key](remote) && (!localAt || remoteAt >= localAt)) {
      // The account's value is as new or newer: take it, and its time.
      if (remote !== local[key]) applyLocal(key, remote as never);
      at[key] = remoteAt;
    } else if (local[key] !== (valid[key](remote) ? remote : DEFAULTS[key])) {
      // Ours is newer, or the server has never heard of it: make sure it goes out.
      void push(key, local[key], localAt ?? new Date().toISOString());
    }
  }
  writeAt(at);
  notify();
}

/** Pulls now and whenever the app comes back into view or online. Returns a stop function. */
export function startPrefsSync(): () => void {
  void pullPrefs();
  const visible = () => document.visibilityState === "visible" && void pullPrefs();
  const again = () => void pullPrefs();
  // Another tab changed a setting: show it here too.
  const storage = (e: StorageEvent) => {
    if (e.key === null || e.key === "theme" || e.key === "dimByProgress" || e.key.startsWith("library:")) {
      const next = readLocal();
      if (next.theme !== current.theme) setTheme(next.theme);
      if (next.dimByProgress !== current.dimByProgress) setDimByProgress(next.dimByProgress);
      notify();
    }
  };
  document.addEventListener("visibilitychange", visible);
  addEventListener("focus", again);
  addEventListener("online", again);
  addEventListener("storage", storage);
  return () => {
    document.removeEventListener("visibilitychange", visible);
    removeEventListener("focus", again);
    removeEventListener("online", again);
    removeEventListener("storage", storage);
  };
}
