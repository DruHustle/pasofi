import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { api, ApiError } from '../api';
import { type Staff, messageFor } from '../business';
import ActionResult from './ActionResult';
import { useReturnedForm } from './staff-session';

const endpoint = '/api/staff/administration';
type AccessRequest = {
  id: string;
  email: string;
  revision: number;
  kind: 'staff' | 'administrator';
  // Removed staff stay listed so their access can be restored in one step.
  status: 'pending' | 'active' | 'revoked';
};

export default function StaffAccessRequests({ staff, users, askForCode }: { staff: Staff; users: Staff[]; askForCode: () => void }) {
  const [requests, setRequests] = useState<AccessRequest[] | null>(null);
  const [codeNeeded, setCodeNeeded] = useState(false);
  const [email, setEmail] = useState('');
  // An invitation needs a fresh code, which leaves this page. The address comes back with it.
  const returned = useReturnedForm(staff.staffId, () => ({ email }), 'invitation');
  useEffect(() => { if (returned?.email) setEmail(returned.email); }, []);
  const [invitation, setInvitation] = useState('');
  const [notice, setNotice] = useState(''), [unread, setUnread] = useState('');
  const [busy, setBusy] = useState(false);
  // Taking access away is asked once more, in the row itself.
  const [asked, setAsked] = useState<{ id: string; status: 'rejected' | 'revoked' } | null>(null);
  const question = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (asked) question.current?.focus(); }, [asked]);
  function keep(event: MouseEvent<HTMLButtonElement>) {
    const row = event.currentTarget.closest('li'); setAsked(null);
    requestAnimationFrame(() => row?.querySelector<HTMLElement>('button:last-of-type')?.focus());
  }
  const rowId = (request: AccessRequest) => request.id + request.kind;
  const nameOf = (request: AccessRequest) => users.find(user => user.email.toLowerCase() === request.email.toLowerCase())?.displayName || request.email;

  async function load(signal?: AbortSignal) {
    try {
      const result = await api<{ requests: AccessRequest[] }>(endpoint, { signal });
      if (!signal?.aborted) { setRequests(result.requests); setUnread(''); setCodeNeeded(false); }
    } catch (error) {
      if (signal?.aborted) return;
      const code = error instanceof ApiError && error.code === 'staff_code_required';
      setCodeNeeded(code); setUnread(code ? '' : messageFor(error, 'Access requests could not be loaded.'));
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, []);

  async function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setNotice(''); setInvitation('');
    try {
      const result = await api<{ invitationUrl: string }>(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'invite', email: email.trim() }),
      });
      setInvitation(result.invitationUrl);
      setEmail('');
    } catch (error) {
      setNotice(error instanceof ApiError && error.code === 'staff_invitation_unavailable'
        ? 'This email already has an Onesa account. If their staff access was removed, use Restore staff access below. Otherwise ask them to request staff access from PasoFi Staff or their Onesa account.'
        : messageFor(error, 'The invitation could not be created.'));
    } finally { setBusy(false); }
  }

  async function review(request: AccessRequest, status: 'active' | 'rejected' | 'revoked') {
    if (busy) return;
    const name = nameOf(request);
    setBusy(true); setNotice(''); setAsked(null);
    try {
      await api(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'review', id: request.id, revision: request.revision, kind: request.kind, status }),
      });
      setNotice(status === 'revoked' ? `${name}: access removed. They can no longer sign in here. Use Restore staff access to give it back.`
        : status === 'rejected' ? `${name}: request declined.`
        : request.status === 'revoked' ? `${name}: access restored. They can sign in again.`
        : request.kind === 'staff' ? `Approved. Ask ${name} to sign in once. Then finish here: choose Review access beside their name.` : `${name}: administrator access approved.`);
      await load();
    } catch (error) { setNotice(messageFor(error, 'The decision could not be saved. Refresh the access requests and try again.')); }
    finally { setBusy(false); }
  }

  async function copyInvitation() {
    try { await navigator.clipboard.writeText(invitation); setNotice('Invitation link copied.'); }
    catch { setNotice('Select and copy the invitation link.'); }
  }

  return <section className="workspace-card" aria-labelledby="staff-access-requests">
    <h3 id="staff-access-requests">Staff invitations and requests</h3>
    <form className="form-grid" onSubmit={invite}>
      <label>Agent’s email<input type="email" maxLength={254} required value={email} onChange={event => setEmail(event.target.value)} /></label>
      <button className="secondary" disabled={busy}>Create invitation</button>
    </form>
    {invitation && <div className="form-grid">
      <label>One-time invitation link<input type="url" readOnly value={invitation} onFocus={event => event.currentTarget.select()} /></label>
      <button className="secondary" onClick={copyInvitation}>Copy invitation link</button>
      <small>Share this link only with that agent. It expires in 24 hours.</small>
    </div>}
    <ActionResult text={notice} />
    {unread && <p className="feedback" role="status">{unread}</p>}
    {codeNeeded && <div className="quiet-bar"><p>Confirm with your password and code to see access requests.</p><button type="button" className="secondary" onClick={askForCode}>Use password and code</button></div>}
    {!codeNeeded && requests?.length === 0 && <p>No access requests.</p>}
    {!codeNeeded && requests && requests.length > 0 && <ul className="inventory-list request-list">
      {requests.map(request => <li key={rowId(request)}>
        <div><strong>{request.email}</strong><small>{request.kind === 'administrator' ? 'Administrator request' : request.status === 'active' ? 'Staff access approved' : request.status === 'revoked' ? 'Staff access removed' : 'Staff request'}</small></div>
        {asked?.id === rowId(request) ? <div className="access-question">
          <p ref={question} tabIndex={-1}>{asked.status === 'rejected' ? `Decline ${nameOf(request)}’s request?` : `Remove ${nameOf(request)}’s access? They are signed out and cannot ${request.kind === 'administrator' ? 'manage PasoFi' : 'sell'}.`}</p>
          <div className="purchase-actions"><button className="primary" disabled={busy} onClick={() => review(request, asked.status)}>{asked.status === 'rejected' ? 'Decline' : 'Remove'}</button>
            <button className="secondary" disabled={busy} onClick={keep}>Keep</button></div>
        </div> : request.status === 'pending' ? <div className="purchase-actions">
          <button className="secondary" disabled={busy} onClick={() => review(request, 'active')}>Approve {request.kind} access</button>
          <button className="secondary" disabled={busy} onClick={() => setAsked({ id: rowId(request), status: 'rejected' })}>Decline request</button>
        </div> : request.status === 'revoked'
          ? <button className="secondary" disabled={busy} onClick={() => review(request, 'active')}>Restore staff access</button>
          : <button className="secondary" disabled={busy} onClick={() => setAsked({ id: rowId(request), status: 'revoked' })}>Remove staff access</button>}
      </li>)}
    </ul>}
    {!codeNeeded && <button className="text-button" disabled={busy} onClick={() => void load()}>Refresh access requests</button>}
  </section>;
}
