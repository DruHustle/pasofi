import { useEffect, useRef, useState } from 'react';
import { Browser } from '@capacitor/browser';
import { flowKey, prepareNativeSignIn, startNativeSignIn, verifiedCallback, type NativeRegistration } from './native-oidc';
import { nativePlatform, deliverAppleCallback } from './native-oidc-ui';
import type { CustomerTab } from './CustomerAccess';
import { api, mobileApiOrigin } from './api';
import { readCustomerSession } from './session';
import RegistrationLink from './RegistrationLink';
import { openStaffWorkspace, staffAvailable } from './staff-here';
import { androidSignInReturnVerified, authenticateWithAppleBrowser } from './native-api';

export default function OnesaSignIn({ close, destination, managedReturnReady = true, resumeRegistration=false, usedRegistration, signUp = false, openNow = false, signingIn = false, opened, staffOpened }: { destination: CustomerTab; close: () => void; managedReturnReady?: boolean; resumeRegistration?:boolean; usedRegistration:()=>void; signUp?: boolean; openNow?: boolean; signingIn?: boolean; opened: () => void; staffOpened: () => void }) {
  const [available, setAvailable] = useState(false), [loading, setLoading] = useState(true);
  const [native,setNative] = useState<NativeRegistration | null>(null);
  const platform=nativePlatform();
  const direct=Boolean(managedReturnReady && native && platform && native[platform]);
  const [openingPage, setBusy] = useState(false), [message, setMessage] = useState(''), [attempt, setAttempt] = useState(0);
  const [browserFailed, setBrowserFailed] = useState(false);
  const busy = openingPage || signingIn;
  // Purchases made in this app before signing in stay with the customer.
  const [guest, setGuest] = useState<string>();
  const keepsPurchases = !!guest && native?.claimGuest === true;
  const [browserRetry, setBrowserRetry] = useState(false);
  const canUseSystemBrowser = platform === 'ios' && native?.verifiedCallback === verifiedCallback;
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setAvailable(false); setMessage(''); setBrowserFailed(false); setBrowserRetry(false);
    Promise.all([
      api<{ origin: string | null; handoff?: boolean; native?: NativeRegistration }>('/api/onesa/availability', { signal: controller.signal }),
      readCustomerSession().catch(() => null),
    ]).then(([value, session]) => {
      if (!controller.signal.aborted) {
        setAvailable(value.origin === mobileApiOrigin); setGuest(session?.guest === true ? session.customerId : undefined);
        setNative(value.origin === mobileApiOrigin ? value.native ?? null : null);
      }
    }).catch(() => { if (!controller.signal.aborted) setMessage('Sign-in could not be checked. Please try again.'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [attempt]);
  const resuming=useRef(false);
  useEffect(()=>{
    // The account is opening already; a second sign-in page must not follow by itself.
    if(signingIn)opened();
    if((!resumeRegistration && !openNow) || !available || !direct || loading || signingIn || resuming.current)return;
    resuming.current=true;
    opened();
    // A finished registration has its account already, so it goes on to sign-in.
    if(resumeRegistration){usedRegistration();setCreating(false);}
    void openBrowser(!resumeRegistration,undefined,resumeRegistration ? false : undefined);
  },[resumeRegistration,openNow,available,direct,loading]);
  // By the time somebody taps, the sign-in page's address is known already.
  useEffect(() => { if (direct && native && platform) void prepareNativeSignIn(native, platform); }, [direct, native, platform]);
  // PasoFi's own login creates accounts on its own sign-in page.
  const ownLogin = Boolean(native?.connection);
  const [creating, setCreating] = useState(signUp);
  // Until the service has answered, the screen goes by what was pressed.
  const signingUp = creating && (loading || ownLogin);
  const signingInNow = useRef(signingIn); signingInNow.current = signingIn;
  const stopWaiting = useRef(() => {});
  useEffect(() => () => stopWaiting.current(), []);
  /** Says so when the browser page is closed before the customer has finished. */
  function awaitBrowser(create: boolean) {
    stopWaiting.current();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listener = Browser.addListener('browserFinished', () => {
      clearTimeout(timer);
      // A finished sign-in closes the page too, and shows here within moments. The saved attempt
      // stays either way: the customer may still finish it from an email or another browser window.
      timer = setTimeout(() => { if (!signingInNow.current) setMessage(`Not finished. Tap ${create ? 'Sign up' : 'Sign in'} to try again.`); }, 2_000);
    });
    stopWaiting.current = () => { clearTimeout(timer); void listener.then(handle => handle.remove()).catch(() => { /* Nothing was listening. */ }); };
  }
  function switchTo(create: boolean) { stopWaiting.current(); setCreating(create); setMessage(''); }
  async function openBrowser(reauthenticate: boolean, browserMode?: 'system', create = creating && ownLogin) {
    if (busy || !available || !mobileApiOrigin || !direct || !native || !platform || (browserMode && !canUseSystemBrowser)) return;
    setBusy(true); setMessage(''); setBrowserFailed(false); setBrowserRetry(false);
    let transaction: string | null = null;
    const discardAttempt = () => {
      if (transaction && sessionStorage.getItem(flowKey) === transaction) sessionStorage.removeItem(flowKey);
    };
    try {
      const appSession = platform === 'ios' ? browserMode !== 'system' : !await androidSignInReturnVerified(mobileApiOrigin);
      const url = await startNativeSignIn(native, platform, destination, sessionStorage, {reauthenticate, signUp: create, appSession, guest});
      transaction = sessionStorage.getItem(flowKey);
      if (platform === 'ios') {
        const result = await authenticateWithAppleBrowser(mobileApiOrigin, url, browserMode);
        if (result.status === 'cancelled') {
          discardAttempt();
          setBrowserRetry(true);
          setMessage(create ? 'Sign-up cancelled.' : 'Sign-in cancelled.');
        } else if (result.status === 'returned') {
          deliverAppleCallback(result.callback);
        } else {
          setMessage(`Complete ${create ? 'sign-up' : 'sign-in'} in your browser to return to this screen.`);
        }
      } else {
        awaitBrowser(create);
        await Browser.open({url});
        setMessage(`Complete ${create ? 'sign-up' : 'sign-in'} in your browser to return to this screen.`);
      }
    } catch { discardAttempt(); setBrowserFailed(true); setBrowserRetry(true); setMessage(`The ${create ? 'sign-up' : 'sign-in'} page could not be opened.`); }
    finally { setBusy(false); }
  }
  return <section className="workspace onesa-sign-in" aria-labelledby="onesa-app-heading" aria-busy={loading || busy}>
    <div className="purchase-head"><h2 id="onesa-app-heading">{signingUp ? 'Create your PasoFi account' : 'Sign in'}</h2><button className="close-button" onClick={close} aria-label={signingUp ? 'Close sign-up' : 'Close sign-in'}>×</button></div>
    {loading ? <p role="status">{signingUp ? 'Preparing sign-up…' : 'Preparing sign-in…'}</p> : !available || !direct
      ? <><p role="status">Sign in to PasoFi on the web while app sign-in is unavailable.</p>
        <button className="secondary" onClick={() => setAttempt(value => value + 1)}>Try again</button></>
      : creating && ownLogin
        ? <><p>Create an account with your email and a password for PasoFi. PasoFi will reopen this screen when you finish.{keepsPurchases && ' What you bought in this app is added to it.'}</p>
          <button className="primary" disabled={busy} onClick={() => openBrowser(true, undefined, true)}>{openingPage ? 'Opening sign-up…' : 'Sign up'}</button>
          <p className="onesa-switch">Already have an account? <button type="button" className="secondary" disabled={busy} onClick={() => switchTo(false)}>Sign in</button></p></>
        : <><p>PasoFi will reopen this screen when you sign in.{keepsPurchases && ' If you bought something in this app, sign up to keep it.'}</p>
          <button className="primary" disabled={busy} onClick={() => openBrowser(true, undefined, false)}>{openingPage ? 'Opening sign-in…' : 'Sign in'}</button>
          {!ownLogin ? <p>New to PasoFi? <RegistrationLink tab={destination} />.</p> : <p className="onesa-switch">New to PasoFi? <button type="button" className="secondary" disabled={busy} onClick={() => switchTo(true)}>Sign up</button></p>}
          </>}
    {/* Staff sign in on PasoFi Staff on the web; this sign-in only knows customer accounts. Behind that page waits Account, with the way back to it. */}
    {!loading && available && direct && staffAvailable() && <p>PasoFi staff? <button type="button" className="text-button" onClick={() => { stopWaiting.current(); void openStaffWorkspace().then(staffOpened, () => setMessage('PasoFi Staff could not be opened.')); }}>Open staff sign-in</button></p>}
    {signingIn ? <p role="status">Signing you in…</p> : message && <p role="status">{message}</p>}
    {!loading && !busy && direct && available && browserRetry && canUseSystemBrowser && <button type="button" className="secondary" onClick={() => openBrowser(true, 'system')}>Try in your browser</button>}
    {!loading && (!available || !direct || browserFailed) && <p><a href="https://pasofi.mobile.onesa.eu/#account" target="_blank" rel="noopener noreferrer">Open PasoFi on the web</a></p>}
  </section>;
}
