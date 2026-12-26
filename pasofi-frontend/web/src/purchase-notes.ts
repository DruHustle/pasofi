// Notes that every tab of this browser shares. Tab storage would hide a purchase
// made in one tab from a sign-in that was started in another.
export const openExistingKey = 'pasofi-onesa-open-existing';
const cashCodeKey = 'pasofi.cashCode', cashCodeMs = 10 * 60_000;

/**
 * Runs before and after each customer request that can buy, pay for or redeem
 * something, so a sign-in that starts while one is under way notices it too.
 * `done` means the service accepted the request.
 */
export function notePurchase(path: string, method: string, done = false) {
  if (method === 'GET' || !/^\/api\/(?:orders|receipt-pairings|vouchers)(?:\/|$)/.test(path)) return;
  try {
    localStorage.removeItem(openExistingKey);
    if (path === '/api/receipt-pairings') localStorage.setItem(cashCodeKey, String(Date.now()));
    // Until the service has cancelled a code, an agent can still take money for it.
    else if (done && /^\/api\/receipt-pairings\/[^/]+\/cancel$/.test(path)) localStorage.removeItem(cashCodeKey);
  } catch { /* Without shared storage the sign-in page always asks first. */ }
}
/** A code an agent may still be paid for. It closes after five minutes; the rest is reserve. */
export function cashCodeOpen() {
  const shown = localStorage.getItem(cashCodeKey);
  return shown !== null && Math.abs(Date.now() - Number(shown)) < cashCodeMs;
}
