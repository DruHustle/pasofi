import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { guestHoldsPurchases } from './guest-purchases';
import { announceSessionChange, cancelRenewal, clearSessionSecrets, currentSession, peekCustomerSession } from './session';

/** Opens an account with the reference and key its signed-in customer saved. */
export default function UseRecoveryKey({ opened, close }: { opened: () => void; close: () => void }) {
  const [accountReference, setReference] = useState(''), [recoveryKey, setKey] = useState('');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [leaving, setLeaving] = useState(false);
  // Someone who is already signed in here has nothing to enter: 'opened' when it was with this key.
  const [signedIn, setSignedIn] = useState<'before' | 'opened' | null>(null);
  const mounted = useRef(true), heading = useRef<HTMLHeadingElement>(null), question = useRef<HTMLParagraphElement>(null);
  useEffect(() => { mounted.current = true; heading.current?.focus({ preventScroll: true }); return () => { mounted.current = false; }; }, []);
  useEffect(() => { peekCustomerSession().then(session => { if (mounted.current && session?.guest === false) setSignedIn(now => now ?? 'before'); }).catch(() => { /* Opening the account checks again. */ }); }, []);
  useEffect(() => { if (leaving) question.current?.focus(); }, [leaving]);
  useEffect(() => { if (signedIn) heading.current?.focus(); }, [signedIn]);
  // "Copy both" copies two labelled lines, as does selecting them by hand, and a field joins them:
  // either field takes both parts out of that text.
  function enter(text: string, set: (value: string) => void) {
    const reference = /account reference:?\s*([A-Za-z0-9_-]{14})/i.exec(text)?.[1], key = /recovery key:?\s*([A-Za-z0-9_-]{43})/i.exec(text)?.[1];
    if (reference) setReference(reference);
    if (key) setKey(key);
    if (!reference && !key) set(text);
    setLeaving(false);
  }
  async function open(agreed: boolean) {
    const reference = accountReference.trim(), key = recoveryKey.trim();
    if (!/^[A-Za-z0-9_-]{14}$/.test(reference) || !/^[A-Za-z0-9_-]{43}$/.test(key)) { setError('Enter the whole account reference and the whole recovery key you saved.'); return; }
    setBusy(true); setError(''); setLeaving(false);
    try {
      const session = await peekCustomerSession().catch(problem => { if (problem instanceof ApiError && problem.status === 401) return null; throw problem; });
      if (session?.guest === false) { if (mounted.current) setSignedIn('before'); return; }
      // This browser is a guest's only way to what they bought, so opening an account over it needs their yes.
      if (session && !agreed && await guestHoldsPurchases()) { if (mounted.current) setLeaving(true); return; }
      if (!mounted.current) return; // Closed meanwhile: nothing opens behind the customer's back.
      // A late guest renewal must not replace the opened account's session.
      cancelRenewal();
      const result = await api<{ customerId: string }>('/api/recovery', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountReference: reference, recoveryKey: key }) });
      const refused = (problem: unknown) => { if (problem instanceof ApiError && problem.status === 401) return null; throw problem; };
      let verified: string | null;
      try { verified = await currentSession().catch(refused).catch(() => currentSession().catch(refused)); }
      catch {
        // The key was right and the account is open; only the connection dropped after it.
        clearSessionSecrets(); announceSessionChange('recovered');
        if (mounted.current) setSignedIn('opened');
        return;
      }
      if (verified !== result.customerId) throw Error('cookie_not_confirmed');
      clearSessionSecrets(); announceSessionChange('recovered');
      if (mounted.current) opened();
    } catch (reason) {
      if (!mounted.current) return;
      setError(reason instanceof Error && reason.message === 'cookie_not_confirmed' ? 'Your key is right, but this browser did not keep you signed in. Allow cookies for PasoFi, then try again.'
        : !(reason instanceof ApiError) ? 'PasoFi could not be reached. Check your connection and try again.'
        : reason.status === 429 ? 'Too many tries. Wait a minute, then try again.'
        : reason.code === 'onesa_sign_in_required' ? 'This key cannot open the account. Open Account and sign in with your email and password.'
        : reason.status === 400 || reason.status === 401 ? 'The reference and key do not match. Check both and try again.'
        : 'Your account could not be opened right now. Nothing was changed. Please try again.');
    } finally { if (mounted.current) setBusy(false); }
  }
  const submit = (event: FormEvent) => { event.preventDefault(); if (!busy) void open(false); };
  return <section className="purchase customer-use-recovery-key" aria-labelledby="use-recovery-key-heading" aria-busy={busy}>
    <div className="purchase-head"><h2 id="use-recovery-key-heading" ref={heading} tabIndex={-1}>Use a recovery key</h2><button type="button" className="close-button" onClick={close} aria-label="Close recovery key">×</button></div>
    {signedIn ? <><p role="status">{signedIn === 'opened' ? 'Your account is open, but the connection dropped. Open Account to continue.' : 'You are already signed in here. To open another account, sign out in Account first.'}</p>
      <button type="button" className="primary" onClick={opened}>Open Account</button></>
    : <><p>Enter the account reference and recovery key you saved while you were signed in. You can paste both at once.</p>
    <form onSubmit={submit} className="form-grid">
      <label>Account reference<input autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} required maxLength={300} value={accountReference} onChange={event => enter(event.target.value, setReference)} /></label>
      <label>Recovery key<input autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} required maxLength={300} value={recoveryKey} onChange={event => enter(event.target.value, setKey)} /></label>
      {error && <p role="alert">{error}</p>}
      {leaving ? <div className="notice" role="alert"><p ref={question} tabIndex={-1}>You bought something here without signing in. If you open another account, you can no longer reach that purchase.</p><div className="purchase-actions"><button type="button" className="secondary" onClick={close}>Keep my purchase</button><button type="button" className="secondary" disabled={busy} onClick={() => void open(true)}>Open the account anyway</button></div></div>
        : <button className="primary" type="submit" disabled={busy}>{busy ? 'Opening your account…' : 'Open my account'}</button>}
    </form></>}
  </section>;
}
