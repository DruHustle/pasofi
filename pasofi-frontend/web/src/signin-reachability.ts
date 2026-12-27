import { hotspotPortal } from './api';

// Customer sign-in opens on auth.onesa.eu. A phone that is not online reaches it
// only where the router and the gateway pass that one host through. Where they do
// not (an older router setup, a phone with its own DNS), Sign in would leave PasoFi
// for a page that cannot load. Check it first and keep the customer here with a
// way forward. The check uses the sign-in host itself, so it needs no setting: it
// answers the same through the pass-through as on the open internet.
const signInOrigin = 'https://auth.onesa.eu';
const checkTimeoutMs = 4000;

export class SignInNeedsInternetError extends Error {
  constructor() { super('sign_in_needs_internet'); this.name = 'SignInNeedsInternetError'; }
}

/**
 * Resolves false only when the sign-in host definitely refuses the connection,
 * which is how a router without the pass-through answers before login. A slow link, or a page served
 * with an older security policy, still goes on to the sign-in page as before.
 */
export async function signInPageReachable(): Promise<boolean> {
  if (!hotspotPortal) return true;
  const controller = new AbortController();
  let undecided = false;
  const timer = setTimeout(() => { undecided = true; controller.abort(); }, checkTimeoutMs);
  const policyBlocked = (event: SecurityPolicyViolationEvent) => { if (event.blockedURI.startsWith(signInOrigin)) undecided = true; };
  document.addEventListener('securitypolicyviolation', policyBlocked);
  try {
    await fetch(signInOrigin + '/test', { mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal });
    return true;
  } catch {
    // The violation event is queued separately and can arrive just after the failure.
    if (!undecided) await new Promise(resolve => setTimeout(resolve, 100));
    return undecided;
  } finally {
    clearTimeout(timer);
    document.removeEventListener('securitypolicyviolation', policyBlocked);
  }
}

/**
 * The message for a failed sign-in or sign-up; `fallback` covers every other failure.
 * What a guest bought stays in this window, so a guest is never sent to another browser.
 */
export function signInProblem(error: unknown, fallback: string, guest = false) {
  return error instanceof SignInNeedsInternetError
    ? guest ? 'Sign-in needs internet, and this phone isn’t online yet. Connect first, then sign in here to keep what you bought.' : `Sign-in needs internet, and this phone isn’t online yet. Turn off Wi-Fi, open ${location.host} in your browser with mobile data and sign in, then join PasoFi again. Vouchers work here without signing in.`
    : fallback;
}
