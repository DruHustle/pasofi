import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { storageFaultAdvice } from './business';
import { currentSession } from './session';
import { AccountClosureLink } from './RegistrationLink';
import RecoveryKey, { type KeyStatus } from './RecoveryKey';

type Status = KeyStatus & { authentication?: 'onesa'; closure?: 'in-app' | 'onesa-account'; recoveryKey?: 'available' | 'sign-in-required' };
// Deletes a PasoFi-login account in the app after an explicit confirmation.
function AccountDeletion({ onDeleted }: { onDeleted: () => Promise<void> }) {
  const [step, setStep] = useState<'start' | 'confirm' | 'deleting'>('start'), [error, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function remove() {
    if (step === 'deleting') return;
    setStep('deleting'); setError('');
    try {
      const closed = await api<{ closed?: unknown }>('/api/onesa/close-account', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'delete-account' }) });
      if (closed?.closed !== true) throw Error('closure_unconfirmed');
      await onDeleted();
    } catch (reason) {
      if (!mounted.current) return;
      setStep('confirm');
      setError(reason instanceof ApiError && reason.status === 401 ? 'Your sign-in has expired. Sign in again, then delete your account.'
        : reason instanceof ApiError && reason.status === 409 ? 'This account cannot be deleted here. Contact PasoFi support for help.'
          : `Your account could not be deleted right now. ${storageFaultAdvice(reason) ?? 'Nothing was changed. Check your connection and try again.'}`);
    }
  }
  return <section className="customer-danger-zone" aria-labelledby="account-deletion-heading" aria-busy={step === 'deleting'}>
    <h3 id="account-deletion-heading">Delete your account</h3>
    <p>Deleting your account closes it straight away and removes your PasoFi login and account data, keeping only the records the law requires. Use any remaining bundles first: they stop working when the account closes.</p>
    {error && <p role="alert">{error}</p>}
    {step === 'start' ? <button className="secondary customer-danger-button" onClick={() => setStep('confirm')}>Delete account…</button>
      : <><p><strong>Delete your PasoFi account? This cannot be undone.</strong></p><div className="purchase-actions">
        <button className="secondary customer-danger-button" disabled={step === 'deleting'} onClick={remove}>{step === 'deleting' ? 'Deleting your account…' : 'Delete my account'}</button>
        <button className="secondary" disabled={step === 'deleting'} onClick={() => { setStep('start'); setError(''); }}>Keep my account</button>
      </div></>}
  </section>;
}
/** The recovery key and account deletion, for a signed-in customer only. */
export function AccountSafety({ verify = currentSession, onAccountDeleted }: { verify?: () => Promise<string>; onAccountDeleted: () => Promise<void> }) {
  const [status, setStatus] = useState<Status | null>(null), [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    (async () => {
      await verify();
      const current = await api<Status>('/api/recovery/status');
      if (active) setStatus(current);
    })().catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);
  if (failed) return <button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>Load more account options</button>;
  if (status?.authentication !== 'onesa') return null;
  // Whoever opened the account with the key alone can use it, but not take it over.
  if (status.recoveryKey === 'sign-in-required') return <p className="notice customer-opened-with-key">You opened this account with your recovery key. Keep the key: it opens this account again. To replace it or delete the account, sign out and sign in with your email and password.</p>;
  return <>{status.recoveryKey === 'available' && <RecoveryKey initial={status} verify={verify} />}{status.closure === 'in-app' ? <AccountDeletion onDeleted={onAccountDeleted} />
    : <section className="customer-danger-zone" aria-labelledby="account-deletion-heading">
      <h3 id="account-deletion-heading">Delete your account</h3>
      <p>Deleting your account closes it straight away and removes your account data, keeping only the records the law requires. Use any remaining bundles first: they stop working when the account closes. If you sign in to another Onesa app with the same email and password, that login closes too.</p>
      <AccountClosureLink />
    </section>}</>;
}
