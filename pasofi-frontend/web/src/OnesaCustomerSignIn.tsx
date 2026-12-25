import { useEffect, useState } from 'react';
import { currentCustomerScreen, customerSignInAvailability, registrationUrl, rememberRegistration, startProductSignIn } from './registration';
import { hotspotPortal } from './api';
import { signInProblem } from './signin-reachability';
import { inspectBrowserSession, onSessionChange } from './session';
import './onesa-customer-sign-in.css';

// Sign-in uses the product client. New accounts use PasoFi's own sign-up when the
// service offers it; otherwise Onesa's approved enrollment client, returning
// through the browser's saved registration receipt.
// `reserve` is for callers that already know the visitor is not a signed-in member
// (a guest or signed-out account screen): the entry then holds its place while
// availability is checked. Other callers keep rendering nothing until it is known.
export default function OnesaCustomerSignIn({ prominent = false, compact = false, guest = false, reserve = false }: { prominent?: boolean; compact?: boolean; guest?: boolean; reserve?: boolean }) {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [signupAvailable, setSignupAvailable] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [availabilityAttempt, setAvailabilityAttempt] = useState(0);
  // A caller that already knows this browser holds a guest session passes it in,
  // so the guest choice is part of the first paint instead of pushing content down.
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

  async function signIn(claimGuest = false, signup = false) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await startProductSignIn(false, currentCustomerScreen(), retryAccount, claimGuest, signup);
    } catch (problem) { setError(signInProblem(problem, 'Sign-in is temporarily unavailable. Please try again.')); setBusy(false); }
  }

  if (account === 'member' && !retryAccount) return null;
  // Keep the entry in place while availability is checked: rendering nothing and
  // inserting it later shifts every card below it on the account screens.
  const pending = available === null;
  if (pending && !reserve) return null;
  // The captive portal leads with this box. When sign-in is not set up or not
  // reachable there, leave it out: guest purchases, vouchers and recovery still work.
  if (available === false && hotspotPortal) return null;
  if (available === false) return <div className="pf-onesa-sign-in pf-onesa-sign-in-unavailable" role="group" aria-label="Customer sign-in">
    <span role="status">Sign-in unavailable</span>
    <button type="button" className="text-button" onClick={() => setAvailabilityAttempt(attempt => attempt + 1)}>Retry sign-in</button>
  </div>;

  // A compact entry sits beside another task (such as voucher redemption). A
  // guest there keeps what this browser already holds when signing in.
  if (compact) return <div className="pf-onesa-sign-in pf-onesa-sign-in-compact" aria-busy={busy || pending}>
    <button type="button" className="text-button" disabled={busy || pending} onClick={() => signIn(account === 'guest')}>
      {busy ? 'Opening sign-in…' : account === 'guest' ? 'Sign in and keep purchases' : 'Sign in'}
    </button>
    {error && <p role="alert">{error}</p>}
  </div>;
  const primary = prominent || hotspotPortal;
  const showSignup = primary && (!hotspotPortal || (signupAvailable && account !== 'guest'));
  return <div className={`pf-onesa-sign-in${primary ? ' pf-onesa-sign-in-prominent' : ''}`} aria-busy={busy || pending}>
    <button type="button" className={primary ? 'pf-button pf-button-primary' : 'text-button'} disabled={busy || pending} onClick={() => signIn()}>
      {busy ? 'Opening sign-in…' : retryAccount ? 'Sign in with a different account' : 'Sign in'}
    </button>
    {/* Captive registration must stay within the product's permitted Auth0
        flow. Only advertise a separate action when the service enables it. */}
    {showSignup && <p className="pf-onesa-sign-in-hint">New to PasoFi? {signupAvailable
        // PasoFi's own sign-up makes the account that Sign in accepts.
        ? <button type="button" className="text-button" disabled={busy || pending} onClick={() => signIn(false, true)}>Sign up</button>
        : <a href={registrationUrl('user')} aria-disabled={busy || pending || undefined} onClick={event => {
          if (busy || pending) event.preventDefault();
          else rememberRegistration();
        }}>Sign up</a>}.</p>}
    {account === 'guest' && <div className="pf-onesa-sign-in-intro">
      <p>Have purchases in this browser? Keep them when you sign in.</p>
      <button className="text-button" type="button" disabled={busy || pending} onClick={() => signIn(true)}>Keep these purchases</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
