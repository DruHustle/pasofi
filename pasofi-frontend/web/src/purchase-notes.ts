// Notes that every tab of this browser shares. Tab storage would hide a purchase
// made in one tab from a sign-in that was started in another.
export const openExistingKey = 'pasofi-onesa-open-existing';
// Each tab can wait for an agent with a code of its own, so each keeps its own note.
const cashCodePrefix = 'pasofi.cashCode.', cashCodeMs = 10 * 60_000;
// A request without an answer is given up after ten seconds; the rest is reserve.
const buyingPrefix = 'pasofi.buying.', buyingMs = 15_000;
const tabKey = 'pasofi.tab';

const stamp = () => `${Date.now()}.${Math.random()}`;
/** Survives a reload. A duplicated tab shares it, together with the code it copied. */
function cashCodeKey() {
  let tab = sessionStorage.getItem(tabKey);
  if (!tab) sessionStorage.setItem(tabKey, tab = stamp());
  return cashCodePrefix + tab;
}
// Without shared storage the sign-in page always asks first.
const attempt = (write: () => void) => { try { write(); } catch { /* Nothing was noted. */ } };

/**
 * Runs before each customer request that can buy, pay for or redeem something, so a
 * sign-in that starts while one is under way notices it too. Call the returned
 * function once it is over. A refusal is a clear answer that nothing was made;
 * after any other failure something may have been.
 */
export function notePurchase(path: string, method: string): (outcome: 'accepted' | 'refused' | 'unknown') => void {
  if (method === 'GET' || !/^\/api\/(?:orders|receipt-pairings|vouchers)(?:\/|$)/.test(path)) return () => {};
  const began = stamp(), underWay = buyingPrefix + began, asksForCode = path === '/api/receipt-pairings';
  let earlier: string | null = null;
  attempt(() => {
    localStorage.removeItem(openExistingKey);
    localStorage.setItem(underWay, began);
    if (asksForCode) { earlier = localStorage.getItem(cashCodeKey()); localStorage.setItem(cashCodeKey(), began); }
  });
  return outcome => attempt(() => {
    localStorage.removeItem(openExistingKey);
    localStorage.removeItem(underWay);
    const code = cashCodeKey();
    if (asksForCode) {
      if (outcome !== 'refused') localStorage.setItem(code, stamp());
      // No code was made now, but one from before may still be open.
      else if (localStorage.getItem(code) === began) { if (earlier) localStorage.setItem(code, earlier); else localStorage.removeItem(code); }
    }
    // Until the service has cancelled a code, an agent can still take money for it.
    else if (outcome === 'accepted' && /^\/api\/receipt-pairings\/[^/]+\/cancel$/.test(path)) localStorage.removeItem(code);
  });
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
