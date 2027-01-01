// A page that gives way to another one drops its requests, and some browsers report
// that as a lost connection. Nothing has failed then, so nobody may be told that it has.
const leavingForMs = 8_000;
let since = -Infinity;
/** Call just before this page is left on purpose; some browsers drop its requests before they say that it goes. */
export function leavingPage() { since = performance.now(); }
export const isLeavingPage = () => performance.now() - since < leavingForMs;
if (typeof window !== 'undefined') {
  addEventListener('beforeunload', leavingPage); addEventListener('pagehide', leavingPage);
  addEventListener('pageshow', () => { since = -Infinity; });
}
