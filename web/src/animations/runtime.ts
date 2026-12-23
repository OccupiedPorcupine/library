/**
 * Which animation each slot plays right now (#18). Synchronous, so nothing ever waits on it: a module
 * that isn't loaded yet is fetched in the background and the slot keeps its default until it arrives.
 * The chosen modules are fetched shortly after start, and again whenever a choice changes.
 */
import { useEffect, useSyncExternalStore, type RefObject } from "react";
import { getPrefs, refreshPrefs, subscribePrefs } from "../lib/prefs";
import { BUILTIN } from "./builtin";
import { resolveId, SLOT_PREF, SLOTS, type Impls, type Slot } from "./slots";

export const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** This device's low-power setting, which turns animation modules off (Settings › Animations). */
export const LOW_POWER = "library:low-power";
export function lowPower() {
  try {
    return localStorage.getItem(LOW_POWER) === "1";
  } catch {
    return false;
  }
}

/** Loaded modules by "slot:id"; null while one loads. */
const loaded: Record<string, { impl: unknown; experimental?: boolean } | null> = {};
const builtin = (id: string) => (id === "default" || id === "none" ? {} : undefined);

/** The id of the module a slot uses now. Starts loading the chosen one if it isn't here yet. */
export function activeId(slot: Slot): string {
  const prefs = getPrefs();
  const chosen = prefs[SLOT_PREF[slot]];
  const key = `${slot}:${chosen}`;
  if (!builtin(chosen) && !(key in loaded)) {
    loaded[key] = null;
    import("./registry")
      .then(async ({ MODULES }) => {
        const mod = MODULES.find((m) => m.slot === slot && m.id === chosen);
        // An id from a newer version of the app stays null: the default stands in.
        if (mod) loaded[key] = { impl: (await mod.load()).default, experimental: mod.experimental };
        refreshPrefs();
      })
      .catch(() => delete loaded[key]); // offline, say: try again next time
  }
  return resolveId(chosen, { labs: prefs.labs, reducedMotion: reducedMotion(), lowPower: lowPower() }, (id) => builtin(id) ?? loaded[`${slot}:${id}`] ?? undefined);
}

/** The module a slot plays now. */
export function animation<S extends Slot>(slot: S): Impls[S] {
  const id = activeId(slot);
  return (BUILTIN[slot][id as "none"] ?? loaded[`${slot}:${id}`]!.impl) as Impls[S];
}

/** Puts the shelf ambience module on a shelf's stage, and swaps it when the choice changes. */
export function useShelfAmbience(stage: RefObject<HTMLElement>) {
  const id = useSyncExternalStore(subscribePrefs, () => activeId("shelf"));
  useEffect(() => (stage.current ? animation("shelf").mount?.(stage.current) : undefined), [id, stage]);
}

// Fetch the chosen modules once the shelf page is up, and whenever a choice changes.
const prime = () => SLOTS.forEach(activeId);
setTimeout(prime, 1500);
subscribePrefs(prime);
