// A page that gives way to another one drops its requests, and some browsers report
// that as a lost connection. Nothing has failed then, so nobody may be told that it has.
const leavingForMs = 8_000;
let since = -Infinity, toRouter = false;
const leaving = () => { since = performance.now(); };
/** Call just before this page is left for the router's; some browsers drop its requests before they say that it goes. */
export function leavingPage() { leaving(); toRouter = true; }
export const isLeavingPage = () => performance.now() - since < leavingForMs;
/** A request that was sent at `began` has been answered. Sent on the way to the router's page, it shows that this page still works. */
export function requestAnswered(began: number) { if (began > since) toRouter = false; }
/**
 * Away from PasoFi Wi-Fi the router's page never answers, and Safari refuses every request of this page while
 * it waits for that one. After a while the way there is given up, and this page works again. True: ask once more.
 */
export function stayOnPage() {
  if (!toRouter || isLeavingPage()) return false;
  toRouter = false; window.stop(); for (const told of stays) told(); return true;
}
const stays = new Set<() => void>();
/** Calls back when the router's page did not answer and this one stays. Returns how to end that. */
export function onStay(told: () => void) { stays.add(told); return () => { stays.delete(told); }; }
if (typeof window !== 'undefined') {
  addEventListener('beforeunload', leaving); addEventListener('pagehide', leaving);
  addEventListener('pageshow', () => { since = -Infinity; toRouter = false; });
}
