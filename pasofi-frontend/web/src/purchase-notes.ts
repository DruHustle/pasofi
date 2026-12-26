// Notes that every tab of this browser shares. Tab storage would hide a purchase
// made in one tab from a sign-in that was started in another.
export const openExistingKey = 'pasofi-onesa-open-existing';
const cashCodeKey = 'pasofi.cashCode', cashCodeMs = 10 * 60_000;
// A request without an answer is given up after ten seconds; the rest is reserve.
const buyingKey = 'pasofi.buying', buyingMs = 15_000;
let buying = '', earlierCode: string | null = null;

/**
 * Runs before and after each customer request that can buy, pay for or redeem
 * something, so a sign-in that starts while one is under way notices it too.
 * Without an `outcome` the request starts now. A refusal is a clear answer that
 * nothing was made; after any other failure something may have been.
 */
export function notePurchase(path: string, method: string, outcome?: 'accepted' | 'refused' | 'unknown') {
  if (method === 'GET' || !/^\/api\/(?:orders|receipt-pairings|vouchers)(?:\/|$)/.test(path)) return;
  try {
    localStorage.removeItem(openExistingKey);
    if (!outcome) localStorage.setItem(buyingKey, buying = `${Date.now()}.${Math.random()}`);
    else if (localStorage.getItem(buyingKey) === buying) localStorage.removeItem(buyingKey);
    if (path === '/api/receipt-pairings') {
      if (!outcome) earlierCode = localStorage.getItem(cashCodeKey);
      if (outcome !== 'refused') localStorage.setItem(cashCodeKey, String(Date.now()));
      // No code was made now, but one from before may still be open.
      else if (earlierCode) localStorage.setItem(cashCodeKey, earlierCode);
      else localStorage.removeItem(cashCodeKey);
    }
    // Until the service has cancelled a code, an agent can still take money for it.
    else if (outcome === 'accepted' && /^\/api\/receipt-pairings\/[^/]+\/cancel$/.test(path)) localStorage.removeItem(cashCodeKey);
  } catch { /* Without shared storage the sign-in page always asks first. */ }
}
/** A purchase in any tab that the service has not answered yet. */
export function purchaseUnderWay() {
  const began = localStorage.getItem(buyingKey);
  return began !== null && Math.abs(Date.now() - parseInt(began, 10)) < buyingMs;
}
/** A code an agent may still be paid for. It closes after five minutes; the rest is reserve. */
export function cashCodeOpen() {
  const shown = localStorage.getItem(cashCodeKey);
  return shown !== null && Math.abs(Date.now() - Number(shown)) < cashCodeMs;
}
