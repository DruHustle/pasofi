// A redeemed voucher signs this phone in at the hotspot by itself, and that leaves
// this page for the router's own. A phone on mobile data, or an iPhone with Private
// Relay, reaches our public server under the router's name instead, and the browser
// then puts a certificate warning in this page's place. So the router is asked first.
const routerOrigin = 'https://login.pasofi.mobile.onesa.eu', checkTimeoutMs = 4_000;

/** Whether the browser may ask for a local address without a question to the customer. */
async function mayAsk(): Promise<boolean> {
  // Chrome asks its user before a page fetches from a local address, which the router's is.
  // Nobody should answer that to redeem a voucher. Leaving for the router's page needs no such permission.
  for (const name of ['local-network', 'local-network-access']) {
    try { return (await navigator.permissions.query({ name: name as PermissionName })).state === 'granted'; }
    catch { /* This browser does not know the permission by this name. */ }
  }
  return true;
}

/** Resolves false only when this phone certainly does not reach the hotspot's router. */
export async function routerReachable(): Promise<boolean> {
  if ((navigator as Navigator & { connection?: { type?: string } }).connection?.type === 'cellular') return false;
  if (!await mayAsk()) return true;
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), checkTimeoutMs);
  let policyBlocked = false;
  const blocked = (event: SecurityPolicyViolationEvent) => { if (event.blockedURI.startsWith(routerOrigin)) policyBlocked = true; };
  document.addEventListener('securitypolicyviolation', blocked);
  try {
    await fetch(routerOrigin + '/pasofi.css', { mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal });
    return true;
  } catch {
    // The violation event is queued separately and can arrive just after the failure.
    await new Promise(resolve => setTimeout(resolve, 100));
    return policyBlocked;
  } finally {
    clearTimeout(timer);
    document.removeEventListener('securitypolicyviolation', blocked);
  }
}
