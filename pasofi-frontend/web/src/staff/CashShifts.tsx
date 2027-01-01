import { useEffect, useRef, useState } from 'react';
import { api, ApiError, unanswered } from '../api';
import { type Staff, type Site, cashListUrl, finishMutation, messageFor, money, mutationIntent, staffDate } from '../business';
import { useKeepAsking } from '../keep-asking';
import { forgottenShift, shortDay } from './labels';
import { lastSellingSite, pausedSales, pausedSiteId, sellingSiteId, siteNameOf } from './selling-site';
import { isFirstTry, signInCheckMessage, stoppedBySignInCheck, useReturnedForm, useSignInText, verifyStaff } from './staff-session';
import './cash-lists.css';

type RefundOption = { siteId: string; siteName: string; currency: string };
export type Shift = { id: string; refundOnly?: boolean; agentId: string; siteId: string; currency: string; openingMinor: string; openedAt: string; closedAt: string | null; countedMinor: string | null; expectedMinor: string; differenceMinor: string | null; closeNote: string | null; saleCount: string; salesMinor: string; commissionMinor: string; refundsMinor: string; commissionReversedMinor: string };
type Draft = { path: string; body: { siteId: string; currency: string; openingMinor: number; refundOnly?: true } | { countedMinor: number; note: string } };
type Form = { closing: Shift | null; counted: string; note: string; refund: RefundOption | null; ownSiteId: string; currency: string; opening: string; showOpening: boolean };
const matchingNote = 'Counted cash matches the expected amount.';
// The server answers these after its replay check, so nothing was recorded.
const rejectedShift = ['shift_already_open', 'currency_unavailable', 'site_unavailable', 'commerce_disabled', 'shift_already_closed', 'shift_unavailable', 'refund_payout_pending', 'refund_not_approved'];
export const cash = (value: string | number | bigint, currency: string) => money(Number(value), currency || 'USD');
/** How far a count is from the expected cash: "Short $3.00", "Over $3.00", or nothing when it matches. */
export function countGap(difference: bigint | null, currency: string) { return difference ? `${difference < 0n ? 'Short' : 'Over'} ${cash(difference < 0n ? -difference : difference, currency)}` : ''; }
function amount(value: string) { if (!/^\d{1,11}(?:\.\d{1,2})?$/.test(value)) throw Error('Enter a cash amount with no more than two decimal places.'); const [whole, fraction = ''] = value.split('.'); const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0')); if (result > 1_000_000_000_000) throw Error('The cash amount exceeds the supported limit.'); return result; }
function countedDifference(value: string, shift: Shift) { try { return BigInt(amount(value.trim())) - BigInt(shift.expectedMinor); } catch { return null; } }

export default function CashShifts({ staff, selling, users = [], active = true, salesVersion = 0, openRequest = 0, selectedSiteId: sharedSiteId, onSite, onShifts, onOpened, onRefresh }: {
  staff: Staff; selling: boolean; users?: Staff[];
  /** False while another section is showing. Coming back reloads the expected cash. */
  active?: boolean; salesVersion?: number; openRequest?: number;
  selectedSiteId?: string; onSite?: (siteId: string) => void;
  /** The agent's open shifts, or null when they could not be read. */
  onShifts?: (open: Shift[] | null) => void; onOpened?: (siteName: string) => void;
  /** Refresh shifts was chosen, so other totals on the same page are read again too. */
  onRefresh?: () => void;
}) {
  // Verifying the sign-in leaves this page; the same count or opening comes back, without its tick.
  const returned: Partial<Form> | null = useReturnedForm(staff.staffId, (): Form => ({ closing, counted, note, refund, ownSiteId, currency, opening, showOpening }), 'shift');
  const [shifts, setShifts] = useState<Shift[]>([]), [sites, setSites] = useState<Site[]>([]), [currencies, setCurrencies] = useState<string[]>([]);
  const [refundOptions, setRefundOptions] = useState<RefundOption[]>([]), [refund, setRefund] = useState<RefundOption | null>(returned?.refund ?? null);
  const [ownSiteId, setOwnSiteId] = useState(returned?.ownSiteId ?? ''), [currency, setCurrency] = useState(returned?.currency ?? ''), [opening, setOpening] = useState(returned?.opening ?? '');
  const [closing, setClosing] = useState<Shift | null>(returned?.closing ?? null), [counted, setCounted] = useState(returned?.counted ?? ''), [note, setNote] = useState(returned?.note ?? '');
  const [draft, setDraft] = useState<Draft | null>(null), [confirmed, setConfirmed] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [showOpening, setShowOpening] = useState(returned?.showOpening === true), [readState, setReadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [activeOnly, setActiveOnly] = useState(false), [nextCursor, setNextCursor] = useState<string | null>(null), [canFilter, setCanFilter] = useState(false);
  // The very first read got no answer, so nothing here is known yet.
  const everRead = useRef(false), [unread, setUnread] = useState(false);
  const live = useRef(false), readRevision = useRef(0), writing = useRef(false), refusal = useRef(''), formHeading = useRef<HTMLHeadingElement>(null);
  const owner = `staff:${staff.staffId}`, agentView = staff.role === 'agent';
  const whereabouts = [sites, sharedSiteId ?? ownSiteId, undefined, undefined, agentView ? lastSellingSite(staff.staffId) : ''] as const;
  const siteId = sellingSiteId(...whereabouts), pausedSite = everRead.current ? pausedSiteId(...whereabouts) : '';
  function clearOnAccessLoss(error: unknown) {
    if (!(error instanceof ApiError) || ![401, 403].includes(error.status)) return;
    setShifts([]); setRefundOptions([]); setNextCursor(null); setCanFilter(false); setClosing(null); setConfirmed(false);
  }
  async function refresh(openOnly = activeOnly, before: string | null = null) {
    const revision = ++readRevision.current;
    setReadState('loading');
    try {
      await verifyStaff(staff);
      const [result, locations] = await Promise.all([
        api<{ shifts: Shift[]; currencies: string[]; refundOptions?: RefundOption[]; nextCursor?: string | null }>(cashListUrl('/api/staff/cash-shifts', openOnly, before)),
        api<{ sites: Site[] }>('/api/staff/sites'),
      ]);
      if (!live.current || revision !== readRevision.current) return;
      setShifts(previous => before ? [...previous, ...result.shifts] : result.shifts);
      setClosing(shift => { const current = result.shifts.find(item => item.id === shift?.id); return current ? current.closedAt ? null : current : shift; });
      setCanFilter(result.nextCursor !== undefined); setNextCursor(result.nextCursor ?? null); setActiveOnly(openOnly);
      const options = result.refundOptions ?? [];
      setRefundOptions(options); setRefund(selected => options.find(option => option.siteId === selected?.siteId && option.currency === selected.currency) ?? null);
      setCurrencies(result.currencies); setSites(locations.sites); setCurrency(value => value || result.currencies[0] || '');
      if (!before) reportOpen(result.shifts);
      everRead.current = true; setUnread(false); setReadState('ready');
    } catch (error) {
      if (live.current && revision === readRevision.current) { setReadState('failed'); setUnread(!everRead.current && unanswered(error)); clearOnAccessLoss(error); if (!before) onShifts?.(null); }
      throw error;
    }
  }
  // The agent's own open shifts, which Sell goes by.
  const reportOpen = (list: Shift[]) => onShifts?.(list.filter(shift => !shift.closedAt && !shift.refundOnly && shift.agentId === staff.staffId));
  async function showPage(openOnly: boolean, before: string | null = null) {
    const previousFilter = activeOnly;
    setActiveOnly(openOnly); setBusy(true); setMessage('');
    try { await refresh(openOnly, before); }
    catch (error) { if (live.current) { setActiveOnly(previousFilter); setMessage(messageFor(error)); } }
    finally { if (live.current) setBusy(false); }
  }
  function restoreSaved() {
    const saved = sessionStorage.getItem(`pamofi.operation:${owner}:cash-shift`);
    if (saved) setDraft(JSON.parse(JSON.parse(saved).payload) as Draft);
  }
  async function load(): Promise<unknown> {
    setBusy(true); setMessage('');
    try { await refresh(); if (live.current) restoreSaved(); }
    catch (error) { if (live.current) setMessage(messageFor(error)); return error; }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; ++readRevision.current; }; }, [staff.staffId, staff.version]);
  useKeepAsking(unread, async () => { if (busy) return; const error = await load(); if (error) throw error; });
  // Sales and refunds change the expected cash after this section first loads.
  const shown = useRef({ active, salesVersion });
  useEffect(() => {
    const previous = shown.current; shown.current = { active, salesVersion };
    if ((active && !previous.active) || salesVersion !== previous.salesVersion) {
      if (writing.current) return;
      // Why the service refused a step, such as a refund that had to come first, may be settled by now. What was not sent is still not sent.
      setMessage(text => text === refusal.current ? '' : text); void (unread ? load() : refresh().catch(() => { /* The read status below reports it. */ }));
    }
  }, [active, salesVersion]);
  useEffect(() => { if (openRequest) { setShowOpening(true); setClosing(null); setRefund(null); setConfirmed(false); } }, [openRequest]);
  // A saved request must be noticed before anything else in this section.
  useEffect(() => { if (active && draft && !writing.current) formHeading.current?.focus(); }, [active, !!draft]);
  // The amount being confirmed belongs to one site and one expected balance.
  useEffect(() => {
    if (writing.current) return;
    setConfirmed(false);
    if (closing && countedDifference(counted, closing) !== 0n) setNote(current => current === matchingNote ? '' : current);
  }, [siteId, closing?.expectedMinor]);
  function changeCount(value: string) {
    setCounted(value);
    const matches = !!closing && countedDifference(value, closing) === 0n;
    setNote(current => matches && !current.trim() ? matchingNote : !matches && current === matchingNote ? '' : current);
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault(); if (busy || !confirmed || (!draft && !closing && !refund && (!selling || !siteId || !currency))) return;
    let request: Draft;
    if (!draft && closing && note.trim().length < 10) { setMessage('Enter a note of at least 10 characters.'); return; }
    try { request = draft ?? (closing ? { path: `/api/staff/cash-shifts/${closing.id}/close`, body: { countedMinor: amount(counted.trim()), note: note.trim() } } : { path: '/api/staff/cash-shifts', body: { siteId: refund?.siteId ?? siteId, currency: refund?.currency ?? currency, openingMinor: amount(opening.trim()), ...(refund ? { refundOnly: true as const } : {}) } }); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Check the cash amount.'); return; }
    setBusy(true); writing.current = true; setMessage('');
    let firstTry = false, sent = false;
    const reset = () => { setDraft(null); setClosing(null); setRefund(null); setConfirmed(false); setCounted(''); setNote(''); };
    try {
      await verifyStaff(staff); firstTry = isFirstTry(owner, 'cash-shift'); const key = mutationIntent(owner, 'cash-shift', request); sent = true;
      const saved = await api<{ shift?: Shift } | undefined>(request.path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(request.body) });
      finishMutation(owner, 'cash-shift'); if (!live.current) return;
      const opened = 'openingMinor' in request.body ? request.body : null;
      // Sell knows the change at once, also when the list below cannot be read again.
      const written = saved?.shift;
      if (written?.id) { const changed = [written, ...shifts.filter(shift => shift.id !== written.id)]; setShifts(changed); reportOpen(changed); }
      reset(); setShowOpening(false); setOpening('');
      setMessage(!opened ? 'Shift closed. Your count is saved.' : `${opened.refundOnly ? 'Refund shift' : 'Shift'} opened at ${opened.refundOnly && refund ? refund.siteName : siteName(opened.siteId)}.`);
      if (opened && !opened.refundOnly) onOpened?.(siteName(opened.siteId));
      // The write is final. A failed reload is reported on its own.
      await refresh().catch(() => undefined);
    } catch (error) {
      const rejected = error instanceof ApiError && (
        (error.status === 409 && rejectedShift.includes(error.code)) ||
        (error.status === 400 && ['invalid_shift', 'invalid_shift_close'].includes(error.code))
      );
      const stopped = stoppedBySignInCheck(error, firstTry);
      if (stopped) finishMutation(owner, 'cash-shift');
      if (!live.current) { if (rejected) finishMutation(owner, 'cash-shift'); return; }
      clearOnAccessLoss(error);
      if (rejected) { finishMutation(owner, 'cash-shift'); reset(); await refresh().catch(() => undefined); }
      // From here on only the same request may be sent again.
      else if (sent && !stopped) setDraft(request);
      const answer = stopped ? signInCheckMessage : !sent && !draft && !(error instanceof ApiError) ? 'Nothing was sent. Check your connection, then confirm again.'
        : messageFor(error, rejected ? 'This shift change was not saved. Review the details, then try again.' : 'No answer yet. Send it again to see the result.');
      if (rejected) refusal.current = answer;
      if (live.current) setMessage(answer);
    } finally { writing.current = false; if (live.current) setBusy(false); }
  }
  const hasOpenShift = shifts.some(shift => !shift.closedAt);
  const showForm = !!(draft || closing || refund || showOpening || !hasOpenShift || refundOptions.length);
  const siteName = (id: string) => siteNameOf(sites, id) ?? id;
  const savedShift = draft && 'countedMinor' in draft.body ? shifts.find(shift => draft.path === `/api/staff/cash-shifts/${shift.id}/close`) : undefined;
  const difference = closing ? countedDifference(counted, closing) : null, shownMessage = useSignInText(message);
  return <section className="workspace-card"><div className="workspace-section-head">{agentView ? <p>Open a shift before you take cash. Count the cash and close it at the end of the day.</p>
    : <div><h3>Cash shifts</h3><p>Expected cash is the cash at the start plus cash sales, minus refunds.</p></div>}<button className="secondary" disabled={busy} onClick={() => { onRefresh?.(); void load(); }}>Refresh shifts</button></div>
    {agentView && (readState !== 'loading' || shifts.length > 0 || !!draft) && !showForm && <button type="button" className="secondary" disabled={busy} onClick={() => { setShowOpening(true); setConfirmed(false); }}>Open another shift</button>}
    {agentView && (sites.length > 0 || readState === 'ready' || !!draft) && showForm && <form className="form-grid" onSubmit={submit}><h4 ref={formHeading} tabIndex={-1}>{draft ? 'One shift step has no answer yet' : closing ? 'Close cash shift' : refund ? 'Open refund-only shift' : 'Open cash shift'}</h4>
      {!draft && !closing && !refund && refundOptions.length > 0 && <div><p>An approved refund needs a cash shift. Count the cash available for the return.</p>{refundOptions.map(option => <button type="button" className="secondary" key={option.siteId + option.currency} disabled={busy} onClick={() => { setRefund(option); setConfirmed(false); setOpening(''); }}>Open refund shift for {option.siteName} · {option.currency}</button>)}</div>}
      {draft ? <div className="notice">{'countedMinor' in draft.body
          ? <p><strong>Close the shift{savedShift ? ` at ${siteName(savedShift.siteId)}` : ''} with {cash(draft.body.countedMinor, savedShift?.currency ?? currencies[0])}</strong><br />{draft.body.note}</p>
          : <p><strong>Open a {draft.body.refundOnly ? 'refund ' : ''}shift at {siteName(draft.body.siteId)} with {cash(draft.body.openingMinor, draft.body.currency)}</strong></p>}
        <p>Send it again to see the result. It is counted once.</p></div>
        : <fieldset disabled={busy} onChange={() => setConfirmed(false)}>{closing ? <>
          <p>{siteName(closing.siteId)} · Expected {cash(closing.expectedMinor, closing.currency)}</p>
          <label>Counted cash<input required inputMode="decimal" value={counted} onChange={event => changeCount(event.target.value)} /></label>
          {difference !== null && <p role="status">{difference === 0n ? 'Your count matches.' : `${countGap(difference, closing.currency)}. Explain it in the note.`}</p>}
          <label>Note<textarea required minLength={10} maxLength={500} value={note} onChange={event => setNote(event.target.value)} /></label></>
          : <>{refund ? <p>{refund.siteName} · {refund.currency} · Refunds only</p> : <>
            <label>Site<select required value={siteId} onChange={event => { setOwnSiteId(event.target.value); onSite?.(event.target.value); }}><option value="">Choose a site</option>{sites.map(site => <option key={site.id} value={site.id} disabled={site.enabled === false}>{site.name}</option>)}</select></label>
            {pausedSite && <p className="notice">{pausedSales(sites, pausedSite)}</p>}
            {currencies.length > 1 && <label>Currency<select required value={currency} onChange={event => setCurrency(event.target.value)}>{currencies.map(value => <option key={value}>{value}</option>)}</select></label>}</>}
            <label>Cash in your box now<input required inputMode="decimal" placeholder="0.00" value={opening} onChange={event => setOpening(event.target.value)} /><small>Type 0 if it is empty.</small></label></>}</fieldset>}
      <label className="check-label"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />{draft ? 'I have not changed the cash since then.' : 'I have counted the cash and confirm this amount.'}</label>
      {message && <p role="status" className="feedback">{shownMessage}</p>}
      <button className="primary" disabled={busy || !confirmed || (!draft && !closing && !refund && (!selling || !siteId || !currency))}>{draft ? 'Send it again' : closing ? 'Confirm counted cash and close' : refund ? 'Confirm refund-only shift' : 'Open shift'}</button>
      {refund && !draft && !closing && <button type="button" className="secondary" disabled={busy} onClick={() => { setRefund(null); setConfirmed(false); }}>Cancel refund shift</button>}
      {closing && !draft && <button type="button" className="secondary" disabled={busy} onClick={() => { setClosing(null); setConfirmed(false); }}>Keep shift open</button>}
      {showOpening && hasOpenShift && !closing && !refund && !draft && <button type="button" className="secondary" disabled={busy} onClick={() => { setShowOpening(false); setConfirmed(false); }}>Cancel</button>}
    </form>}
    {message && !(agentView && (sites.length > 0 || readState === 'ready' || !!draft) && showForm) && <p role="status" className="feedback">{shownMessage}</p>}
    {canFilter && (!agentView || activeOnly || !!nextCursor || shifts.some(shift => shift.closedAt)) && <label className="check-label"><input type="checkbox" checked={activeOnly} disabled={busy} onChange={event => void showPage(event.target.checked)} />Open shifts only</label>}
    {readState === 'loading' && shifts.length === 0 && <p role="status">Loading cash shifts…</p>}
    {readState === 'failed' && <p className="notice" role="status">{shifts.length ? 'Cash shifts could not be refreshed. These are the last confirmed records.' : 'Cash shifts could not be loaded. Choose Refresh shifts to try again.'}</p>}
    {shifts.length === 0 ? readState === 'ready' && <p>{activeOnly ? 'No open cash shifts.' : agentView ? 'No shifts yet.' : 'No cash shifts yet. An agent opens one before taking cash.'}</p>
      : <div className="table-scroll"><table className="stack-table"><thead><tr><th>Shift</th>{!agentView && <><th>Cash sales</th><th>Refunds</th><th>Commission</th></>}<th>Expected cash</th><th>Count and difference</th>{agentView && <th>Action</th>}</tr></thead><tbody>{shifts.map(shift => <tr key={shift.id}>
        <td data-label="Shift"><strong>{siteName(shift.siteId)}</strong><small>{shift.closedAt ? `Closed · ${staffDate(shift.openedAt)} to ${staffDate(shift.closedAt)}` : `Open since ${staffDate(shift.openedAt)}`}{shift.refundOnly ? ' · Refunds only' : ''}</small>
          {forgottenShift(shift) && <span className="status-pill status-pending">Not closed since {shortDay(shift.openedAt)}</span>}
          {agentView ? <details><summary>Shift details</summary>
            <small>Sales: {cash(shift.salesMinor, shift.currency)} · {shift.saleCount} sales</small><small>Refunds: {cash(shift.refundsMinor, shift.currency)}</small>
            <small>Commission: {cash(shift.commissionMinor, shift.currency)} · Reversed: {cash(shift.commissionReversedMinor, shift.currency)}</small><small>Reference: {shift.id}</small></details>
            : <><small>Agent: {users.find(user => user.staffId === shift.agentId)?.displayName ?? shift.agentId}</small><details><summary>Shift details</summary><small>Reference: {shift.id}</small></details></>}</td>
        {!agentView && <><td data-label="Cash sales">{cash(shift.salesMinor, shift.currency)}<small>{shift.saleCount} sales</small></td><td data-label="Refunds">{cash(shift.refundsMinor, shift.currency)}</td><td data-label="Commission">{cash(shift.commissionMinor, shift.currency)}<small>Reversed: {cash(shift.commissionReversedMinor, shift.currency)}</small></td></>}
        <td data-label="Expected cash">{cash(shift.expectedMinor, shift.currency)}</td>
        <td data-label="Count and difference">{shift.countedMinor === null ? 'Not counted yet' : <>{cash(shift.countedMinor, shift.currency)} {BigInt(shift.differenceMinor ?? '0') === 0n ? <small>Count matches</small> : <span className="status-pill status-pending">{countGap(BigInt(shift.differenceMinor!), shift.currency)}</span>}<small>{shift.closeNote}</small></>}</td>
        {agentView && <td data-label="Action">{shift.closedAt ? 'Closed' : <button className="secondary" disabled={busy || !!draft} onClick={() => { setClosing(shift); setRefund(null); setCounted(''); setNote(''); setConfirmed(false); setMessage(''); requestAnimationFrame(() => formHeading.current?.focus()); }}>Count and close</button>}</td>}
      </tr>)}</tbody></table></div>}
    {nextCursor && <button type="button" className="secondary" disabled={busy} onClick={() => void showPage(activeOnly, nextCursor)}>Load more shifts</button>}
  </section>;
}
