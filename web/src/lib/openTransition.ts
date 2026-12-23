/**
 * Opening a book (#9): the reader appears from the book you opened. markOpenOrigin records where that
 * book is; the reader calls playOpen as it mounts, before its first paint, and the "open" animation
 * module (#18, see animations/) plays from there (transform and opacity only). Nothing waits for it, so
 * the reader starts loading on the same frame as before. Reduced motion gets a plain fade instead.
 */
import { animation } from "../animations/runtime";

let lastUp = { x: 0, y: 0, t: -Infinity };
let origin: { r: DOMRect | undefined; t: number } | null = null;

// Where the last tap or click landed: the origin when the caller has no element to point at
// (the cover in the details panel, a Continue reading card, a search hit).
if (typeof window !== "undefined") {
  addEventListener("pointerup", (e) => (lastUp = { x: e.clientX, y: e.clientY, t: performance.now() }), { capture: true, passive: true });
}

/** Call just before the reader mounts, with the element the book is opening from if there is one. */
export function markOpenOrigin(from?: Element | null) {
  let r = from?.getBoundingClientRect();
  if (!r?.width) {
    const focused = document.activeElement;
    r =
      performance.now() - lastUp.t < 1500
        ? new DOMRect(lastUp.x, lastUp.y, 0, 0)
        : focused && focused !== document.body
          ? focused.getBoundingClientRect()
          : undefined;
  }
  origin = { r, t: performance.now() };
}

/** The reader is mounting: play the opening animation on it. */
export function playOpen(reader: HTMLElement) {
  // A reader opened later by other means (Forward, a link) shouldn't fly in from a stale spot.
  const r = origin && performance.now() - origin.t < 600 ? origin.r : undefined;
  origin = null;
  animation("open").play(reader, r ?? null);
}
