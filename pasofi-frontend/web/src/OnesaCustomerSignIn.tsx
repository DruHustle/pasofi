import { useEffect, useState, type ReactNode } from 'react';
import { currentCustomerScreen, customerSignInAvailability, registrationUrl, rememberRegistration, screenChanged, startProductSignIn } from './registration';
import { hotspotPortal } from './api';
import { signInProblem } from './signin-reachability';
import { iphoneSignInWindow } from './hotspot-hint';
import { guestHasBundle, guestSharesCode } from './guest-purchases';
import { codeEnds } from './return-code';
import { captiveBrowser } from './reconnect';
import { usePageRestored } from './page-restored';
import { accountKnown, inspectBrowserSession, onSessionChange } from './session';
import './onesa-customer-sign-in.css';

// Sign-in uses the product client. Where the service offers PasoFi's own sign-up,
// one button serves new and returning customers: it opens sign-up, or sign-in in a
// browser that knows an account, and each of those pages links to the other.
// Otherwise new accounts use Onesa's approved enrollment client, returning
// through the browser's saved registration receipt.
// `reserve` is for callers that already know the visitor is not a signed-in member
// (a guest or signed-out account screen): the entry then holds its place while
// availability is checked. Other callers keep rendering nothing until it is known.
// A new account always gets what a guest bought here; nobody has to choose it.
// `otherwise` is shown in its place on the Wi-Fi portal when nobody can sign in there.
// `connecting`: on Connect to Wi-Fi, where the hotspot's own window shows nothing that was bought in another one.
// `keep` is the reminder after a purchase, with the screen to come back to: it appears only when it can be acted on.
// `sharesCode`: this guest's code is for several phones and ends with the sign-up. Left out where the screen does not know it.
// `besidePurchases`: the purchases right above already say what an account keeps.
// `otherPhones`: that bundle is for several phones, and only an account brings it to the others.
export default function OnesaCustomerSignIn({ prominent = false, compact = false, keep, guest = false, reserve = false, account: accountScreen = false, besidePurchases = false, connecting = false, otherPhones = false, sharesCode, otherwise = null }: { prominent?: boolean; compact?: boolean; keep?: '/#wifi' | '/#usage'; guest?: boolean; reserve?: boolean; account?: boolean; besidePurchases?: boolean; connecting?: boolean; otherPhones?: boolean; sharesCode?: boolean; otherwise?: ReactNode }) {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [signupAvailable, setSignupAvailable] = useState(false);
  const [busy, setBusy] = useState<'sign-in' | 'sign-up' | null>(null), [error, setError] = useState('');
  const opening = `Opening ${busy}…`;
  usePageRestored(() => { setBusy(null); setError(''); });
  const [availabilityAttempt, setAvailabilityAttempt] = useState(0);
  // A caller that already knows this browser holds a guest session passes it in,
  // so the guest line is part of the first paint instead of pushing content down.
  const [account, setAccount] = useState<'guest' | 'member' | null>(guest ? 'guest' : null);
  const retryAccount = hotspotPortal && new URLSearchParams(location.search).get('onesa') === 'retry';

  useEffect(() => {
    let active = true;
    void inspectBrowserSession().then(session => {
      if (active) setAccount(session.guest === true ? 'guest' : 'member');
    }).catch(() => {});
    const stopListening = onSessionChange(() => { active = false; setAccount(null); });
    return () => { active = false; stopListening(); };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setAvailable(null);
    setSignupAvailable(false);
    customerSignInAvailability(controller.signal)
      .then(value => { if (!controller.signal.aborted) { setSignupAvailable(value.signup); setAvailable(value.available); } })
      .catch(() => { if (!controller.signal.aborted) setAvailable(false); });
    return () => controller.abort();
  }, [availabilityAttempt]);

  // Only somebody who has a bundle here reads that an account keeps it.
  const asksWhatIsHere = accountScreen && !besidePurchases && account === 'guest' && !connecting, [bought, setBought] = useState(false);
  useEffect(() => {
    const controller = new AbortController(); setBought(false);
    if (asksWhatIsHere) void guestHasBundle(controller.signal).then(value => { if (!controller.signal.aborted) setBought(value); });
    return () => controller.abort();
  }, [asksWhatIsHere]);

  const asksForCode = !keep && !compact && !connecting && account === 'guest' && sharesCode === undefined, [shares, setShares] = useState(false);
  useEffect(() => {
    const controller = new AbortController(); setShares(false);
    if (asksForCode) void guestSharesCode(controller.signal).then(value => { if (!controller.signal.aborted) setShares(value); });
    return () => controller.abort();
  }, [asksForCode]);

  async function signIn(signup = false, returnTo: string | (() => string) = currentCustomerScreen) {
    if (busy) return;
    setBusy(signup ? 'sign-up' : 'sign-in'); setError('');
    const left = screenChanged();
    try {
      const session = await inspectBrowserSession().catch(() => null);
      if (!await startProductSignIn(false, returnTo, retryAccount, session?.guest === true, signup, left)) setBusy(null);
    } catch (problem) { setError(signInProblem(problem, `${signup ? 'Sign-up' : 'Sign-in'} is temporarily unavailable. Try again.`, account === 'guest')); setBusy(null); }
  }

  if (account === 'member' && !retryAccount) return null;
  // The reminder leads back to the bundle, ready to connect, from whichever screen it was on.
  if (keep) {
    if (available !== true) return null;
    // Only this browser holds the bundle, and the hotspot's own window is another one. A new account takes it along; one that exists cannot.
    const website = signupAvailable && !hotspotPortal && !captiveBrowser(), known = website && accountKnown();
    return <aside className="notice customer-recovery-reminder">
      {otherPhones && signupAvailable ? <p>For your other phones, sign up here, then sign in there.</p> : website ? <p>Without an account, this bundle stays in this browser.</p>
        : <strong>{captiveBrowser() ? 'Keep your bundle if this window closes.' : 'Keep your bundle on any device.'}</strong>}
      <button type="button" className={known && !otherPhones ? 'text-button' : 'secondary'} disabled={!!busy} onClick={() => signIn(signupAvailable, keep)}>{busy ? opening : signupAvailable ? 'Sign up' : 'Sign in'}</button>
      {error && <p role="alert">{error}</p>}
    </aside>;
  }
  // Keep the entry in place while availability is checked: rendering nothing and
  // inserting it later shifts every card below it on the account screens.
  const pending = available === null;
  if (pending && !reserve) return null;
  // The captive portal leads with this box. When sign-in is not set up or not
  // reachable there, leave it out: guest purchases and vouchers still work.
  if (available === false && hotspotPortal) return <>{otherwise}</>;
  if (available === false) return <div className="pf-onesa-sign-in pf-onesa-sign-in-unavailable" role="group" aria-label="Customer sign-in">
    <span role="status">Sign-in unavailable</span>
    <button type="button" className="text-button" onClick={() => setAvailabilityAttempt(attempt => attempt + 1)}>Retry sign-in</button>
  </div>;

  // With an account known here the button signs in instead, and what this guest has stays with the code.
  const codeStops = (sharesCode || shares) && account === 'guest' && !pending && signupAvailable && !accountKnown();
  const primary = prominent || hotspotPortal, both = signupAvailable && !retryAccount;
  const label = busy ? opening : retryAccount ? 'Sign in with a different account' : both || pending ? 'Sign up or sign in' : 'Sign in';
  const enter = () => signIn(both && !accountKnown());
  // A compact entry sits beside another task, such as voucher redemption.
  if (compact) return <div className="pf-onesa-sign-in pf-onesa-sign-in-compact" aria-busy={!!busy || pending}>
    {codeStops && <p>{codeEnds()}</p>}
    <button type="button" className="text-button" disabled={!!busy || pending} onClick={enter}>{label}</button>
    {error && <p role="alert">{error}</p>}
  </div>;
  return <div className={`pf-onesa-sign-in${primary ? ' pf-onesa-sign-in-prominent' : ''}`} aria-busy={!!busy || pending}>
    {codeStops && <p className="pf-onesa-sign-in-kept">{codeEnds(bought)}</p>}
    <button type="button" className={primary ? 'pf-button pf-button-primary' : 'text-button'} disabled={!!busy || pending} onClick={enter}>{label}</button>
    {/* Captive registration must stay within the product's permitted Auth0
        flow, so the hotspot never links to the central registration. */}
    {primary && !pending && !signupAvailable && !hotspotPortal && <p className="pf-onesa-sign-in-hint">New to PasoFi? <a href={registrationUrl('user')} aria-disabled={!!busy || undefined} onClick={event => {
      if (busy) event.preventDefault();
      else rememberRegistration();
    }}>Sign up</a>.</p>}
    {/* The password is reset on the sign-in page itself, under the password field. */}
    {accountScreen && <button type="button" className="text-button pf-onesa-sign-in-forgot" disabled={!!busy || pending} onClick={() => signIn()}>Forgot password?</button>}
    {bought && !codeStops && <p className="pf-onesa-sign-in-kept">Sign up to keep what you bought here.</p>}
    {/* What was bought without an account stays where it was bought, and this window is a different place.
        In the iPhone's Wi-Fi window the Safari card below has its own, shorter way back from the website. */}
    {connecting && hotspotPortal && signupAvailable && <p className="pf-onesa-sign-in-hint">Bought {iphoneSignInWindow() ? '' : 'on the website or '}in the app? Sign up there, then sign in here.</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
