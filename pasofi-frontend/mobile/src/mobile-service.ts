import { useCallback, useEffect, useRef, useState } from 'react';
import { apiRead, mobileApiConfigured, usesNativeCustomerApi } from './api';
import { messageFor, type Capabilities } from './business';
import { useKeepAsking } from './keep-asking';
import { guestSessionHere, onSessionChange } from './session';

// Share only the public deployment check across app screens. Customer sessions,
// purchases and credentials still belong to the freshly mounted account view.
const reuseForMs = 15_000;
type ServiceSnapshot = { capabilities: Capabilities | null; loading: boolean; message: string; receivedAt: number; rechecking?: boolean };
// The welcome time or a bundle ending stops this app as well as the browser. Then
// only the router's own sign-in window still opens, from the phone's Wi-Fi settings.
const reconnectHint = 'If this phone is on PasoFi Wi-Fi, open Wi-Fi in your phone’s settings and choose PasoFi. The sign-in window opens there.';
// That window does not know a bundle bought here without an account, so it first has to go on one.
const signUpHint = 'Turn on mobile data, sign up here, then turn it off and sign in in the PasoFi Wi-Fi window.';
const unreachable = (what: string) => `${what} ${guestSessionHere() ? signUpHint : reconnectHint} You can still browse bundles and help.`;
export type MobileService = ServiceSnapshot & { qualified: boolean; ensureFresh: () => void; refresh: () => void };
const qualifiedCapabilities = (value: Capabilities | null) => !!value && value.mobileCookies === true
  && (!usesNativeCustomerApi || value.nativeCustomerApiVersion === 1);

export function useMobileService(accountOpen: boolean): MobileService {
  const [snapshot, setSnapshot] = useState<ServiceSnapshot>({ capabilities: null, loading: mobileApiConfigured, message: '', receivedAt: 0 });
  const current = useRef(snapshot), request = useRef<AbortController | null>(null), mounted = useRef(false);
  const activeAccount = useRef(accountOpen); activeAccount.current = accountOpen;
  const load = useCallback((force = false, quiet = false) => {
    if (!mobileApiConfigured) return;
    const age = Date.now() - current.current.receivedAt;
    if (!force && (request.current || (current.current.capabilities && age >= 0 && age < reuseForMs))) return;
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    const publish = (value: ServiceSnapshot) => { current.current = value; if (mounted.current) setSnapshot(value); };
    const active = () => mounted.current && request.current === controller && !controller.signal.aborted;
    // Moving between screens of an open, qualified account rechecks behind the
    // last screen, which MobileCustomer keeps visible but inactive. Every other
    // check, and any failed recheck, removes the account until it is confirmed.
    // A repeat after a failure leaves the explanation in place until there is an answer.
    if (quiet) { /* nothing to show yet */ }
    else if (!force && activeAccount.current && qualifiedCapabilities(current.current.capabilities)) publish({ ...current.current, receivedAt: 0, rechecking: true });
    else publish({ capabilities: null, loading: true, message: '', receivedAt: 0 });
    const timeout = setTimeout(() => {
      if (!active()) return;
      controller.abort(); request.current = null;
      publish({ capabilities: null, loading: false, message: unreachable('PasoFi did not respond in time.'), receivedAt: 0 });
    }, 12000);
    void apiRead<Capabilities>('/api/capabilities', controller.signal).then(value => {
      if (!value || typeof value !== 'object') throw Error('invalid_capabilities');
      if (active()) publish({ capabilities: value, loading: false, message: '', receivedAt: Date.now() });
    }).catch(error => {
      if (active()) publish({ capabilities: null, loading: false, message: messageFor(error, unreachable('PasoFi could not be reached.'), { readOnly: true }), receivedAt: 0 });
    }).finally(() => {
      clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    });
  }, []);
  const ensureFresh = useCallback(() => load(), [load]);
  const refresh = useCallback(() => load(true), [load]);
  useEffect(() => {
    mounted.current = true; ensureFresh();
    const returned = () => {
      if (activeAccount.current && qualifiedCapabilities(current.current.capabilities)) {
        // A system-browser or PaymentSheet return must not discard an active
        // sign-in, recovery form or verified-payment callback. Recheck this
        // public snapshot at the next deliberate navigation instead. Session
        // changes and explicit retries still invalidate the account immediately.
        current.current = { ...current.current, receivedAt: 0 };
        setSnapshot(current.current);
      } else refresh();
    };
    const foreground = () => { if (!document.hidden) returned(); };
    const stopSession = onSessionChange(refresh);
    document.addEventListener('visibilitychange', foreground);
    window.addEventListener('online', returned);
    return () => {
      mounted.current = false; request.current?.abort(); request.current = null;
      stopSession(); document.removeEventListener('visibilitychange', foreground); window.removeEventListener('online', returned);
    };
  }, [ensureFresh, refresh]);
  // An open account must not wait for a tap once the line is back.
  useKeepAsking(accountOpen && !snapshot.loading && !snapshot.capabilities && !!snapshot.message, async () => load(false, true));
  const qualified = qualifiedCapabilities(snapshot.capabilities);
  return { ...snapshot, qualified, ensureFresh, refresh };
}
