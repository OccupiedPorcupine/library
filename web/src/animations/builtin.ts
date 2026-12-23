/**
 * The modules every slot has without loading anything (#18): "default", the app's own animation, and
 * "none", which is what reduced motion and low power get. They ship in the shelf page's bundle so the
 * first book opens with no wait; every other module is a lazy chunk.
 */
import type { Impls, OpenAnimation, Slot, TurnAnimation } from "./slots";

/** The reader grows out of the book you opened (#9): as big as the book, centred on it, then full size. */
const openDefault: OpenAnimation = {
  play(reader, from) {
    const box = reader.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    let s = 0.96;
    if (from && box.width) {
      // At least a small card, at most most of the screen.
      s = Math.min(0.7, Math.max(0.12, from.width / box.width, from.height / box.height));
      dx = from.left + from.width / 2 - (box.left + box.width / 2);
      dy = from.top + from.height / 2 - (box.top + box.height / 2);
    }
    const easing = "cubic-bezier(0.2, 0.75, 0.25, 1)";
    return reader.animate(
      [
        { offset: 0, opacity: 0, transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${s.toFixed(3)})`, easing },
        { offset: 0.45, opacity: 1, easing },
        { offset: 1, opacity: 1, transform: "none" },
      ],
      220,
    );
  },
};

/** A plain fade: what reduced motion has always had for opening a book. */
const openNone: OpenAnimation = {
  play: (reader) => reader.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" }),
};

/** Pages slide within a chapter (foliate's own), and a new chapter slides in from the side you turned to. */
const turnDefault: TurnAnimation = {
  slide: true,
  play: (page, { side, chapter }) =>
    chapter
      ? page.animate(
          [
            { transform: `translateX(${side * 38}%)`, opacity: 0.35 },
            { transform: "translateX(0)", opacity: 1 },
          ],
          { duration: 360, easing: "cubic-bezier(0.22, 0.8, 0.2, 1)" },
        )
      : undefined,
};

export const BUILTIN: { [S in Slot]: Record<"default" | "none", Impls[S]> } = {
  open: { default: openDefault, none: openNone },
  turn: { default: turnDefault, none: { slide: false } },
  // The shelves themselves are the default; ambience modules add to them.
  shelf: { default: {}, none: {} },
};
