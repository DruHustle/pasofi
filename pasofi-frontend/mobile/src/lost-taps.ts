// iPhone only. When new content appears on the page while a finger is down,
// WebKit takes the touch for a hover and never sends the click, so the button
// looks dead just as a screen finishes loading. This sends that one click.
// A short press that stayed where it was is always answered. Whether it was a
// scroll is read from the finger, never from a page or a map that moved itself.
const settleMs = 120, holdMs = 1500, slopPx = 10;
/** A page still gliding after a finger's push: the next touch stops it and presses nothing. */
const driftPx = 3, glidingMs = 100, glideGapMs = 500;
/** How long the phone's own click may follow, counted in turns so that a busy app cannot use the time up at once. */
const lateTurnMs = 100, lateTurns = 8;

export function rescueLostTaps(page: Document = document): () => void {
  let press: { button: HTMLButtonElement; x: number; y: number; dx: number; dy: number; at: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined, late: ReturnType<typeof setTimeout> | undefined, lateLeft = 0;
  let touched: Node | null = null, origin = { x: 0, y: 0 }, dragging = false, draggedAt = -Infinity;
  let glide: { scroller: Node; at: number } | null = null;
  const now = () => performance.now();
  // The finger's own time. A busy app handles a touch long after it happened.
  const timeOf = (event: Event) => event.timeStamp || now();
  const forgetLate = () => { clearTimeout(late); lateLeft = 0; };
  const awaitLate = () => { clearTimeout(late); if (lateLeft > 0) late = setTimeout(() => { lateLeft -= 1; awaitLate(); }, lateTurnMs); };
  const start = (event: TouchEvent) => {
    // A new touch is a new intention: nothing from the last one may act on it.
    clearTimeout(timer); forgetLate(); press = null; dragging = false; draggedAt = -Infinity;
    touched = event.target instanceof Node ? event.target : null;
    if (event.touches.length !== 1) return; // Pinching.
    const { clientX: x, clientY: y } = event.touches[0]; origin = { x, y };
    if (glide && touched && now() - glide.at < glidingMs && glide.scroller.contains(touched)) return; // Stopping a moving list.
    const button = event.target instanceof Element ? event.target.closest('button') : null;
    if (!button || button.disabled) return;
    const box = button.getBoundingClientRect();
    press = { button, x, y, dx: x - box.x, dy: y - box.y, at: timeOf(event) };
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0], distance = touch ? Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) : Infinity;
    if (distance > driftPx) dragging = true;
    if (distance > slopPx) press = null;
  };
  // WebKit takes the touch away as soon as its own scrolling begins.
  const drop = () => { press = null; dragging = true; };
  const scroll = (event: Event) => {
    const scroller = event.target instanceof Node ? event.target : page;
    const pushed = (dragging || now() - draggedAt < glidingMs) && scroller.contains(touched);
    if (!pushed && !(glide?.scroller === scroller && now() - glide.at < glideGapMs)) return; // The app or a map moved it.
    glide = { scroller, at: now() };
    if (pushed) press = null;
  };
  const end = (event: TouchEvent) => {
    const held = press; press = null;
    if (dragging) { dragging = false; draggedAt = now(); }
    if (!held || event.touches.length || event.defaultPrevented || timeOf(event) - held.at > holdMs) return;
    timer = setTimeout(() => {
      // Only the same button, still usable and with nothing over it. The app may have moved it since.
      const { button, dx, dy } = held, box = button.getBoundingClientRect();
      if (!button.isConnected || button.disabled || !button.contains(page.elementFromPoint(box.x + dx, box.y + dy))) return;
      lateLeft = lateTurns; awaitLate(); button.click();
    }, settleMs);
  };
  const click = (event: MouseEvent) => {
    if (!event.isTrusted) return;
    clearTimeout(timer);
    // The phone's own click came after all: the button has already acted.
    if (lateLeft > 0) { forgetLate(); event.preventDefault(); event.stopImmediatePropagation(); }
  };
  const quiet = { capture: true, passive: true };
  page.addEventListener('touchstart', start, quiet); page.addEventListener('touchmove', move, quiet);
  page.addEventListener('touchend', end, quiet); page.addEventListener('touchcancel', drop, quiet);
  page.addEventListener('scroll', scroll, quiet); page.addEventListener('click', click, true);
  return () => {
    clearTimeout(timer); forgetLate();
    page.removeEventListener('touchstart', start, true); page.removeEventListener('touchmove', move, true);
    page.removeEventListener('touchend', end, true); page.removeEventListener('touchcancel', drop, true);
    page.removeEventListener('scroll', scroll, true); page.removeEventListener('click', click, true);
  };
}
