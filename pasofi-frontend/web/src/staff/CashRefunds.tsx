import { useEffect, useRef, useState } from 'react';
import { planName } from '../planName';
import { api, ApiError } from '../api';
import { type Staff, cashListUrl, finishMutation, localDate, messageFor, money, mutationIntent } from '../business';
import { verifyStaff } from './staff-session';

type Refund = { id: string; saleId: string; siteName: string; bundleId: string; amountMinor: number; currency: string; reason: string; state: 'requested' | 'approved' | 'rejected' | 'paying' | 'paid'; requestedAt: string; decisionNote: string | null; auditHead: string; events: { sequence: number; state: string; actorId: string; recordedAt: string; hash: string }[] };
type Draft = { path: string; body: Record<string, unknown> };
/** The sale an agent chose in Recent sales. `request` changes with every choice. */
export type RefundSale = { request: number; saleId: string; summary: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The server answers these after its replay check or before any write, so the
// saved request can never succeed. An empty text uses the shared wording.
const rejectedRefund: Record<string, string> = {
  refund_sale_unavailable: 'No cash sale of yours matches that reference. Choose the sale in Recent sales, or copy the reference from its receipt.',
  refund_site_forbidden: 'You can’t refund a sale from this site. Ask an administrator to check your access.',
  refund_already_requested: '', refund_usage_review_required: '',
  refund_access_unavailable: 'This voucher can no longer be withdrawn. Check its receipt with an administrator.',
  independent_supervisor_required: 'Another administrator must decide this refund. You can’t approve your own.',
  refund_insufficient_cash: '', refund_not_approved: '', refund_payout_not_prepared: '',
  shift_required: 'Open a cash shift at this sale’s site before you return the cash.',
  refund_unavailable: 'This refund is no longer available. Check the list below.',
  refund_already_decided: 'This refund already has a decision. Check the list below.',
  refund_payout_already_prepared: 'The cash for this refund is already reserved. Check the list below before you return any money.',
  refund_already_paid: 'This refund is already recorded as paid. Don’t return the money again.',
};
const refundStates: Record<Refund['state'], string> = { requested: 'waiting for an administrator', approved: 'approved: return the cash', rejected: 'rejected', paying: 'cash reserved: record the return', paid: 'cash returned' };
const rejectedInput = ['invalid_refund', 'invalid_refund_decision', 'cash_return_confirmation_required', 'invalid_idempotency_key'];

export default function CashRefunds({ staff, active = true, sale = null, onChooseSale, onChanged, onWaiting }: { staff: Staff; active?: boolean; sale?: RefundSale | null; onChooseSale?: () => void; onChanged?: () => void;
  /** How many refunds wait for this agent to return the cash. */
  onWaiting?: (count: number) => void }) {
  const [refunds, setRefunds] = useState<Refund[]>([]), [saleId, setSaleId] = useState(''), [reason, setReason] = useState('');
  const [selected, setSelected] = useState<Refund | null>(null), [action, setAction] = useState<'approved' | 'rejected' | 'prepare' | 'payout'>('approved');
  const [draft, setDraft] = useState<Draft | null>(null), [confirmed, setConfirmed] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [readState, setReadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [activeOnly, setActiveOnly] = useState(false), [nextCursor, setNextCursor] = useState<string | null>(null), [canFilter, setCanFilter] = useState(false);
  const live = useRef(false), readRevision = useRef(0), writing = useRef(false), formHeading = useRef<HTMLHeadingElement>(null), owner = `staff:${staff.staffId}`;
  async function refresh(openOnly = activeOnly, before: string | null = null) {
    const revision = ++readRevision.current;
    setReadState('loading');
    try {
      await verifyStaff(staff);
      const result = await api<{ refunds: Refund[]; nextCursor?: string | null }>(cashListUrl('/api/staff/cash-refunds', openOnly, before));
      if (!live.current || revision !== readRevision.current) return;
      setRefunds(previous => before ? [...previous, ...result.refunds] : result.refunds);
      setCanFilter(result.nextCursor !== undefined); setNextCursor(result.nextCursor ?? null); setActiveOnly(openOnly);
      setReadState('ready');
    } catch (error) {
      if (live.current && revision === readRevision.current) {
        setReadState('failed');
        if (error instanceof ApiError && [401, 403].includes(error.status)) { setRefunds([]); setNextCursor(null); setCanFilter(false); setSelected(null); setConfirmed(false); }
      }
      throw error;
    }
  }
  async function showPage(openOnly: boolean, before: string | null = null) {
    const previousFilter = activeOnly;
    setActiveOnly(openOnly); setBusy(true);
    try { await refresh(openOnly, before); }
    catch (error) { if (live.current) { setActiveOnly(previousFilter); setMessage(messageFor(error)); } }
    finally { if (live.current) setBusy(false); }
  }
  async function load() {
    setBusy(true); setMessage('');
    try {
      await refresh();
      const saved = sessionStorage.getItem(`pamofi.operation:${owner}:cash-refund`);
      if (live.current && saved) setDraft(JSON.parse(JSON.parse(saved).payload) as Draft);
    } catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  // What this person can act on comes first.
  const forMe = (refund: Refund) => staff.role === 'admin' ? refund.state === 'requested' : refund.state === 'approved' || refund.state === 'paying';
  const waiting = refunds.filter(forMe), ordered = [...waiting, ...refunds.filter(refund => !forMe(refund))];
  useEffect(() => { onWaiting?.(waiting.length); }, [waiting.length]);
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; ++readRevision.current; }; }, [staff.staffId, staff.version]);
  // An administrator may have decided a request while another section was open.
  const shown = useRef(active);
  useEffect(() => {
    const returning = active && !shown.current; shown.current = active;
    if (returning && !writing.current) void refresh().catch(() => { /* The read status below reports it. */ });
  }, [active]);
  useEffect(() => {
    if (!sale || draft) return;
    setSelected(null); setSaleId(sale.saleId); setReason(''); setConfirmed(false); setMessage('');
    formHeading.current?.focus();
  }, [sale?.request]);
  useEffect(() => { if (active && draft && !writing.current) formHeading.current?.focus(); }, [active, !!draft]);
  function choose(refund: Refund, next: typeof action) {
    setSelected(refund); setAction(next); setReason(''); setConfirmed(false); setMessage('');
    requestAnimationFrame(() => formHeading.current?.focus());
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault(); if (busy || !confirmed) return;
    if (!draft) {
      if (!selected && !uuid.test(saleId.trim())) { setMessage('Enter the full sale reference. Choose the sale in Recent sales, or copy the reference from its receipt.'); setConfirmed(false); return; }
      if ((!selected || ['approved', 'rejected'].includes(action)) && reason.trim().length < 10) { setMessage('Give a reason of at least 10 characters.'); setConfirmed(false); return; }
    }
    const request: Draft = draft ?? (selected ? (action === 'prepare' ? { path: `/api/staff/cash-refunds/${selected.id}/prepare-payout`, body: {} } : action === 'payout' ? { path: `/api/staff/cash-refunds/${selected.id}/payout`, body: { confirmed: true } } : { path: `/api/admin/cash-refunds/${selected.id}/decision`, body: { decision: action, note: reason.trim() } }) : { path: '/api/staff/cash-refunds', body: { saleId: saleId.trim(), reason: reason.trim() } });
    setBusy(true); writing.current = true; setMessage('');
    try {
      await verifyStaff(staff); const key = mutationIntent(owner, 'cash-refund', request); setDraft(request);
      const result = await api<{ refund: Refund }>(request.path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(request.body) });
      finishMutation(owner, 'cash-refund'); if (!live.current) return;
      setDraft(null); setSelected(null); setReason(''); setSaleId(''); setConfirmed(false);
      const amount = money(result.refund.amountMinor, result.refund.currency);
      // Reserving is only half of it: the return is recorded in the same place.
      if (result.refund.state === 'paying') choose(result.refund, 'payout');
      setMessage({ paying: `Cash reserved. Return ${amount} to the customer once, then record it here. Your shift stays open until then.`, paid: 'Cash return recorded. Don’t return the money again.',
        requested: 'Sent to an administrator. Don’t return any cash until it is approved here.', approved: `Approved. The agent can now return ${amount} to the customer.`, rejected: 'Refund rejected. No cash is returned.' }[result.refund.state] ?? 'Saved. Check the list below.');
      onChanged?.();
      // The write is final. A failed reload is reported on its own.
      await refresh().catch(() => undefined);
    } catch (error) {
      const rejected = error instanceof ApiError && ((error.status === 409 && error.code in rejectedRefund) || (error.status === 400 && rejectedInput.includes(error.code)));
      if (rejected) finishMutation(owner, 'cash-refund');
      if (!live.current) return;
      if (rejected || (error instanceof ApiError && error.status === 428)) setConfirmed(false);
      if (rejected) {
        // A new request keeps its text so a mistake can be corrected.
        setDraft(null); setSelected(null);
        await refresh().catch(() => undefined);
      }
      if (live.current) setMessage((rejected && rejectedRefund[(error as ApiError).code]) || messageFor(error, rejected ? 'This refund step was not recorded. Review the details, then try again.' : 'The refund result is unconfirmed. Retry the saved request; do not return cash twice.'));
    } finally { writing.current = false; if (live.current) setBusy(false); }
  }
  // Reason, confirmation and button follow once a sale is named.
  const started = !!draft || !!selected || !!saleId.trim();
  const showForm = staff.role === 'agent' || !!selected || !!draft;
  return <section className="workspace-card"><div className="workspace-section-head">{staff.role === 'admin' ? <div><h3>Cash refunds and voucher voids</h3><p>Decide requests to withdraw unused vouchers. The agent returns the cash after you approve.</p></div>
    : <p>Only an unused voucher can be refunded. An administrator approves it first; then you return the cash and record it.</p>}<button className="secondary" disabled={busy} onClick={load}>Refresh refunds</button></div>
    {showForm && <form className="form-grid" onSubmit={submit}>
      <h4 ref={formHeading} tabIndex={-1}>{draft ? 'Recover saved refund request' : selected ? action === 'prepare' ? 'Prepare cash return' : action === 'payout' ? 'Record cash returned' : `${action === 'approved' ? 'Approve' : 'Reject'} refund` : 'Request a refund'}</h4>
      {draft ? <p className="notice">The original request is saved. Retry it to recover the result without issuing another refund.</p> : <fieldset disabled={busy} onChange={() => setConfirmed(false)}>
        {selected ? <p>{selected.siteName} · {planName(selected.bundleId)} · {money(selected.amountMinor, selected.currency)}<br />{action === 'approved' || action === 'rejected' ? <>The agent’s reason: {selected.reason}<br /></> : null}<small>Sale: {selected.saleId}</small></p>
          : sale && sale.saleId === saleId.trim() ? <p><strong>{sale.summary}</strong> {onChooseSale && <button type="button" className="text-button" onClick={onChooseSale}>Choose another sale</button>}</p>
            : <>{onChooseSale && <button type="button" className="secondary" onClick={onChooseSale}>Choose the sale</button>}
              <label>{onChooseSale ? 'Or enter its sale reference' : 'Refund sale reference'}<input required value={saleId} onChange={event => setSaleId(event.target.value)} autoComplete="off" spellCheck={false} /></label></>}
        {started && (!selected || ['approved', 'rejected'].includes(action)) && <label>{selected ? 'Your note to the agent' : 'Refund reason'}<textarea required minLength={10} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></label>}
        {selected && action === 'prepare' && <p className="notice">Prepare only when the customer is present and you can return this amount. Preparation reserves the cash and prevents this shift from closing until the return is recorded.</p>}
      </fieldset>}
      {started && <label className="check-label"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />{draft ? 'I am recovering the saved request and will not return cash a second time.' : selected && action === 'payout' ? `I have returned ${money(selected.amountMinor, selected.currency)} in cash to this customer.` : selected && action === 'prepare' ? 'The customer is present and I am ready to return the approved amount.' : 'I have checked this sale and confirm the recorded reason.'}</label>}
      {message && <p className="feedback" role="status">{message}</p>}
      {started && <button className="primary" disabled={busy || !confirmed}>{draft ? 'Retry saved refund request' : selected ? action === 'prepare' ? 'Reserve cash for refund' : action === 'payout' ? 'Confirm cash returned' : `${action === 'approved' ? 'Approve and withdraw unused access' : 'Reject refund'}` : 'Submit refund for approval'}</button>}
      {selected && !draft && <button type="button" className="secondary" disabled={busy} onClick={() => { setSelected(null); setConfirmed(false); setReason(''); }}>Cancel review</button>}
    </form>}
    {message && !showForm && <p className="feedback" role="status">{message}</p>}
    {canFilter && (staff.role === 'admin' || activeOnly || refunds.length > 0) && <label className="check-label"><input type="checkbox" checked={activeOnly} disabled={busy} onChange={event => void showPage(event.target.checked)} />Pending refunds only</label>}
    {readState === 'loading' && refunds.length === 0 && <p role="status">Loading refunds…</p>}
    {readState === 'failed' && <p className="notice" role="status">{refunds.length ? 'Refunds could not be refreshed. These are the last confirmed records.' : 'Refunds could not be loaded. Choose Refresh refunds to try again.'}</p>}
    {!refunds.length ? readState === 'ready' && <p>{activeOnly ? 'No pending refunds.' : 'No refund requests recorded.'}</p> : <ul className="audit-list">{ordered.map(refund => <li key={refund.id}><strong>{refund.siteName} · {planName(refund.bundleId)} · {money(refund.amountMinor, refund.currency)} · {refundStates[refund.state] ?? refund.state}</strong><p>{refund.reason}</p>{refund.decisionNote && <p>Administrator: {refund.decisionNote}</p>}<small>Sale: {refund.saleId} · {localDate(refund.requestedAt)}</small>
      <div className="purchase-actions">{staff.role === 'admin' && refund.state === 'requested' && <><button className="secondary" disabled={busy || !!draft} onClick={() => choose(refund, 'approved')}>Review approval</button><button className="secondary" disabled={busy || !!draft} onClick={() => choose(refund, 'rejected')}>Review rejection</button></>}{staff.role === 'agent' && refund.state === 'approved' && <button className="secondary" disabled={busy || !!draft} onClick={() => choose(refund, 'prepare')}>Prepare cash return</button>}{staff.role === 'agent' && refund.state === 'paying' && <button className="secondary" disabled={busy || !!draft} onClick={() => choose(refund, 'payout')}>Record returned cash</button>}</div>
      {staff.role === 'admin' && <details><summary>Refund audit trail</summary><ol>{refund.events.map(entry => <li key={entry.sequence}>{entry.state} · {localDate(entry.recordedAt)}<small>Actor: {entry.actorId}</small><small>Record hash: {entry.hash}</small></li>)}</ol><small>Audit head: {refund.auditHead}</small></details>}
    </li>)}</ul>}
    {nextCursor && <button type="button" className="secondary" disabled={busy} onClick={() => void showPage(activeOnly, nextCursor)}>Load more refunds</button>}
  </section>;
}
