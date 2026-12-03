/**
 * What the device keeps downloaded without being asked (#13): shelves marked "Keep downloaded" and the
 * Continue reading row. Per device, so kept in localStorage (a phone and a laptop want different things).
 */
import { useSyncExternalStore } from "react";
import type { AutoPrefs } from "./autoKeepRules";

const KEY = "library:auto-keep";
const listeners = new Set<() => void>();

function read(): AutoPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<AutoPrefs> | null;
    return { keepReading: v?.keepReading === true, shelves: Array.isArray(v?.shelves) ? v!.shelves.filter((s): s is string => typeof s === "string") : [] };
  } catch {
    return { keepReading: false, shelves: [] };
  }
}

let current = read();

export const getAutoPrefs = () => current;

export function setAutoPrefs(next: AutoPrefs) {
  current = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // private mode: applies for this visit
  }
  listeners.forEach((l) => l());
}

export const useAutoPrefs = () =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => current,
  );
