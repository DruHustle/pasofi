import { useEffect, useRef, useState } from 'react';
import { Browser } from '@capacitor/browser';
import { flowKey, staffSignInUrl, startNativeSignIn, verifiedCallback, type NativeRegistration } from './native-oidc';
import { nativePlatform, deliverAppleCallback } from './native-oidc-ui';
import type { CustomerTab } from './CustomerAccess';
import { api, mobileApiOrigin } from './api';
import { readCustomerSession } from './session';
import RegistrationLink from './RegistrationLink';
import { androidSignInReturnVerified, authenticateWithAppleBrowser } from './native-api';

export default function OnesaSignIn({ close, destination, managedReturnReady = true, resumeRegistration=false, usedRegistration, signUp = false, openNow = false, signingIn = false, opened }: { destination: CustomerTab; close: () => void; managedReturnReady?: boolean; resumeRegistration?:boolean; usedRegistration:()=>void; signUp?: boolean; openNow?: boolean; signingIn?: boolean; opened: () => void }) {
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
  const staffUrl = staffSignInUrl(mobileApiOrigin);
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
  // PasoFi's own login creates accounts on its own sign-in page.
  const ownLogin = Boolean(native?.connection);
  const [creating, setCreating] = useState(signUp);
  // Until the service has answered, the screen goes by what was pressed.
  const signingUp = creating && (loading || ownLogin);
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
        await Browser.open({url});
        setMessage(`Complete ${create ? 'sign-up' : 'sign-in'} in your browser to return to this screen.`);
      }
    } catch { discardAttempt(); setBrowserFailed(true); setBrowserRetry(true); setMessage(`The ${create ? 'sign-up' : 'sign-in'} page could not be opened.`); }
    finally { setBusy(false); }
  }
  return <section className="workspace" aria-labelledby="onesa-app-heading" aria-busy={loading || busy}>
    <div className="purchase-head"><h2 id="onesa-app-heading">{signingUp ? 'Create your PasoFi account' : 'Sign in'}</h2><button className="close-button" onClick={close} aria-label={signingUp ? 'Close sign-up' : 'Close sign-in'}>×</button></div>
    {loading ? <p role="status">{signingUp ? 'Preparing sign-up…' : 'Preparing sign-in…'}</p> : !available || !direct
      ? <><p role="status">Sign in to PasoFi on the web while app sign-in is unavailable.</p>
        <button className="secondary" onClick={() => setAttempt(value => value + 1)}>Try again</button></>
      : creating && ownLogin
        ? <><p>Create an account with your email and a password for PasoFi. PasoFi will reopen this screen when you finish.{keepsPurchases && ' What you bought in this app is added to it.'}</p>
          <button className="primary" disabled={busy} onClick={() => openBrowser(true, undefined, true)}>{openingPage ? 'Opening sign-up…' : 'Sign up'}</button>
          <p>Already have an account? <button type="button" className="text-button" disabled={busy} onClick={() => { setCreating(false); setMessage(''); }}>Sign in</button></p></>
        : <><p>PasoFi will reopen this screen when you sign in.{keepsPurchases && ' If you bought something in this app, sign up to keep it.'}</p>
          <button className="primary" disabled={busy} onClick={() => openBrowser(true, undefined, false)}>{openingPage ? 'Opening sign-in…' : 'Sign in'}</button>
          {!ownLogin ? <p>New to PasoFi? <RegistrationLink tab={destination} />.</p> : <p>New to PasoFi? <button type="button" className="text-button" disabled={busy} onClick={() => { setCreating(true); setMessage(''); }}>Sign up</button></p>}
          </>}
    {/* Staff sign in on PasoFi Staff on the web; this sign-in only knows customer accounts. */}
    {!loading && available && direct && staffUrl && <p>PasoFi staff? <button type="button" className="text-button" onClick={() => { void Browser.open({ url: staffUrl }).catch(() => setMessage('PasoFi Staff could not be opened.')); }}>Open staff sign-in</button></p>}
    {signingIn ? <p role="status">Signing you in…</p> : message && <p role="status">{message}</p>}
    {!loading && !busy && direct && available && browserRetry && canUseSystemBrowser && <button type="button" className="secondary" onClick={() => openBrowser(true, 'system')}>Try in your browser</button>}
    {!loading && (!available || !direct || browserFailed) && <p><a href="https://pasofi.mobile.onesa.eu/#account" target="_blank" rel="noopener noreferrer">Open PasoFi on the web</a></p>}
  </section>;
}
