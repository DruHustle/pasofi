// A redeemed voucher signs this phone in at the hotspot by itself, and that leaves
// this page for the router's own. A phone on mobile data, or an iPhone with Private
// Relay, reaches our public server under the router's name instead, and the browser
// then puts a certificate warning in this page's place. So the router is asked first.
export const routerOrigin = 'https://login.pasofi.mobile.onesa.eu';
const checkTimeoutMs = 4_000;
/** 'perhaps': the browser may not ask, or the router is slow, and the phone is not on mobile data. */
export type RouterAnswer = 'yes' | 'no' | 'perhaps';
/**
 * The router's page about this phone. The router knows which hotspot it is, and its page links
 * back to Connect to Wi-Fi with that hotspot. The mark asks it to follow that link by itself;
 * a page that does not know the mark shows the link for a tap.
 */
export const routerStatusPage = routerOrigin + '/status', routerConnectPage = routerStatusPage + '#connect';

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

/**
 * The phone's own default network. It decides only when the router gave no answer: Android's
 * Wi-Fi sign-in window uses the hotspot while the phone itself still counts as on mobile data.
 */
const onMobileData = () => (navigator as Navigator & { connection?: { type?: string } }).connection?.type === 'cellular';

/** Whether this phone reaches the hotspot's router. */
export async function askRouter(): Promise<RouterAnswer> {
  if (!await mayAsk()) return onMobileData() ? 'no' : 'perhaps';
  let undecided = false;
  const controller = new AbortController(), timer = setTimeout(() => { undecided = true; controller.abort(); }, checkTimeoutMs);
  const blocked = (event: SecurityPolicyViolationEvent) => { if (event.blockedURI.startsWith(routerOrigin)) undecided = true; };
  document.addEventListener('securitypolicyviolation', blocked);
  try {
    await fetch(routerOrigin + '/pasofi.css', { mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal });
    return 'yes';
  } catch {
    // The violation event is queued separately and can arrive just after the failure.
    await new Promise(resolve => setTimeout(resolve, 100));
    return undecided && !onMobileData() ? 'perhaps' : 'no';
  } finally {
    clearTimeout(timer);
    document.removeEventListener('securitypolicyviolation', blocked);
  }
}
