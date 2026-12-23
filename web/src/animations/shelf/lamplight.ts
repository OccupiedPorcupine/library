/**
 * Lamplight (#18, experimental): a warm pool of light drifts slowly along each shelf, behind the books.
 * One layer per mounted shelf, moved and dimmed on the compositor (transform and opacity), so it costs
 * no layout or paint while it runs. Shelves far off screen aren't mounted, so they carry no light.
 */
import type { ShelfAmbience } from "../slots";

const lamplight: ShelfAmbience = {
  mount(stage) {
    const lamp = document.createElement("div");
    lamp.className = "stage__lamp";
    lamp.setAttribute("aria-hidden", "true");
    Object.assign(lamp.style, {
      position: "absolute",
      inset: "0 0 var(--floor)",
      pointerEvents: "none",
      background: "radial-gradient(28% 60% at 50% 55%, var(--glow), transparent 75%)",
      opacity: "0",
    });
    // Behind the books, in front of the wall.
    stage.insertBefore(lamp, stage.querySelector(".stage__books"));
    const anim = lamp.animate(
      { transform: ["translateX(-18%)", "translateX(18%)"], opacity: [0.16, 0.32] },
      // Each shelf starts at a different point, so they don't move in step.
      { duration: 11000, delay: -Math.random() * 11000, direction: "alternate", iterations: Infinity, easing: "ease-in-out" },
    );
    return () => {
      anim.cancel();
      lamp.remove();
    };
  },
};

export default lamplight;
