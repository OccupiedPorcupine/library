/**
 * Every animation module (#18). To add one: write a file whose default export is the slot's interface
 * (slots.ts), then add a line here. Experimental modules are only listed once `labs` is on (switched on in
 * the playground, #playground).
 *
 * Loaded on demand (by Settings, the playground, and when a non-default module is chosen), never with the
 * shelf page.
 */
import { BUILTIN } from "./builtin";
import type { AnimationModule, MotionEnv, Slot } from "./slots";

const builtin = <S extends Slot>(slot: S, id: "default" | "none") => async () => ({ default: BUILTIN[slot][id] });

export const MODULES: AnimationModule[] = [
  { slot: "open", id: "default", name: "Grow from the book", description: "The reader grows out of the book you opened.", load: builtin("open", "default") },
  { slot: "open", id: "none", name: "Off", description: "A plain fade.", load: builtin("open", "none") },
  { slot: "open", id: "jacket", name: "Dust jacket", description: "The book swings round on its spine and opens to the reader.", load: () => import("./open/jacket") },

  { slot: "turn", id: "default", name: "Slide", description: "Pages slide across and follow your finger.", load: builtin("turn", "default") },
  { slot: "turn", id: "none", name: "Off", description: "Pages change at once.", load: builtin("turn", "none") },
  { slot: "turn", id: "fade", name: "Fade", description: "The new page fades up in place.", load: () => import("./turn/fade") },
  { slot: "turn", id: "lift", name: "Page lift", description: "The new page settles down from its spine, like a turned leaf.", experimental: true, load: () => import("./turn/lift") },

  { slot: "shelf", id: "default", name: "Standard", description: "The shelves as they are.", load: builtin("shelf", "default") },
  { slot: "shelf", id: "none", name: "Off", description: "Nothing added to the shelves.", load: builtin("shelf", "none") },
  { slot: "shelf", id: "lamplight", name: "Lamplight", description: "A warm pool of light drifts slowly along each shelf.", experimental: true, load: () => import("./shelf/lamplight") },
];

export const SLOT_NAMES: Record<Slot, string> = { open: "Opening a book", turn: "Turning pages", shelf: "Shelves" };

const find = (slot: Slot, id: string) => MODULES.find((m) => m.slot === slot && m.id === id);

/** The modules a person can pick for a slot: experimental ones only with labs on. */
export function modulesFor(slot: Slot, labs: boolean): AnimationModule[] {
  return MODULES.filter((m) => m.slot === slot && (labs || !m.experimental));
}

/**
 * The module a slot uses for a stored choice: "none" under reduced motion or low power; the choice when it
 * is a module we know (and, if it is experimental, labs is on); otherwise "default".
 */
export function pick(slot: Slot, chosen: string | undefined, env: MotionEnv): AnimationModule {
  if (env.reducedMotion || env.lowPower) return find(slot, "none")!;
  const m = chosen ? find(slot, chosen) : undefined;
  return m && (!m.experimental || env.labs) ? m : find(slot, "default")!;
}
