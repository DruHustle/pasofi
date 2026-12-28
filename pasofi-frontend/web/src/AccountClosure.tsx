import { useEffect, useRef, useState } from 'react';
import { api, ApiError, hotspotPortal } from './api';
import { currentSession, forgetAccount, signOutCustomer } from './session';
import type { LogoutResponse } from './onesa-browser-logout';
import { OffsiteText, offsiteLink } from './offsite-link';
import RecoveryKey, { type KeyStatus } from './RecoveryKey';

type Status = KeyStatus & { authentication?: 'onesa'; closure?: 'in-app' | 'onesa-account'; recoveryKey?: 'available' | 'sign-in-required' };
type Closed = { closed: true; loginRemoved: boolean; endSessionUrl?: string };
export type AccountDeleted = (logout: LogoutResponse) => void;
// A PasoFi login is deleted here, with a confirmation step. An account made
// with the earlier shared sign-in is closed on its own account page.
function AccountClosure({ inApp = false, onDeleted }: { inApp?: boolean; onDeleted?: AccountDeleted }) {
  const [step, setStep] = useState<'start' | 'confirm' | 'deleting' | 'deleted'>('start');
  const [error, setError] = useState(''), [logout, setLogout] = useState<LogoutResponse>();
  const mounted = useRef(true), heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (step === 'deleted') heading.current?.focus(); }, [step]);
  async function remove() {
    if (step === 'deleting') return;
    setStep('deleting'); setError('');
    try {
      const closed = await api<Closed>('/api/onesa/close-account', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'delete-account' }), redirect: 'error' });
      if (closed?.closed !== true) throw Error('closure_unconfirmed');
      // The account is closed. Sign-out clears this browser's session either way.
      try { await signOutCustomer(); } catch { /* Every session was already revoked by the server. */ }
      forgetAccount();
      if (!mounted.current) return;
      // The app shell confirms the deletion once the account view has closed.
      if (onDeleted) { onDeleted({ endSessionUrl: closed.endSessionUrl }); return; }
      setLogout({ endSessionUrl: closed.endSessionUrl });
      setStep('deleted');
    } catch (reason) {
      if (!mounted.current) return;
      setStep('confirm');
      setError(reason instanceof ApiError && reason.status === 401
        ? 'Your sign-in has expired. Sign in again, then delete your account.'
        : reason instanceof ApiError && reason.status === 409
          ? 'This account cannot be deleted here. Contact PasoFi support for help.'
          : 'Your account could not be deleted right now. Nothing was changed. Check your connection and try again.');
    }
  }
  if (!inApp) return <section className="customer-danger-zone" aria-labelledby="account-closure-heading">
    <h3 id="account-closure-heading">Delete your account</h3>
    <p>Deleting your account closes it straight away and removes your account data, keeping only the records the law requires. Use any remaining bundles first: they stop working when the account closes. If you sign in to another Onesa app with the same email and password, that login closes too.</p>
    <a className="customer-danger-link" href="https://account.onesa.eu/account/closure" {...offsiteLink}>{hotspotPortal ? <OffsiteText>Delete account</OffsiteText> : <>Delete account<span className="customer-visually-hidden"> (opens in a new tab)</span></>}</a>
  </section>;
  if (step === 'deleted') return <section className="customer-danger-zone" aria-labelledby="account-closure-heading" aria-live="polite">
    <h3 id="account-closure-heading" ref={heading} tabIndex={-1}>Your account has been deleted</h3>
    <p>Your PasoFi account and login are gone, and you are signed out. You can sign up again with the same email at any time; that starts a new account.</p>
    <button className="secondary" onClick={() => onDeleted?.(logout)}>Done</button>
  </section>;
  return <section className="customer-danger-zone" aria-labelledby="account-closure-heading" aria-busy={step === 'deleting'}>
    <h3 id="account-closure-heading">Delete your account</h3>
    <p>Deleting your account closes it straight away and removes your PasoFi login and account data, keeping only the records the law requires. Use any remaining bundles first: they stop working when the account closes.</p>
    {error && <p role="alert">{error}</p>}
    {step === 'start'
      ? <button className="secondary customer-danger-button" onClick={() => setStep('confirm')}>Delete account…</button>
      : <><p><strong>Delete your PasoFi account? This cannot be undone.</strong></p><div className="purchase-actions">
        <button className="secondary customer-danger-button" disabled={step === 'deleting'} onClick={remove}>{step === 'deleting' ? 'Deleting your account…' : 'Delete my account'}</button>
        <button className="secondary" disabled={step === 'deleting'} onClick={() => { setStep('start'); setError(''); }}>Keep my account</button>
      </div></>}
  </section>;
}
/** The recovery key and account deletion, for a signed-in customer only. */
export function AccountSafety({ verifySession = currentSession, onAccountDeleted }: { verifySession?: () => Promise<string>; onAccountDeleted: AccountDeleted }) {
  const [status, setStatus] = useState<Status | null>(null), [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    (async () => {
      await verifySession();
      const current = await api<Status>('/api/recovery/status');
      if (active) setStatus(current);
    })().catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);
  if (failed) return <button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>Load more account options</button>;
  if (status?.authentication !== 'onesa') return null;
  // Whoever opened the account with the key alone can use it, but not take it over.
  if (status.recoveryKey === 'sign-in-required') return <p className="notice customer-opened-with-key">You opened this account with your recovery key. Keep the key: it opens this account again. To replace it or delete the account, sign out and sign in with your email and password.</p>;
  return <>
    {status.recoveryKey === 'available' && <RecoveryKey initial={status} verify={verifySession} />}
    <AccountClosure inApp={status.closure === 'in-app'} onDeleted={onAccountDeleted} />
  </>;
}
