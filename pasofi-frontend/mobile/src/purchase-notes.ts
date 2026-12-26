// Set once the customer has chosen to open their account without the guest
// purchases in this app. It names that guest, so it can apply to no other.
export const leaveGuestKey = 'pasofi.leaveGuest';

/** Runs before each request that can buy, pay for or redeem something: that choice did not cover it. */
export function notePurchase(path: string, method = 'GET') {
  if (method.toUpperCase() === 'GET' || !/^\/api\/(?:orders|receipt-pairings|vouchers)(?:\/|$)/.test(path)) return;
  try { sessionStorage.removeItem(leaveGuestKey); } catch { /* Nothing was noted. */ }
}
