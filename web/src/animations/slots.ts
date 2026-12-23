/**
 * Animation modules (#18): the places ("slots") where the app animates, and what a module for each one
 * provides. A module is one file whose default export is the slot's interface below, plus one line in
 * registry.ts. Modules animate only transform and opacity (docs/performance.md), and every slot falls back
 * to its "none" module under prefers-reduced-motion or the low-power setting.
 *
 * This file is in the shelf page's bundle, so it holds types and a few bytes of logic only.
 */

/** Opening a book: the reader appears from the book it was opened from. */
export interface OpenAnimation {
  /**
   * Plays on the reader element as it mounts, before its first paint. `from` is where the book was on
   * screen (null when it isn't known: a link, Forward). Same coordinates as reader.getBoundingClientRect().
   */
  play(reader: HTMLElement, from: DOMRect | null): Animation | void;
}

/** Turning a page in the EPUB reader (foliate's paginated view). */
export interface TurnAnimation {
  /**
   * Keep foliate's own slide between the pages of a chapter, which also follows a finger. When false,
   * pages change at once and `play` animates the new one in.
   */
  slide: boolean;
  /**
   * Plays on the page (foliate's renderer) once a turn has landed. `side` is where the new page came from
   * on screen (1: the right). `chapter` is true when the turn went into another chapter. With `slide` on,
   * this is only called for chapter changes.
   */
  play?(page: HTMLElement, turn: { side: -1 | 1; chapter: boolean }): Animation | void;
}

/** Ambience on each shelf on the home page: light, movement in the background. */
export interface ShelfAmbience {
  /** Decorates one shelf's stage (`.stage`, position: relative). Returns a function that removes it. */
  mount?(stage: HTMLElement): () => void;
}

export interface Impls {
  open: OpenAnimation;
  turn: TurnAnimation;
  shelf: ShelfAmbience;
}
export type Slot = keyof Impls;

/** A module as listed in the registry: what it is, and how to load it. */
export type AnimationModule = {
  [S in Slot]: {
    /** Unique within its slot. "default" is the app's own animation and "none" turns the slot off. */
    id: string;
    slot: S;
    name: string;
    /** One line for the playground. */
    description?: string;
    /** Listed only when experimental animations are switched on (the `labs` preference). */
    experimental?: boolean;
    /** Loads the module's code; the default export is the slot's interface. */
    load: () => Promise<{ default: Impls[S] }>;
  };
}[Slot];

/** The preference that stores each slot's choice. */
export const SLOT_PREF = { open: "animOpen", turn: "animTurn", shelf: "animShelf" } as const;
export const SLOTS = Object.keys(SLOT_PREF) as Slot[];

export interface MotionEnv {
  /** Experimental modules are allowed (the `labs` preference). */
  labs: boolean;
  reducedMotion: boolean;
  lowPower: boolean;
}

/**
 * Which module a slot uses, given the stored choice: "none" under reduced motion or low power, the
 * choice when it is a module we know (and, if experimental, labs is on), else "default".
 */
export function resolveId(chosen: string | undefined, env: MotionEnv, known: (id: string) => { experimental?: boolean } | undefined): string {
  if (env.reducedMotion || env.lowPower) return "none";
  const m = chosen ? known(chosen) : undefined;
  return m && (!m.experimental || env.labs) ? chosen! : "default";
}
