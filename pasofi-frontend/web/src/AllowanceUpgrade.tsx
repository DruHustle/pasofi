import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from './api';
import { messageFor } from './business';

type Session = { id: string; state: 'pending' | 'active' | 'uncertain'; disconnectRequested: boolean };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Upgrade failures must not remove the owner's recovery or disconnect tools. */
export default function AllowanceUpgrade({ owner, verify, invalid, recover, invoices }: {
  owner: string | null; verify: () => Promise<string>; invalid: (owner: string) => void; recover: () => void; invoices?: ReactNode;
}) {
  const [member, setMember] = useState(false);
  const [session, setSession] = useState<Session | null>(null), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const sequence = useRef(0), current = useRef({ owner, verify, invalid }); current.current = { owner, verify, invalid };
  async function check(disconnect = false) {
    const expected = current.current.owner, revision = ++sequence.current;
    if (!expected) return;
    const accepts = () => sequence.current === revision && current.current.owner === expected;
    setBusy(true); setSession(null); setMember(false); setMessage('');
    try {
      const identity = await api<{ customerId: string; guest?: boolean }>('/api/session');
      if (identity.customerId !== expected) throw new ApiError(401, 'session_changed');
      if (!accepts()) return;
      setMember(identity.guest === false);
      const result = await api<{ customerId: string; session: Session | null }>('/api/network/session');
      if (!accepts()) return;
      if (result.customerId !== expected) throw new ApiError(401, 'session_changed');
      if (result.session !== null && (!result.session || typeof result.session.id !== 'string' || !uuid.test(result.session.id)
        || !['pending', 'active', 'uncertain'].includes(result.session.state) || typeof result.session.disconnectRequested !== 'boolean')) throw Error('invalid_network_session');
      if (await current.current.verify() !== expected) throw new ApiError(401, 'session_changed');
      if (!accepts()) return;
      if (disconnect && result.session) {
        await api('/api/network/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grantId: result.session.id }) });
        if (accepts()) setMessage('Disconnect requested. Check again for confirmed final status.');
      } else if (accepts()) {
        setSession(result.session);
        setMessage(result.session ? result.session.disconnectRequested ? 'Disconnect is awaiting confirmation.' : 'Your current connection can still be disconnected.' : 'No current hotspot session.');
      }
    } catch (error) {
      if (!accepts()) return;
      setMessage(messageFor(error, 'Your connection could not be checked. You can retry this read without starting another connection.'));
      if (error instanceof ApiError && error.status === 401) current.current.invalid(expected);
    } finally { if (accepts()) setBusy(false); }
  }
  useEffect(() => { setSession(null); setMember(false); setMessage(''); void check(); return () => { ++sequence.current; }; }, [owner]);
  return <><section className="workspace-card notice" role="status" aria-labelledby="allowance-upgrade-heading">
    <h3 id="allowance-upgrade-heading">Update PasoFi to continue</h3>
    <p>This account has a bundle that needs the latest PasoFi version. Install the latest app, or reload PasoFi on the web. Your purchases and saved checkout details are safe.</p>
    <button type="button" className="secondary" onClick={recover}>Account and recovery</button>
    {owner && <><button type="button" className="secondary" disabled={busy} onClick={() => void check()}>Check current connection</button>
      {session && <button type="button" className="secondary" disabled={busy || session.disconnectRequested} onClick={() => void check(true)}>Disconnect current session</button>}</>}
    {message && <p>{message}</p>}
  </section>{member && invoices}</>;
}
