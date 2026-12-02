/**
 * Two-finger sideways trackpad swipes turn pages: one page per gesture, then wait for the gesture's
 * momentum to die down. Shared by the EPUB reader and the paged PDF reader.
 * Returns the wheel handler, so it can also be attached inside an iframe's document.
 */
export function wheelSwipe(turn: (side: -1 | 1) => void, canTurn: (side: -1 | 1) => boolean = () => true): (e: WheelEvent) => void {
  let acc = 0;
  let lockedUntil = 0;
  let idle = 0;
  return (e) => {
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    const side = e.deltaX > 0 ? 1 : -1;
    // Zoomed in, the page pans first; only a swipe that starts at its edge turns.
    if (!canTurn(side) && acc === 0) return;
    e.preventDefault();
    clearTimeout(idle);
    idle = window.setTimeout(() => (acc = 0), 180);
    const now = performance.now();
    if (now < lockedUntil) return void (lockedUntil = now + 180);
    acc += e.deltaX;
    if (Math.abs(acc) < 50) return;
    turn(acc > 0 ? 1 : -1);
    acc = 0;
    lockedUntil = now + 450;
  };
}
