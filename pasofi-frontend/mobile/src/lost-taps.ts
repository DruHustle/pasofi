// iPhone only. When new content appears on the page while a finger is down,
// WebKit takes the touch for a hover and never sends the click, so the button
// looks dead just as a screen finishes loading. This sends that one click.
const settleMs = 120, lateMs = 800, holdMs = 1500, slopPx = 10, scrollMs = 100;

export function rescueLostTaps(page: Document = document): () => void {
  let press: { button: HTMLButtonElement; x: number; y: number; at: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined, rescuedAt = -Infinity, scrolledAt = -Infinity;
  const now = () => performance.now();
  const start = (event: TouchEvent) => {
    // A new touch is a new intention: nothing from the last one may act on it.
    clearTimeout(timer); rescuedAt = -Infinity; press = null;
    if (event.touches.length !== 1 || now() - scrolledAt < scrollMs) return; // Pinching, or stopping a moving list.
    const button = event.target instanceof Element ? event.target.closest('button') : null;
    if (button && !button.disabled) press = { button, x: event.touches[0].clientX, y: event.touches[0].clientY, at: now() };
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (press && (!touch || Math.hypot(touch.clientX - press.x, touch.clientY - press.y) > slopPx)) press = null;
  };
  const drop = () => { press = null; };
  const scroll = () => { scrolledAt = now(); press = null; };
  const end = (event: TouchEvent) => {
    const held = press; press = null;
    if (!held || event.touches.length || event.defaultPrevented || now() - held.at > holdMs) return;
    timer = setTimeout(() => {
      // Only the same button, still usable and still under the finger.
      const { button, x, y } = held;
      if (!button.isConnected || button.disabled || !button.contains(page.elementFromPoint(x, y))) return;
      rescuedAt = now(); button.click();
    }, settleMs);
  };
  const click = (event: MouseEvent) => {
    if (!event.isTrusted) return;
    clearTimeout(timer);
    // The phone's own click came after all: the button has already acted.
    if (now() - rescuedAt < lateMs) { rescuedAt = -Infinity; event.preventDefault(); event.stopImmediatePropagation(); }
  };
  const quiet = { capture: true, passive: true };
  page.addEventListener('touchstart', start, quiet); page.addEventListener('touchmove', move, quiet);
  page.addEventListener('touchend', end, quiet); page.addEventListener('touchcancel', drop, quiet);
  page.addEventListener('scroll', scroll, quiet); page.addEventListener('click', click, true);
  return () => {
    clearTimeout(timer);
    page.removeEventListener('touchstart', start, true); page.removeEventListener('touchmove', move, true);
    page.removeEventListener('touchend', end, true); page.removeEventListener('touchcancel', drop, true);
    page.removeEventListener('scroll', scroll, true); page.removeEventListener('click', click, true);
  };
}
