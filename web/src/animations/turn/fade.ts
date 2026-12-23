/**
 * Fade (#18): pages change at once and the new one fades up, drifting a little from the side it came
 * from. Calmer than a slide, and nothing moves under your finger.
 */
import type { TurnAnimation } from "../slots";

const fade: TurnAnimation = {
  slide: false,
  play: (page, { side }) =>
    page.animate({ opacity: [0.15, 1], transform: [`translateX(${side * 2}%)`, "none"] }, { duration: 220, easing: "cubic-bezier(.2,.7,.2,1)" }),
};

export default fade;
