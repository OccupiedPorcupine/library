/**
 * Page lift (#18, experimental): the new page is laid down like a leaf turned over, hinged on the spine
 * side and settling flat. A light stand-in for a page curl: foliate draws a chapter as one scrolling
 * frame, so there is no second page to curl over without forking its paginator.
 */
import type { TurnAnimation } from "../slots";

const lift: TurnAnimation = {
  slide: false,
  play(page, { side }) {
    const style = page.style;
    // Coming from the right, the spine is on the left.
    style.transformOrigin = side > 0 ? "0 50%" : "100% 50%";
    const anim = page.animate(
      {
        transform: [`perspective(1400px) rotateY(${side * -32}deg)`, "perspective(1400px) rotateY(0deg)"],
        opacity: [0.4, 1],
      },
      { duration: 340, easing: "cubic-bezier(.25,.8,.25,1)" },
    );
    anim.onfinish = anim.oncancel = () => style.removeProperty("transform-origin");
    return anim;
  },
};

export default lift;
