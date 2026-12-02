/**
 * Pinch gestures for the reader: two fingers on a touch screen, a trackpad pinch (Chrome and
 * Firefox send ctrl+wheel, Safari sends gesture events). The browser's own page zoom is blocked
 * while this is attached, because zooming the whole reader breaks its layout and page swipes;
 * the reader zooms its content instead.
 */
/** A point in client (viewport) coordinates: the middle of two fingers, or the pointer. */
export interface Point {
  x: number;
  y: number;
}

export interface PinchHandlers {
  /** The pinch so far, as a factor of where it started (1 = no change), around `at` when known. */
  onChange: (scale: number, at?: Point) => void;
  onEnd: (scale: number, at?: Point) => void;
}

/** One notch of a mouse wheel is ±100 (±120 on Windows); a trackpad pinch sends small deltas. */
const WHEEL_NOTCH = 50;

export function watchPinch(target: Document | HTMLElement, h: PinchHandlers): () => void {
  let start = 0;
  let scale = 1;
  let touching = false;
  let wheelTimer = 0;
  let wheeling = false;
  let at: Point | undefined;

  const dist = (t: TouchList) => Math.hypot(t[0]!.clientX - t[1]!.clientX, t[0]!.clientY - t[1]!.clientY);

  const mid = (t: TouchList): Point => ({ x: (t[0]!.clientX + t[1]!.clientX) / 2, y: (t[0]!.clientY + t[1]!.clientY) / 2 });

  const touchStart = (e: Event) => {
    const t = (e as TouchEvent).touches;
    if (t.length !== 2) return;
    touching = true;
    start = dist(t) || 1;
    scale = 1;
    at = mid(t);
  };
  const touchMove = (e: Event) => {
    const t = (e as TouchEvent).touches;
    if (t.length < 2) return;
    // Two fingers: never let the browser zoom the page.
    if (e.cancelable) e.preventDefault();
    if (!touching) return touchStart(e);
    scale = dist(t) / start;
    at = mid(t);
    h.onChange(scale, at);
  };
  const touchEnd = (e: Event) => {
    if (!touching || (e as TouchEvent).touches.length >= 2) return;
    touching = false;
    if (Math.abs(scale - 1) > 0.04) h.onEnd(scale, at);
    else h.onChange(1);
  };

  // Safari: trackpad pinch on a Mac, and the zoom gesture on iOS (handled by touches there).
  const gesture = (e: Event) => {
    e.preventDefault();
    if (touching) return;
    const g = e as Event & { scale?: number; clientX?: number; clientY?: number };
    const s = g.scale ?? 1;
    if (g.clientX != null && g.clientY != null) at = { x: g.clientX, y: g.clientY };
    if (e.type === "gestureend") {
      if (Math.abs(s - 1) > 0.04) h.onEnd(s, at);
      else h.onChange(1);
    } else h.onChange(s, at);
  };

  // Chrome / Firefox: a trackpad pinch arrives as wheel events with ctrlKey held. Ctrl or Cmd
  // plus a mouse wheel zooms too (#43), a fixed step per notch so it isn't jumpy.
  const wheel = (e: Event) => {
    const w = e as WheelEvent;
    if (!w.ctrlKey && !w.metaKey) return;
    w.preventDefault();
    if (!wheeling) {
      wheeling = true;
      scale = 1;
    }
    at = { x: w.clientX, y: w.clientY };
    const dy = w.deltaMode === 1 ? w.deltaY * 16 : w.deltaY;
    scale *= Math.abs(dy) >= WHEEL_NOTCH ? Math.exp(-Math.sign(dy) * 0.18) : Math.exp(-dy / 120);
    h.onChange(scale, at);
    clearTimeout(wheelTimer);
    wheelTimer = window.setTimeout(() => {
      wheeling = false;
      h.onEnd(scale, at);
    }, 220);
  };

  const opts = { passive: false } as const;
  target.addEventListener("touchstart", touchStart, opts);
  target.addEventListener("touchmove", touchMove, opts);
  target.addEventListener("touchend", touchEnd);
  target.addEventListener("touchcancel", touchEnd);
  target.addEventListener("gesturestart", gesture, opts);
  target.addEventListener("gesturechange", gesture, opts);
  target.addEventListener("gestureend", gesture, opts);
  target.addEventListener("wheel", wheel, opts);
  return () => {
    clearTimeout(wheelTimer);
    target.removeEventListener("touchstart", touchStart);
    target.removeEventListener("touchmove", touchMove);
    target.removeEventListener("touchend", touchEnd);
    target.removeEventListener("touchcancel", touchEnd);
    target.removeEventListener("gesturestart", gesture);
    target.removeEventListener("gesturechange", gesture);
    target.removeEventListener("gestureend", gesture);
    target.removeEventListener("wheel", wheel);
  };
}
