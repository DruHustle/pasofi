import { useEffect, useRef, useState, type FormEvent } from 'react';
import { planName } from '../planName';
import { api, ApiError } from '../api';
import { type Staff, finishMutation, messageFor, money, mutationIntent, staffDate } from '../business';
import { spacedNumber } from '../ecocash-manual';
import { boughtTerms } from './labels';
import { useSignInText, verifyStaff } from './staff-session';
import './ecocash-checks.css';

type State = 'awaiting_code' | 'to_check' | 'not_found' | 'confirmed' | 'cancelled' | 'reversed';
type Payment = {
  id: string; orderId: string; state: State; code: string | null; submission: number; submittedAt: string | null; amountMinor: number; currency: string; number: string; name: string;
  bundleId: string; allowanceType: string; byteLimit: string | null; validitySeconds: number; siteName: string | null; codeUsed: boolean; sameCodeWaiting: number; reason: 'code_not_found' | 'wrong_amount' | 'code_used' | null; receivedMinor: number | null;
  checkedAt: string | null; checkedByYou: boolean | null; checkedBy: string | null; reversalKind: 'money_returned' | 'confirmed_by_mistake' | null; reversalNote: string | null; reversedAt: string | null; bundleAdded: boolean;
};
type Day = { day: string; payments: number; receivedMinor: string; returnedMinor: string };
type Page = { open: boolean; simulation: boolean; hours: { from: string; to: string } | null; waitingCount: number; payments: Payment[]; nextCursor: string | null; days?: Day[] };
type Action = 'confirm' | 'not-found' | 'reverse';
type Draft = { action: Action; code: string; path: string; body: Record<string, unknown> };
type View = 'waiting' | 'checked' | 'search';

