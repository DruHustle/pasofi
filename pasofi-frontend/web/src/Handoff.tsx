import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { announceSessionChange, currentSession, clearSessionSecrets, peekCustomerSession } from './session';
import { guestHoldsPurchases } from './guest-purchases';
import { messageFor } from './business';

function CreateHandoff({ customerId }: { customerId: string }) {
  const [code, setCode] = useState(''), [expires, setExpires] = useState(0), [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const live = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => {
    if (!code) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [code]);
  useEffect(() => { if (code && now >= expires) { setCode(''); setMessage('This sign-in code has expired. Create a new one when the other device is ready.'); } }, [now, expires, code]);
  async function create() {
    if (busy) return; setBusy(true); setCode(''); setMessage('');
    try {
      if (await currentSession() !== customerId) throw Error('session_changed');
      const result = await api<{ handoffCode: string; expiresIn: number }>('/api/handoff', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!/^[A-Za-z0-9_-]{43}$/.test(result.handoffCode)) throw Error('invalid_handoff');
      if (live.current) { setCode(result.handoffCode); setExpires(Date.now() + result.expiresIn * 1_000); }
    } catch (error) { if (live.current) setMessage(error instanceof ApiError && error.code === 'onesa_sign_in_required' ? 'Sign in first.' : messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  return <section className="workspace-card"><h3>App sign-in code</h3><p>Enter the code in the PasoFi app within two minutes.</p>{message && <p role="status">{message}</p>}{code && <div className="private-value"><label>One-time sign-in code<input readOnly value={code} autoComplete="off" onFocus={event => event.target.select()} /></label><small>Expires in {Math.max(0, Math.ceil((expires - now) / 1000))} seconds.</small><a href="com.onesa.pasofi://account/handoff">Open the PasoFi app</a></div>}<button className="secondary" disabled={busy} onClick={create}>{code ? 'Replace sign-in code' : 'Create one-time sign-in code'}</button></section>;
}

export default function Handoff({ close, recovered }: { close: () => void; recovered: () => void }) {
  const [code, setCode] = useState(''), [confirmed, setConfirmed] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const live = useRef(false), heading = useRef<HTMLHeadingElement>(null);
  const [creator, setCreator] = useState<string | null>(null);
  async function openAppCode() {
    if (busy) return;
    setBusy(true); setMessage('');
    try {
      const customer = await currentSession();
      if (live.current) setCreator(customer);
    } catch (error) {
      if (live.current) setMessage(messageFor(error, 'Sign in first.'));
    } finally {
      if (live.current) setBusy(false);
    }
  }
  // A code opens another account over this browser’s guest, who then cannot reach their purchase any more.
  const [leaves, setLeaves] = useState(false);
  useEffect(() => { live.current = true; heading.current?.focus(); return () => { live.current = false; }; }, []);
  useEffect(() => { void peekCustomerSession().then(async session => { if (session?.guest === true && await guestHoldsPurchases() && live.current) setLeaves(true); }).catch(() => { /* Nobody is known here. */ }); }, []);
  async function redeem(event: React.FormEvent) {
    event.preventDefault(); if (busy || !confirmed) return; setBusy(true); setMessage('');
    try {
      const result = await api<{ customerId: string }>('/api/handoff/redeem', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handoffCode: code.trim() }) });
      if (await currentSession() !== result.customerId) throw Error('session_not_kept');
      clearSessionSecrets(); announceSessionChange('recovered');
      if (live.current) { setCode(''); recovered(); }
    } catch (error) { if (live.current) setMessage(error instanceof Error && error.message === 'session_not_kept' ? 'This browser did not keep you signed in. Allow cookies, then create a new code on your other device.' : messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  return <section className="workspace" aria-labelledby="handoff-heading"><div className="purchase-head"><h2 id="handoff-heading" tabIndex={-1} ref={heading}>Enter a sign-in code</h2><button className="close-button" aria-label="Close" onClick={close}>×</button></div>{leaves && <p>Sign up instead to keep what you bought here.</p>}{creator ? <><CreateHandoff customerId={creator} /><button type="button" className="text-button" onClick={() => setCreator(null)}>Back to accepting a code</button></> : <form className="form-grid" onSubmit={redeem}><label>One-time sign-in code<input required type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={60} value={code} onChange={event => setCode(event.target.value)} /></label><label className="check-label"><input type="checkbox" required checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />This code comes from my own PasoFi account.</label>{message && <p role="alert">{message}</p>}<button className="primary" disabled={busy || !confirmed}>Confirm sign-in</button><button type="button" className="secondary" disabled={busy} onClick={openAppCode}>Create a code for the PasoFi app</button></form>}</section>;
}
