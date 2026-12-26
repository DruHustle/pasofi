// Set once the customer has chosen to open their account without the guest
// purchases in this app. It names that guest, so it can apply to no other.
export const leaveGuestKey = 'pasofi.leaveGuest';

let underWay = 0;
/** A purchase that has no answer yet. */
export const purchaseUnderWay = () => underWay > 0;

/**
 * Runs before each request that can buy, pay for or redeem something: that choice
 * did not cover it. Call the returned function once there is an answer.
 */
export function notePurchase(path: string, method = 'GET') {
  if (method.toUpperCase() === 'GET' || !/^\/api\/(?:orders|receipt-pairings|vouchers)(?:\/|$)/.test(path)) return () => {};
  try { sessionStorage.removeItem(leaveGuestKey); } catch { /* Nothing was noted. */ }
  underWay++;
  let open = true;
  return () => { if (open) underWay--; open = false; };
}
