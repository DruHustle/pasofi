import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { type Site, type Staff, finishMutation, localDate, messageFor, mutationIntent } from '../business';
import { verifyStaff } from './staff-session';

type Review = { id: string; customerId: string; siteId: string; nasId: string; state: string; version: string; uploadHigh: string; downloadHigh: string; chargedBytes: string; reservedBytes: string | null; absentVerifiedAt: string | null; credentialFencedAt: string | null; reason: string; accountingAnomaly: boolean };
type Resolution = { expectedVersion: string; finalUpload: string; finalDownload: string; reason: string; evidenceReference: string };
const reasons: Record<string, string> = { usage_requires_reconciliation: 'the final usage was never confirmed' };
// The server answers these after its replay check, so nothing was closed.
const refusals: Record<string, string> = {
  stale_review: 'This session changed while you were reviewing it. Check the latest record, then enter the final counters again.',
  review_not_required: 'This session no longer needs a review.',
  another_session_unresolved: 'This customer has another open session. Resolve that one first.',
  fresh_independent_absence_required: 'PasoFi hasn’t confirmed recently that this session is off the router. Refresh in a minute, then try again.',
  final_usage_not_bounded: 'These counters are lower than the recorded usage, or higher than the bundle allows. Check them against the router evidence.',
  invalid_resolution: 'Check the counters, evidence reference and reason. The reference and reason need at least 10 characters.',
  not_found: 'This session is no longer listed for review.',
};
function megabytes(bytes: string) {
  const value = BigInt(bytes), whole = value / 1_000_000n, tenth = value % 1_000_000n / 100_000n;
  return `${new Intl.NumberFormat().format(whole)}.${tenth} MB`;
}
const both = (bytes: string) => `${megabytes(bytes)} (${bytes} bytes)`;
export default function NetworkReviews({ staff, sites = [] }: { staff: Staff; sites?: Site[] }) {
  const [reviews, setReviews] = useState<Review[]>([]), [offset, setOffset] = useState<number | null>(null), [selected, setSelected] = useState<Review | null>(null);
  const [upload, setUpload] = useState(''), [download, setDownload] = useState(''), [reason, setReason] = useState(''), [evidence, setEvidence] = useState(''), [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [loaded, setLoaded] = useState(false);
  const live = useRef(false), heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (selected) heading.current?.focus(); }, [selected?.id]);
  const verify = () => verifyStaff(staff), owner = `staff:${staff.staffId}`;
  const siteName = (id: string) => sites.find(site => site.id === id)?.name ?? `Site ${id}`;
  async function reload(more = false) {
    await verify();
    const result = await api<{ reviews: Review[]; hasMore: boolean; nextOffset: number | null }>(`/api/admin/network/reviews${more && offset !== null ? `?offset=${offset}` : ''}`);
    if (!live.current) return;
    setReviews(previous => more ? [...new Map([...previous, ...result.reviews].map(item => [item.id, item])).values()] : result.reviews);
    setOffset(result.hasMore ? result.nextOffset : null); setLoaded(true);
    setSelected(current => current ? result.reviews.find(item => item.id === current.id) ?? (more ? current : null) : null);
  }
  async function load(more = false) {
    if (busy) return; setBusy(true); setMessage('');
    try { await reload(more); }
    catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, [staff.staffId, staff.version]);
  function select(review: Review) { setSelected(review); setUpload(''); setDownload(''); setReason(''); setEvidence(''); setConfirmed(false); setMessage(''); restore(review); }
  // A request stopped by a staff verification, or with an unknown result, must be repeated with the same values.
  function restore(review: Review) {
    try {
      const saved = sessionStorage.getItem(`pamofi.operation:${owner}:network-review:${review.id}`);
      if (!saved) return;
      const values = JSON.parse(JSON.parse(saved).payload) as Resolution;
      // A changed record can never accept the old request.
      if (values.expectedVersion !== review.version) { finishMutation(owner, `network-review:${review.id}`); return; }
      setUpload(values.finalUpload); setDownload(values.finalDownload); setReason(values.reason); setEvidence(values.evidenceReference);
      setMessage('Your earlier entry is restored. Its result is not confirmed yet, so submit the same values again.');
    } catch { /* The reviewer can enter the counters again. */ }
  }
  async function resolve(event: React.FormEvent) {
    event.preventDefault(); if (busy || !selected || !confirmed) return;
    if (!/^\d+$/.test(upload) || !/^\d+$/.test(download) || BigInt(upload) < BigInt(selected.uploadHigh) || BigInt(download) < BigInt(selected.downloadHigh)) { setMessage('Enter whole byte counts that are at least as high as the recorded upload and download.'); return; }
    const payload = { expectedVersion: selected.version, finalUpload: upload, finalDownload: download, reason: reason.trim(), evidenceReference: evidence.trim() };
    setBusy(true); setMessage('');
    try {
      await verify(); const operation = `network-review:${selected.id}`, key = mutationIntent(owner, operation, payload);
      const result = await api<{ state: string; grantId: string; chargedBytes: string; additionalBytes: string; replayed: boolean }>(`/api/admin/network/reviews/${selected.id}/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(payload) });
      if (result.state !== 'closed' || result.grantId !== selected.id) throw Error('unverified_resolution');
      finishMutation(owner, operation);
      if (live.current) { setReviews(previous => previous.filter(item => item.id !== selected.id)); setSelected(null); setMessage(`Session closed. ${both(result.chargedBytes)} charged to the customer in total.${result.replayed ? ' This was already recorded.' : ''} This session no longer stops them connecting.`); }
    } catch (error) {
      const refused = error instanceof ApiError && [400, 404, 409].includes(error.status) && error.code in refusals;
      if (refused) finishMutation(owner, `network-review:${selected.id}`);
      if (!live.current) return;
      setConfirmed(false);
      if (error instanceof ApiError && error.code === 'idempotency_conflict') { restore(selected); return; }
      if (refused && ['stale_review', 'review_not_required', 'not_found'].includes((error as ApiError).code)) await reload().catch(() => undefined);
      if (live.current) setMessage(refused ? refusals[(error as ApiError).code] : messageFor(error, 'PasoFi couldn’t confirm the result. Submit the same values again; the session stays blocked until then.'));
    }
    finally { if (live.current) setBusy(false); }
  }
  return <section className="workspace-card"><div className="workspace-section-head"><div><h3>Wi-Fi sessions to review</h3><p>These customers can’t start a new connection until you confirm how much data their last one used. Use the router’s final counters, never an estimate.</p></div><button className="secondary" disabled={busy} onClick={() => load()}>Refresh network reviews</button></div>
    {message && !selected && <p className="feedback" role="status">{message}</p>}
    {!loaded ? !message && <p role="status">Loading sessions…</p> : reviews.length === 0 ? <p>No sessions need a review.</p> : <div className="table-scroll"><table className="stack-table"><thead><tr><th>Site</th><th>Recorded usage</th><th>Router check</th><th>Review</th></tr></thead><tbody>{reviews.map(review => <tr key={review.id}>
      <td data-label="Site"><strong>{siteName(review.siteId)}</strong><small>Session {review.id}</small></td>
      <td data-label="Recorded usage">Upload {both(review.uploadHigh)}<small>Download {both(review.downloadHigh)}</small><small>{review.reservedBytes === null ? 'Unlimited bundle' : `Held for this session: ${both(review.reservedBytes)}`}</small></td>
      <td data-label="Router check">{review.absentVerifiedAt ? `Off the router since ${localDate(review.absentVerifiedAt)}` : 'Not confirmed off the router yet'}<small>{review.credentialFencedAt ? 'Old sign-in blocked' : 'Old sign-in not blocked yet'}</small></td>
      <td data-label="Review"><button className="secondary" disabled={busy} onClick={() => select(review)}>Review final accounting</button></td></tr>)}</tbody></table></div>}
    {offset !== null && <button className="secondary" disabled={busy} onClick={() => load(true)}>Load more network reviews</button>}
    {selected && <form className="form-grid" onSubmit={resolve}><h4 ref={heading} tabIndex={-1}>Confirm final usage at {siteName(selected.siteId)}</h4><p>Why it’s here: {reasons[selected.reason] ?? selected.reason.replace(/_/g, ' ')}. Session {selected.id}, record version {selected.version}.</p>
      <p>Router counters: bytes-in and Acct-Input are the customer's upload. bytes-out and Acct-Output are their download.</p>
      {selected.reservedBytes !== null && BigInt(selected.uploadHigh) + BigInt(selected.downloadHigh) > BigInt(selected.reservedBytes) &&
        <p className="notice">The router reported more than was held for this session. Check both final counters against separate evidence. The maximum customer charge is {both(selected.reservedBytes)}.</p>}
      <fieldset disabled={busy}>
        <label>Verified final upload bytes<input required inputMode="numeric" pattern="[0-9]+" value={upload} onChange={event => setUpload(event.target.value)} /><small>{/^\d{1,20}$/.test(upload) ? `${megabytes(upload)}. ` : ''}At least {both(selected.uploadHigh)}</small></label>
        <label>Verified final download bytes<input required inputMode="numeric" pattern="[0-9]+" value={download} onChange={event => setDownload(event.target.value)} /><small>{/^\d{1,20}$/.test(download) ? `${megabytes(download)}. ` : ''}At least {both(selected.downloadHigh)}</small></label>
        <label>Evidence reference<input required minLength={10} maxLength={500} value={evidence} onChange={event => setEvidence(event.target.value)} placeholder="Where you saw the final counters" /></label>
        <label>Resolution reason<textarea required minLength={10} maxLength={500} rows={3} value={reason} onChange={event => setReason(event.target.value)} /></label>
        <label className="check-label"><input type="checkbox" required checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />These are verified final cumulative router counts, not estimates. I have checked the evidence reference.</label></fieldset>
      {(!selected.absentVerifiedAt || !selected.credentialFencedAt) && <p className="notice">PasoFi hasn’t yet confirmed that this session is off the router with its old sign-in blocked. Refresh in a minute.</p>}
      {message && <p className="feedback" role="status">{message}</p>}
      <button className="primary" disabled={busy || !confirmed || !selected.absentVerifiedAt || !selected.credentialFencedAt}>Resolve using verified final counts</button></form>}
  </section>;
}
