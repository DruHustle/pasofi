import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import './confirm-email.css';

// A short pause stops repeated presses from sending a stream of emails.
const pauseMs = 30_000;

/**
 * For a signed-in customer who has not opened the link in our email yet. A new
 * account works for seven days without it. Account shows the full card. Home and
 * Connect to Wi-Fi, where a sign-up on the router page ends, show the short line, so nobody
 * learns about the seven days when they are over. Never shown while buying.
 */
export default function ConfirmEmail({ email, short = false }: { email: string; short?: boolean }) {
  const [state, setState] = useState<'ready' | 'sending' | 'waiting'>('ready'), [note, setNote] = useState('');
  const mounted = useRef(true), timer = useRef<number | undefined>(undefined);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; clearTimeout(timer.current); }; }, []);
  async function send() {
    if (state !== 'ready') return;
    setState('sending'); setNote('');
    // Pressed again within ten minutes, no second email goes out, so nothing here promises one.
    let text = 'Look for our email in a few minutes, and in your spam folder too. We send at most one every ten minutes.', pause = true;
    try {
      await api('/api/onesa/verification-email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }), redirect: 'error' });
    } catch (error) {
      pause = error instanceof ApiError && error.status === 429;
      text = pause ? 'Too many requests. Wait a few minutes, then try again.' : 'A new email could not be sent right now. Try again in a few minutes.';
    }
    if (!mounted.current) return;
    setNote(text); setState(pause ? 'waiting' : 'ready');
    if (pause) timer.current = window.setTimeout(() => setState('ready'), pauseMs);
  }
  if (short) return <aside className="confirm-email-line" aria-label="Confirm your email" aria-busy={state === 'sending'}>
    <p>Confirm your email within 7 days of signing up, so you can keep signing in. The link is in our email to <strong>{email}</strong>.</p>
    <button type="button" disabled={state !== 'ready'} onClick={() => void send()}>{state === 'sending' ? 'Sending…' : 'Send a new email'}</button>
    <p role="status">{note}</p>
  </aside>;
  return <section className="customer-confirm-email" aria-labelledby="confirm-email-heading" aria-busy={state === 'sending'}>
    <h3 id="confirm-email-heading">Confirm your email</h3>
    <p>We sent a link to <strong>{email}</strong>. Open it when you have internet, within 7 days of signing up, so you can keep signing in.</p>
    <button type="button" className="secondary" disabled={state !== 'ready'} onClick={() => void send()}>{state === 'sending' ? 'Sending…' : 'Send a new email'}</button>
    <p role="status">{note}</p>
  </section>;
}
