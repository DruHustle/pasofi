import { useEffect, useRef, useState } from 'react';
import { Clipboard } from '@capacitor/clipboard';
import { api, ApiError } from './api';

export type KeyStatus = { configured: boolean; accountReference?: string; version?: number };
type Saved = { accountReference: string; recoveryKey: string };

/**
 * A signed-in customer's own way back into this account without the email and
 * password. The key is shown once, so reopening the app never brings it back.
 */
export default function RecoveryKey({ initial, verify }: { initial: KeyStatus; verify: () => Promise<string> }) {
  const [status, setStatus] = useState(initial), [saved, setSaved] = useState<Saved | null>(null);
  const [busy, setBusy] = useState(false), [replacing, setReplacing] = useState(false), [error, setError] = useState('');
  const [copied, setCopied] = useState<'copied' | 'manual' | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function create() {
    if (busy) return;
    // A replacement may take effect even when its answer is lost, so the key on screen goes first.
    setBusy(true); setError(''); setSaved(null); setCopied(null); setReplacing(false);
    try {
      await verify();
      const made = status.configured
        ? await api<Saved>('/api/recovery/rotate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedVersion: status.version }) })
        : await api<Saved>('/api/recovery/setup', { method: 'POST' });
      if (!/^[A-Za-z0-9_-]{14}$/.test(made?.accountReference) || !/^[A-Za-z0-9_-]{43}$/.test(made?.recoveryKey)) throw Error('invalid_recovery_details');
      if (!mounted.current) return;
      setSaved(made);
      setStatus({ configured: true, accountReference: made.accountReference, version: status.configured ? status.version! + 1 : 1 });
    } catch (reason) {
      if (!mounted.current) return;
      if (reason instanceof ApiError && (reason.status === 401 || reason.code === 'onesa_sign_in_required')) { setError('Your sign-in has expired. Sign in again, then create the key.'); return; }
      if (reason instanceof ApiError && reason.status === 429) { setError('Too many tries. Wait a minute, then try again.'); return; }
      setError(status.configured ? 'Your new key could not be confirmed, and the old one may no longer work. Create another key and save that one.' : 'Your key could not be confirmed. Try again, and save the key you see.');
      try { const current = await api<KeyStatus>('/api/recovery/status'); if (mounted.current && typeof current?.configured === 'boolean') setStatus(current); } catch { /* The next try finds out. */ }
    } finally { if (mounted.current) setBusy(false); }
  }
  async function copy() {
    try { await Clipboard.write({ string: `PasoFi account reference: ${saved!.accountReference}\nPasoFi recovery key: ${saved!.recoveryKey}` }); if (mounted.current) setCopied('copied'); }
    catch { if (mounted.current) setCopied('manual'); }
  }
  return <section className="workspace-card customer-recovery-key" aria-labelledby="recovery-key-heading" aria-busy={busy}>
    <h3 id="recovery-key-heading">Keep your access recoverable</h3>
    <p>Save an account reference and recovery key somewhere private. You need both to restore this account on another phone or in a browser. Never send the key to support or paste it into chat.</p>
    {status.configured && !saved && <p>You have a recovery key. Its account reference is <strong>{status.accountReference}</strong>.</p>}
    {saved && <div className="customer-recovery-secret">
      <p role="status">Save both now. The key will not be shown again.</p>
      <dl><dt>Account reference</dt><dd data-testid="account-reference">{saved.accountReference}</dd><dt>Recovery key</dt><dd data-testid="recovery-key">{saved.recoveryKey}</dd></dl>
      <div className="purchase-actions"><button type="button" className="primary" onClick={() => void copy()}>Copy both</button><button type="button" className="secondary" onClick={() => { setSaved(null); setCopied(null); }}>I have saved them</button></div>
      {copied && <p role="status">{copied === 'copied' ? 'Copied. Paste them somewhere private.' : 'Copy did not work. Write both down.'}</p>}
      <p>To use them, open Help and look for “recovery key”. Anyone who has both can open your account.</p>
    </div>}
    {error && <p role="alert">{error}</p>}
    {!saved && (replacing
      ? <><p>Your old key stops working at once, and whoever opened your account with it is signed out.</p><div className="purchase-actions"><button type="button" className="secondary" onClick={() => void create()}>Create new key</button><button type="button" className="secondary" onClick={() => setReplacing(false)}>Keep my key</button></div></>
      : <button type="button" className="secondary" disabled={busy} onClick={() => { if (status.configured) setReplacing(true); else void create(); }}>{busy ? 'Creating your key…' : status.configured ? 'Replace recovery key' : 'Create recovery key'}</button>)}
  </section>;
}
