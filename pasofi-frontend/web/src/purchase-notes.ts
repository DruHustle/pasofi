// Notes that every tab of this browser shares. Tab storage would hide a purchase
// made in one tab from a sign-in that was started in another.
export const openExistingKey = 'pasofi-onesa-open-existing';
// Several codes can wait for an agent, one in each tab, so each request keeps its own note.
const cashCodePrefix = 'pasofi.cashCode.', cashCodeMs = 10 * 60_000;
// A request without an answer is given up after ten seconds; the rest is reserve.
const buyingPrefix = 'pasofi.buying.', buyingMs = 15_000;

const stamp = () => `${Date.now()}.${Math.random()}`;
// Without shared storage the sign-in page always asks first.
const attempt = (write: () => void) => { try { write(); } catch { /* Nothing was noted. */ } };

/**
 * Runs before each customer request that can buy, pay for or redeem something, so a
 * sign-in that starts while one is under way notices it too. Call the returned
 * function once it is over. A refusal is a clear answer that nothing was made;
 * after any other failure something may have been.
 */
export function notePurchase(path: string, method: string, requestKey: string | null = null): (outcome: 'accepted' | 'refused' | 'unknown') => void {
  if (method === 'GET' || !/^\/api\/(?:orders|receipt-pairings|vouchers)(?:\/|$)/.test(path)) return () => {};
  const began = stamp(), underWay = buyingPrefix + began, asksForCode = path === '/api/receipt-pairings', code = cashCodePrefix + requestKey;
  let earlier: string | null = null;
  attempt(() => {
    localStorage.removeItem(openExistingKey);
    localStorage.setItem(underWay, began);
    if (asksForCode) { earlier = localStorage.getItem(code); localStorage.setItem(code, began); }
  });
  return outcome => attempt(() => {
    localStorage.removeItem(openExistingKey);
    localStorage.removeItem(underWay);
    if (asksForCode) {
      if (outcome !== 'refused') localStorage.setItem(code, stamp());
      // No code was made now, but the same request may have made one before.
      else if (localStorage.getItem(code) === began) { if (earlier) localStorage.setItem(code, earlier); else localStorage.removeItem(code); }
    }
  });
}
/** Call only once the service has closed this code. Until then an agent can still take money for it. */
export const forgetCashCode = (requestKey: string) => { attempt(() => localStorage.removeItem(cashCodePrefix + requestKey)); forgetOpenCashCode(requestKey); };
// A cash code is kept in the tab that asked for it. This note brings it back after that tab was closed, so that
// Buy shows the code an agent may be selling already, not a second one. It never holds the code itself.
const openCodeKey = 'pasofi.openCashCode', openCodeMs = 5 * 60_000;
export type OpenCashCode = { customerId: string; bundleId: string; pairingId: string; key: string; payload: string };
type NotedCashCode = OpenCashCode & { at: number };
function notedCashCode(): NotedCashCode | null {
  try {
    const note = JSON.parse(localStorage.getItem(openCodeKey) ?? 'null') as NotedCashCode | null;
    return note && [note.customerId, note.bundleId, note.pairingId, note.key, note.payload].every(value => typeof value === 'string') && Math.abs(Date.now() - note.at) < openCodeMs ? note : null;
  } catch { return null; }
}
export function noteOpenCashCode(code: OpenCashCode) {
  // Showing the code again does not make it last longer.
  if (notedCashCode()?.key !== code.key) attempt(() => localStorage.setItem(openCodeKey, JSON.stringify({ ...code, at: Date.now() })));
}
/** The code this customer asked for in the last five minutes, if it was for this bundle. */
export function openCashCode(customerId: string, bundleId: string): OpenCashCode | null {
  const note = notedCashCode();
  return note && note.customerId === customerId && note.bundleId === bundleId ? note : null;
}
/** By its request key or its pairing. Without either: whichever there is, for somebody else may use this browser next. */
export function forgetOpenCashCode(which?: string) {
  attempt(() => { const note = which ? notedCashCode() : null; if (!which || note?.key === which || note?.pairingId === which) localStorage.removeItem(openCodeKey); });
}
function anyRecent(prefix: string, ms: number) {
  let recent = false;
  for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) {
    if (Math.abs(Date.now() - parseInt(localStorage.getItem(key) ?? '', 10)) < ms) recent = true;
    else localStorage.removeItem(key);
  }
  return recent;
}
/** A purchase in any tab that the service has not answered yet. */
export const purchaseUnderWay = () => anyRecent(buyingPrefix, buyingMs);
/** A code, in any tab, that an agent may still be paid for. It closes after five minutes; the rest is reserve. */
export const cashCodeOpen = () => anyRecent(cashCodePrefix, cashCodeMs);