const refreshEvery = 30_000;
const stateNames: Record<State, string> = { awaiting_code: 'No code yet', to_check: 'Waiting', not_found: 'Not found', confirmed: 'Confirmed', cancelled: 'Cancelled', reversed: 'Reversed' };
const reasons = { code_not_found: 'No payment with this code', wrong_amount: 'The amount is less than the price', code_used: 'The code already paid for another bundle' } as const;
// The server refuses these before it writes anything, so the saved request can never succeed.
const refused = ['ecocash_code_used', 'ecocash_payment_already_checked', 'ecocash_code_changed', 'ecocash_amount_too_low', 'ecocash_payment_not_found', 'ecocash_payment_already_reversed', 'ecocash_payment_not_confirmed', 'ecocash_payment_closed', 'invalid_ecocash_decision'];
/** "1", "1.5" and "1,50" are amounts in dollars; anything else is not an amount. */
function toMinor(value: string) {
  const match = /^([0-9]{1,3})(?:[.,]([0-9]{1,2}))?$/.exec(value.trim());
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : null;
}
function waited(since: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} d ago`;
}

/** Codes customers sent after paying the EcoCash number. A named person compares each with the account's own history. */
export default function EcoCashChecks({ staff, users = [], bundleName = planName }: { staff: Staff; users?: Staff[]; bundleName?: (bundleId: string) => string }) {
  const [view, setView] = useState<View>('waiting'), [search, setSearch] = useState(''), [page, setPage] = useState<Page | null>(null), [payments, setPayments] = useState<Payment[]>([]);
  const [failed, setFailed] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState(''), shownMessage = useSignInText(message), [now, setNow] = useState(Date.now);
  const [choice, setChoice] = useState<{ payment: Payment; action: Action } | null>(null), [draft, setDraft] = useState<Draft | null>(null);
  const [received, setReceived] = useState(''), [reason, setReason] = useState<keyof typeof reasons | ''>(''), [kind, setKind] = useState<'money_returned' | 'confirmed_by_mistake' | ''>(''), [note, setNote] = useState('');
  const live = useRef(false), revision = useRef(0), firstField = useRef<HTMLInputElement>(null), owner = `staff:${staff.staffId}`;

  async function read(next: View, code = '', before: string | null = null) {
    const request = ++revision.current;
    try {
      await verifyStaff(staff);
      const query = new URLSearchParams(next === 'search' ? { code } : { view: next });
      if (before) query.set('before', before);
      const result = await api<Page>(`/api/staff/ecocash-payments?${query}`);
      if (!live.current || request !== revision.current) return;
      setPage(previous => before && previous ? { ...result, days: previous.days } : result);
      setPayments(previous => before ? [...previous, ...result.payments] : result.payments);
      setView(next); setFailed(false); setNow(Date.now());
    } catch (error) {
      if (live.current && request === revision.current) {
        setFailed(true);
        if (error instanceof ApiError && [401, 403].includes(error.status)) { setPage(null); setPayments([]); setChoice(null); }
      }
      throw error;
    }
  }
  async function show(next: View, code = '', before: string | null = null) {
    setBusy(true); setMessage(''); setChoice(null);
    try { await read(next, code, before); }
    catch (error) { if (live.current) setMessage(messageFor(error, 'EcoCash payments could not be loaded. Try again.')); }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => {
    live.current = true;
    // A decision interrupted by a sign-in check or a lost connection is finished first.
    try { const saved = sessionStorage.getItem(`pamofi.operation:${owner}:ecocash-check`); if (saved) setDraft(JSON.parse(JSON.parse(saved).payload) as Draft); } catch { /* Nothing was saved. */ }
    void show('waiting');
    return () => { live.current = false; ++revision.current; };
  }, [staff.staffId, staff.version]);
  // New codes appear by themselves, but never move the list under an open decision.
  const quiet = view === 'waiting' && !busy && !choice && !draft;
  useEffect(() => {
    if (!quiet) return;
    const again = () => { if (!document.hidden) void read('waiting').catch(() => { /* The notice below reports it. */ }); };
    const timer = setInterval(again, refreshEvery);
    document.addEventListener('visibilitychange', again);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', again); };
  }, [quiet, staff.staffId, staff.version]);

  function choose(payment: Payment, action: Action) {
    setChoice({ payment, action }); setReceived(''); setReason(''); setKind(''); setNote(''); setMessage('');
    requestAnimationFrame(() => firstField.current?.focus());
  }
  async function send(request: Draft) {
    if (busy) return;
    setBusy(true); setMessage('');
    try {
      await verifyStaff(staff);
      const key = mutationIntent(owner, 'ecocash-check', request); setDraft(request);
      const result = await api<{ payment: Payment }>(request.path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(request.body) });
      finishMutation(owner, 'ecocash-check'); if (!live.current) return;
      setDraft(null); setChoice(null);
      // The decision is final. A failed reload is reported on its own.
      await read(view, search.trim()).catch(() => undefined);
      if (live.current) setMessage(request.action === 'confirm' ? `${request.code} is confirmed. ${result.payment.bundleAdded ? 'The customer has the bundle.' : 'The bundle is being added.'}`
        : request.action === 'reverse' ? `${request.code} is reversed. Its bundle no longer works.` : `The customer has been told that ${request.code} was not accepted.`);
    } catch (error) {
      const rejected = error instanceof ApiError && refused.includes(error.code);
      if (rejected) finishMutation(owner, 'ecocash-check');
      if (!live.current) return;
      if (rejected) { setDraft(null); setChoice(null); await read(view, search.trim()).catch(() => undefined); }
      if (live.current) setMessage(messageFor(error, 'PasoFi has not confirmed this decision. Send it again; it is only counted once.'));
    } finally { if (live.current) setBusy(false); }
  }
  const amount = toMinor(received), price = choice?.payment.amountMinor ?? 0, tooLow = amount !== null && amount < price;
  function decide(event: FormEvent) {
    event.preventDefault(); if (!choice || busy) return;
    const { payment, action } = choice, code = payment.code ?? '', path = `/api/${action === 'reverse' ? 'admin' : 'staff'}/ecocash-payments/${payment.id}/${action}`;
    if (action === 'confirm' && amount !== null && !tooLow) void send({ action, code, path, body: { submission: payment.submission, receivedMinor: amount, confirmed: true } });
    if (action === 'not-found' && reason) void send({ action, code, path, body: { submission: payment.submission, reason } });
    if (action === 'reverse' && kind && note.trim().length >= 10) void send({ action, code, path, body: { kind, note: note.trim() } });
  }
  const checker = (payment: Payment) => payment.checkedByYou ? 'you' : users.find(user => user.staffId === payment.checkedBy)?.displayName || 'another checker';

  const form = choice && <form className="ecocash-decision" onSubmit={decide}><fieldset disabled={busy}>
    {choice.action === 'confirm' && <>
      <label>Amount in the EcoCash history ({choice.payment.currency})<input ref={firstField} required inputMode="decimal" autoComplete="off" value={received} onChange={event => setReceived(event.target.value)} aria-describedby={`amount-help-${choice.payment.id}`} /></label>
      <small id={`amount-help-${choice.payment.id}`} role="status">{tooLow ? `This is less than ${money(price, choice.payment.currency)}. Choose Not found, then “${reasons.wrong_amount}”.`
        : amount !== null && amount > price ? `This is ${money(amount - price, choice.payment.currency)} more than the price. The customer still gets the bundle they chose.` : `Type the amount you see. The price is ${money(price, choice.payment.currency)}.`}</small>
      <div className="button-row"><button className="primary" disabled={amount === null || tooLow}>Confirm payment</button><button type="button" className="secondary" onClick={() => setChoice(null)}>Back</button></div>
    </>}
    {choice.action === 'not-found' && <>
      <fieldset className="ecocash-reasons"><legend>What did you see?</legend>{(Object.keys(reasons) as (keyof typeof reasons)[]).map((value, index) => <label className="check-label" key={value}>
        <input ref={index === 0 ? firstField : undefined} type="radio" name="ecocash-reason" required checked={reason === value} onChange={() => setReason(value)} />{reasons[value]}</label>)}</fieldset>
      <div className="button-row"><button className="primary" disabled={!reason}>Tell the customer</button><button type="button" className="secondary" onClick={() => setChoice(null)}>Back</button></div>
    </>}
    {choice.action === 'reverse' && <>
      <fieldset className="ecocash-reasons"><legend>Why? The bundle stops working.</legend>
        <label className="check-label"><input ref={firstField} type="radio" name="ecocash-reversal" required checked={kind === 'money_returned'} onChange={() => setKind('money_returned')} />I have already sent the money back with EcoCash</label>
        <label className="check-label"><input type="radio" name="ecocash-reversal" required checked={kind === 'confirmed_by_mistake'} onChange={() => setKind('confirmed_by_mistake')} />It was confirmed by mistake; no money came in</label></fieldset>
      <label>Note<textarea required minLength={10} maxLength={500} rows={2} value={note} onChange={event => setNote(event.target.value)} /><small>At least 10 characters. For money sent back, include its approval code.</small></label>
      <div className="button-row"><button className="primary" disabled={!kind || note.trim().length < 10}>Reverse payment</button><button type="button" className="secondary" onClick={() => setChoice(null)}>Back</button></div>
    </>}
  </fieldset></form>;
  const card = (payment: Payment) => <li key={payment.id} className="ecocash-check">
    <div className="ecocash-check-main"><div><strong className="ecocash-check-code">{payment.code ?? 'No approval code'}</strong><span>{money(payment.amountMinor, payment.currency)} · {boughtTerms({ bundle: payment }) || bundleName(payment.bundleId)}</span></div>
      {view !== 'waiting' && <span className={`status-pill ${payment.state === 'confirmed' ? 'status-approved' : payment.state === 'to_check' ? 'status-pending' : ''}`}>{stateNames[payment.state]}</span>}</div>
    <small>{payment.submittedAt && <>Sent {staffDate(payment.submittedAt)}{payment.state === 'to_check' && ` (${waited(payment.submittedAt, now)})`} · </>}Paid to {spacedNumber(payment.number)}{payment.submission > 1 && ` · Code ${payment.submission} for this order`}</small>
    {payment.state === 'to_check' && payment.codeUsed && <p className="notice">This code has already paid for another bundle. Do not confirm it.</p>}
    {payment.state === 'to_check' && !payment.codeUsed && payment.sameCodeWaiting > 0 && <p className="notice">Another order was sent with the same code. Only one can be confirmed.</p>}
    {payment.checkedAt && !['to_check', 'awaiting_code'].includes(payment.state) && <small>{payment.state === 'not_found' && payment.reason ? `${reasons[payment.reason]} · ` : payment.receivedMinor !== null ? `${money(payment.receivedMinor, payment.currency)} received · ` : ''}Checked by {checker(payment)} on {staffDate(payment.checkedAt)}</small>}
    {payment.state === 'reversed' && payment.reversedAt && <small>{payment.reversalKind === 'money_returned' ? 'Money sent back' : 'Confirmed by mistake'} on {staffDate(payment.reversedAt)}: {payment.reversalNote}</small>}
    {payment.state === 'confirmed' && !payment.bundleAdded && <small>The bundle is being added.</small>}
    {choice?.payment.id === payment.id ? form : !draft && <div className="button-row">
      {(payment.state === 'to_check' || payment.state === 'not_found') && !payment.codeUsed && <button className={payment.state === 'to_check' ? 'primary' : 'secondary'} disabled={busy} onClick={() => choose(payment, 'confirm')}>{payment.state === 'to_check' ? 'Found it' : 'Found it after all'}</button>}
      {payment.state === 'to_check' && <button className="secondary" disabled={busy} onClick={() => choose(payment, 'not-found')}>Not found</button>}
      {payment.state === 'confirmed' && staff.role === 'admin' && <button className="secondary" disabled={busy} onClick={() => choose(payment, 'reverse')}>Reverse</button>}
    </div>}
  </li>;

  return <section className="workspace-card ecocash-checks">
    <div className="workspace-section-head"><div><h3>EcoCash to check</h3><p>Open the history of the EcoCash account and look for the code. Confirm only what you see there, never a message or picture from a customer.</p></div>
      <button className="secondary" disabled={busy} onClick={() => void show(view, search.trim())}>Refresh payments</button></div>
    {page?.simulation && <p className="notice">These are test payments. No real money is involved.</p>}
    {page && !page.open && <p className="notice">New EcoCash payments are switched off. Payments that were already sent still need checking.</p>}
    <div className="button-row ecocash-views" role="group" aria-label="Show payments">
      <button className="secondary" aria-pressed={view === 'waiting'} disabled={busy} onClick={() => void show('waiting')}>Waiting{page ? ` (${page.waitingCount})` : ''}</button>
      <button className="secondary" aria-pressed={view === 'checked'} disabled={busy} onClick={() => void show('checked')}>Checked</button>
      <form onSubmit={event => { event.preventDefault(); if (search.trim()) void show('search', search.trim()); }}><input type="search" aria-label="Approval code" placeholder="Approval code" minLength={4} maxLength={64} autoComplete="off" spellCheck={false} value={search} onChange={event => setSearch(event.target.value)} /><button className="secondary" disabled={busy || !search.trim()}>Find</button></form>
    </div>
    {draft && !busy && <div className="notice"><p>PasoFi has not confirmed your decision on {draft.code} yet. Send it again; it is only counted once.</p><button className="primary" onClick={() => void send(draft)}>Send again</button></div>}
    {message && <p className="feedback" role="status">{shownMessage}</p>}
    {failed && page && <p className="notice" role="status">This list could not be refreshed. It may be out of date.</p>}
    {!page && !failed && <p role="status">Loading EcoCash payments…</p>}
    {page && view === 'checked' && !!page.days?.length && <details className="ecocash-days" open><summary>Daily totals to compare with the EcoCash account</summary>
      <div className="table-scroll"><table className="stack-table"><thead><tr><th>Day</th><th>Payments</th><th>Received</th><th>Sent back</th></tr></thead><tbody>{page.days.map(day => <tr key={day.day}>
        <td data-label="Day">{new Date(`${day.day}T12:00:00Z`).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' })}</td><td data-label="Payments">{day.payments}</td><td data-label="Received">{money(Number(day.receivedMinor))}</td><td data-label="Sent back">{money(Number(day.returnedMinor))}</td></tr>)}</tbody></table></div></details>}
    {page && (payments.length ? <ul className="ecocash-check-list">{payments.map(card)}</ul> : <p>{view === 'waiting' ? 'Nothing to check. New payments appear here by themselves.' : view === 'checked' ? 'No payments have been checked yet.' : 'No payment has this code.'}</p>)}
    {page?.nextCursor && <button className="secondary" disabled={busy} onClick={() => void show('checked', '', page.nextCursor)}>Load more</button>}
  </section>;
}
