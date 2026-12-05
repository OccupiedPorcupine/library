/**
 * Opening a book (#9): the reader grows out of the book you opened. This only records where that
 * book is, as CSS variables on <html>; the reader's own CSS animation (transform and opacity, see
 * .reader in app.css) reads them when it mounts. Nothing waits for it, so the reader starts loading
 * on the same frame as before. Reduced motion gets a plain fade instead (also in CSS).
 */
const VARS = ["--open-dx", "--open-dy", "--open-s"] as const;
let lastUp = { x: 0, y: 0, t: -Infinity };
let clear = 0;

// Where the last tap or click landed: the origin when the caller has no element to point at
// (the cover in the details panel, a Continue reading card, a search hit).
if (typeof window !== "undefined") {
  addEventListener("pointerup", (e) => (lastUp = { x: e.clientX, y: e.clientY, t: performance.now() }), { capture: true, passive: true });
}

/** Call just before the reader mounts, with the element the book is opening from if there is one. */
export function markOpenOrigin(from?: Element | null) {
  const root = document.documentElement.style;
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
  clearTimeout(clear);
  if (!r) return VARS.forEach((v) => root.removeProperty(v));
  const w = innerWidth;
  const h = innerHeight;
  // Start as big as the book (at least a small card) with its centre on the book's centre.
  const s = Math.min(0.7, Math.max(0.12, r.width / w, r.height / h));
  root.setProperty("--open-dx", `${(r.left + r.width / 2 - w / 2).toFixed(1)}px`);
  root.setProperty("--open-dy", `${(r.top + r.height / 2 - h / 2).toFixed(1)}px`);
  root.setProperty("--open-s", s.toFixed(3));
  // A reader opened later by other means (Forward, a link) shouldn't fly in from a stale spot.
  clear = window.setTimeout(() => VARS.forEach((v) => root.removeProperty(v)), 600);
}
