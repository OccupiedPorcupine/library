/**
 * The modules every slot has without loading anything (#18): "default", the app's own animation, and
 * "none", which is what reduced motion and low power get. They ship in the shelf page's bundle so the
 * first book opens with no wait; every other module is a lazy chunk.
 */
import type { Impls, OpenAnimation, Slot, TurnAnimation } from "./slots";

/** The reader grows out of the book you opened (#9), then settles at full size. */
const openDefault: OpenAnimation = {
  play(reader, from) {
    const b = reader.getBoundingClientRect();
    // As big as the book (at least a small card) with its centre on the book's centre.
    const s = from && b.width ? Math.min(0.7, Math.max(0.12, from.width / b.width, from.height / b.height)) : 0.96;
    const dx = from ? from.x + from.width / 2 - b.x - b.width / 2 : 0;
    const dy = from ? from.y + from.height / 2 - b.y - b.height / 2 : 0;
    const easing = "cubic-bezier(.2,.75,.25,1)";
    return reader.animate(
      [
        { opacity: 0, transform: `translate(${dx}px,${dy}px) scale(${s})`, easing },
        { offset: 0.45, opacity: 1, easing },
        { opacity: 1, transform: "none" },
      ],
      220,
    );
  },
};

/** A plain fade: what reduced motion has always had for opening a book. */
const openNone: OpenAnimation = {
  play: (reader) => reader.animate({ opacity: [0, 1] }, { duration: 180, easing: "ease-out" }),
};

/** Pages slide within a chapter (foliate's own), and a new chapter slides in from the side you turned to. */
const turnDefault: TurnAnimation = {
  slide: true,
  play: (page, { side, chapter }) =>
    chapter ? page.animate({ transform: [`translateX(${side * 38}%)`, "none"], opacity: [0.35, 1] }, { duration: 360, easing: "cubic-bezier(.22,.8,.2,1)" }) : undefined,
};

export const BUILTIN: { [S in Slot]: Record<"default" | "none", Impls[S]> } = {
  open: { default: openDefault, none: openNone },
  turn: { default: turnDefault, none: { slide: false } },
  // The shelves themselves are the default; ambience modules add to them.
  shelf: { default: {}, none: {} },
};
