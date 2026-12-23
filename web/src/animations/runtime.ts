/**
 * Which animation each slot plays right now (#18). Synchronous, so nothing ever waits on it: a module
 * that isn't loaded yet is fetched in the background (with the registry, which also decides whether the
 * choice is allowed, see pick) and the slot keeps its default until it arrives. The chosen modules are
 * fetched shortly after start, and again whenever a choice changes.
 */
import { useEffect, useSyncExternalStore, type RefObject } from "react";
import { getPrefs, refreshPrefs, subscribePrefs } from "../lib/prefs";
import { BUILTIN } from "./builtin";
import { SLOT_PREF, SLOTS, type Impls, type Slot } from "./slots";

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

type Active<S extends Slot> = { id: string; impl: Impls[S] };
/** What each stored choice turned out to be, by "slot:choice:labs"; null while it loads. */
const loaded: Record<string, Active<Slot> | null> = {};

function active<S extends Slot>(slot: S): Active<S> {
  const prefs = getPrefs();
  const chosen: string = reducedMotion() || lowPower() ? "none" : prefs[SLOT_PREF[slot]];
  if (chosen === "default" || chosen === "none") return { id: chosen, impl: BUILTIN[slot][chosen] };
  const key = `${slot}:${chosen}:${prefs.labs}`;
  if (!(key in loaded)) {
    loaded[key] = null;
    import("./registry")
      .then(async ({ pick }) => {
        const mod = pick(slot, chosen, { labs: prefs.labs, reducedMotion: false, lowPower: false });
        loaded[key] = { id: mod.id, impl: (await mod.load()).default };
        refreshPrefs();
      })
      .catch(() => delete loaded[key]); // offline, say: try again next time
  }
  return (loaded[key] as Active<S> | null) ?? { id: "default", impl: BUILTIN[slot].default };
}

/** The id of the module a slot uses now. */
export const activeId = (slot: Slot) => active(slot).id;

/** The module a slot plays now. */
export const animation = <S extends Slot>(slot: S) => active(slot).impl;

/** Puts the shelf ambience module on a shelf's stage, and swaps it when the choice changes. */
export function useShelfAmbience(stage: RefObject<HTMLElement>) {
  const id = useSyncExternalStore(subscribePrefs, () => activeId("shelf"));
  useEffect(() => (stage.current ? animation("shelf").mount?.(stage.current) : undefined), [id, stage]);
}

// Fetch the chosen modules once the shelf page is up, and whenever a choice changes.
const prime = () => SLOTS.forEach(activeId);
setTimeout(prime, 1500);
subscribePrefs(prime);
