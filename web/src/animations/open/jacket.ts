/**
 * Dust jacket (#18): the reader starts as the book itself, in the book's own shape, turned away on its
 * spine like a jacket flap, then swings round to face you as it grows to fill the screen.
 * Transform and opacity only; the hinge (transform-origin) is set for the animation and removed after.
 */
import type { OpenAnimation } from "../slots";

const jacket: OpenAnimation = {
  play(reader, from) {
    const b = reader.getBoundingClientRect();
    if (!b.width || !b.height) return;
    // A tap point or nothing at all: a book-sized card centred there (or in the middle).
    const cx = from ? from.x + from.width / 2 : b.x + b.width / 2;
    const cy = from ? from.y + from.height / 2 : b.y + b.height / 2;
    const w = Math.max(from?.width ?? 0, b.width * 0.16);
    const h = Math.min(b.height, Math.max(from?.height ?? 0, w * 1.5));
    const sx = w / b.width;
    const sy = h / b.height;
    // Hinged on the book's left edge (its spine, seen from the front).
    const tx = cx - w / 2 - b.x;
    const ty = cy - (b.y + b.height / 2);
    const style = reader.style;
    style.transformOrigin = "0 50%";
    const anim = reader.animate(
      [
        { opacity: 0, transform: `translate(${tx}px,${ty}px) perspective(900px) rotateY(70deg) scale(${sx},${sy})` },
        { opacity: 1, offset: 0.3 },
        { opacity: 1, transform: "translate(0px,0px) perspective(900px) rotateY(0deg) scale(1,1)" },
      ],
      { duration: 460, easing: "cubic-bezier(.2,.7,.2,1)" },
    );
    const done = () => style.removeProperty("transform-origin");
    anim.onfinish = anim.oncancel = done;
    return anim;
  },
};

export default jacket;
