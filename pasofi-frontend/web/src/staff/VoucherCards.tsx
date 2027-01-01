import { type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { askAgainMessage, bundleTerms, finishMutation, messageFor, money, mutationIntent, staffDate, type Product, type Staff } from '../business';
import { formatVoucherCode, normalizePrintedVoucher, voucherCharacters } from '../printed-voucher';
import ActionResult from './ActionResult';
import CardScanner from './CardScanner';
import CodeEntry, { lookUpCard } from './CodeEntry';
import { bundleLabel, shortDay } from './labels';
import { useOpenedSale } from './OpenedSale';
import { StaffCapabilities } from './staff-capabilities';
import { failedMessage, isFirstTry, signInCheckMessage, stoppedBySignInCheck, useReturnedForm } from './staff-session';
import { CARDS_PER_SHEET, clearVoucherCardPrint, printVoucherCards, type CardBatch, type SheetCard } from './VoucherCardSheet';

type Draft = { bundleId: string; agentId: string | null; quantity: number; reason: string };
type Form = { bundleId: string; agentId: string; quantity: string; reason: string; voidingId: string; voidReason: string };
const operation = 'voucher-cards';
// Only these answers come after the server's replay check and a rollback.
const rejected = ['invalid_card_batch', 'card_agent_not_eligible', 'bundle_unavailable', 'time_only_unavailable'];

/** What became of one printed card, in a sentence. Until the page is ready a code waits in its field and is then checked. */
function CheckCard({ staff, users, ready, verify }: { staff: Staff; users: Staff[]; ready: boolean; verify: () => Promise<void> }) {
  const invoicesEnabled = useContext(StaffCapabilities)?.invoices === true, sale = useOpenedSale({ staff, verify, invoicesEnabled });
  const [code, setCode] = useState(''), [busy, setBusy] = useState(false), [scanning, setScanning] = useState(false), [answer, setAnswer] = useState<{ text: string; saleId?: string }>({ text: '' }), live = useRef(false), scanOpener = useRef<HTMLElement | null>(null), [waiting, setWaiting] = useState('');
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { if (ready && waiting) { setWaiting(''); void check(waiting); } }, [ready, waiting]);
  function clear() { setAnswer({ text: '' }); setWaiting(''); sale.hide(); }
  function scan() { clear(); scanOpener.current = document.activeElement as HTMLElement | null; setScanning(true); }
  /** Closed without a card: back to the button, or on to the reason. */
  function stopScan(problem?: string) { setScanning(false); if (problem) setAnswer({ text: problem }); else scanOpener.current?.focus({ preventScroll: true }); }
  async function check(raw: string) {
    if (busy) return; const wanted = normalizePrintedVoucher(raw); clear();
    if (!voucherCharacters.test(wanted)) {
      setCode(raw); setAnswer({ text: /^[A-Z0-9]{4}[0-9]{1,3}$/.test(wanted) ? 'That is the number of the card. Type the 16-character code printed below it, or find its purchase under Sales.' : 'That code is not complete. A voucher card has 16 letters and numbers.' }); return;
    }
    setCode(formatVoucherCode(wanted));
    if (!ready) { setWaiting(wanted); return; }
    setBusy(true);
    try {
      await verify(); const card = await lookUpCard(wanted); if (!live.current) return;
      const name = users.find(person => person.staffId === card.sale?.agentId)?.displayName ?? 'an agent';
      const sold = card.sale && ` by ${name} at ${card.sale.siteName} on ${shortDay(card.sale.soldAt)}`;
      setAnswer({ text: `Card ${card.serial}: ${card.state === 'printed' ? 'Not activated yet' : card.state === 'void' ? 'Cancelled' : `Sold${sold ?? ''}`}.`, saleId: card.sale?.id });
    } catch (error) { if (live.current) setAnswer({ text: askAgainMessage(error, 'check the card again') }); }
    finally { if (live.current) setBusy(false); }
  }
  return <section className="workspace-card">
    <h3>Check a card</h3>
    <CodeEntry scanLabel="Scan a card" label="Or type the 16-character code" value={code} busy={busy} onScan={scan} onChange={value => { setCode(value); clear(); }} onCheck={event => { event.preventDefault(); void check(code); }}>
      <ActionResult text={waiting ? 'The code is kept and checked in a moment.' : answer.text} />
      {answer.saleId && <button type="button" className="secondary" disabled={sale.busy} onClick={event => void sale.openReceipt(answer.saleId!, event.currentTarget)}>Open this sale</button>}
    </CodeEntry>
    <div className="sale-opened">{sale.detail()}</div>
    {scanning && <CardScanner cards customers={false} onCode={(_, scanned) => { setScanning(false); void check(scanned); }} onClose={stopScan} />}
  </section>;
}

/** `checks`: a card can be looked up. `ready`: the team and the bundles are here as well, so cards can be printed. The scan button waits for neither. */
export default function VoucherCards({ staff, products, users, checks, ready, verify, children }: {
  staff: Staff; products: (Product & { published: boolean })[]; users: Staff[]; checks: boolean; ready: boolean; verify: () => Promise<void>; children: ReactNode;
}) {
  const owner = `staff:${staff.staffId}`, live = useRef(false);
  const published = products.filter(product => product.published), agents = users.filter(user => user.role === 'agent' && user.status === 'approved');
  const [batches, setBatches] = useState<CardBatch[]>([]), [nextCursor, setNextCursor] = useState<string | null>(null), [loaded, setLoaded] = useState(false);
  // `at` is the batch an answer belongs to; the form's own answers have none.
  const [busy, setBusy] = useState(false), [message, setMessage] = useState({ at: '', text: '' }), [pending, setPending] = useState(false);
  const say = (text: string, at = '') => setMessage({ at, text });
  const answer = (at = '') => <ActionResult text={message.at === at ? message.text : ''} />;
  // Verifying the sign-in leaves this page; the same request comes back filled in.
  const returned: Partial<Form> | null = useReturnedForm(staff.staffId, (): Form => ({ bundleId, agentId, quantity, reason, voidingId, voidReason }), 'voucher-cards');
  const [bundleId, setBundleId] = useState(returned?.bundleId ?? ''), [agentId, setAgentId] = useState(returned?.agentId ?? ''), [quantity, setQuantity] = useState(returned?.quantity ?? '20'), [reason, setReason] = useState(returned?.reason ?? '');
  const [voidingId, setVoidingId] = useState(returned?.voidingId ?? ''), [voidReason, setVoidReason] = useState(returned?.voidReason ?? '');
  const agentName = (id: string | null) => id ? agents.find(agent => agent.staffId === id)?.displayName ?? 'Assigned agent' : 'Any agent';

  async function load(before: string | null = null) {
    setBusy(true);
    try {
      const result = await api<{ batches: CardBatch[]; nextCursor?: string | null }>(`/api/admin/voucher-cards/batches${before ? `?before=${encodeURIComponent(before)}` : ''}`);
      if (live.current) { setBatches(previous => before ? [...new Map([...previous, ...result.batches].map(batch => [batch.id, batch])).values()] : result.batches); setNextCursor(result.nextCursor ?? null); setLoaded(true); setMessage(current => current.at === 'list' ? { at: '', text: '' } : current); }
    } catch (error) { if (live.current) say(messageFor(error), 'list'); }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => {
    live.current = true;
    const saved = sessionStorage.getItem(`pamofi.operation:${owner}:${operation}`);
    if (saved) {
      try {
        const draft = JSON.parse(JSON.parse(saved).payload) as Draft;
        setBundleId(draft.bundleId); setAgentId(draft.agentId ?? ''); setQuantity(String(draft.quantity)); setReason(draft.reason); setPending(true);
      } catch { finishMutation(owner, operation); }
    }
    return () => { live.current = false; queueMicrotask(clearVoucherCardPrint); };
  }, [staff.staffId, staff.version]);
  useEffect(() => { if (ready) void load(); }, [ready]);

  async function print(batch: CardBatch, at = batch.id) {
    const sheet = await api<{ batch: CardBatch; cards: SheetCard[] }>(`/api/admin/voucher-cards/batches/${batch.id}/sheet`);
    if (!live.current) return;
    const unsold = sheet.cards.filter(card => card.state === 'printed').length;
    if (!unsold) { say(`Batch ${batch.label} has no unsold cards left to print.`, at); return; }
    const printed = printVoucherCards(sheet.batch, sheet.cards, agentName(sheet.batch.agentId));
    say(printed
      ? `Printing ${printed} card${printed === 1 ? '' : 's'} from batch ${batch.label} on ${Math.ceil(printed / CARDS_PER_SHEET)} A4 sheet${printed > CARDS_PER_SHEET ? 's' : ''}. Cards stay inactive until an agent scans one and records the cash. Keep sheets out of public view.`
      : 'Printing is unavailable in this browser. Try again from a computer connected to the printer.', at);
  }

  async function create(event: React.FormEvent) {
    event.preventDefault(); if (busy) return;
    const draft: Draft = { bundleId, agentId: agentId || null, quantity: Number(quantity), reason: reason.trim() };
    if (!pending && (!bundleId || !Number.isInteger(draft.quantity) || draft.quantity < 1 || draft.quantity > 500 || draft.reason.length < 10)) {
      say('Choose a bundle, between 1 and 500 cards, and a reason of at least 10 characters.'); return;
    }
    setBusy(true); say('');
    let firstTry = false, sent = false;
    try {
      await verify();
      firstTry = isFirstTry(owner, operation); const key = mutationIntent(owner, operation, draft); sent = true;
      const result = await api<{ batch: CardBatch; replayed: boolean }>('/api/admin/voucher-cards/batches', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(draft) });
      finishMutation(owner, operation);
      if (!live.current) return;
      setPending(false); setReason(''); setBatches(previous => [result.batch, ...previous.filter(item => item.id !== result.batch.id)]);
      say(`Batch ${result.batch.label} is ready with ${result.batch.quantity} cards. Opening the print dialog…`);
      // The batch exists from here on. A retry of this form would create a second one.
      try { await print(result.batch, ''); }
      catch { if (live.current) say(`Batch ${result.batch.label} was created, but its cards could not be opened for printing. Choose Print unsold cards next to it. Don’t create another batch.`); }
    } catch (error) {
      const rolledBack = error instanceof ApiError && (error.status === 400 || (error.status === 409 && rejected.includes(error.code)));
      const stopped = stoppedBySignInCheck(error, firstTry);
      if (rolledBack || stopped) finishMutation(owner, operation);
      if (!live.current) return;
      if (rolledBack) setPending(false); else if (sent && !stopped) setPending(true);
      say(stopped ? signInCheckMessage : rolledBack ? `${messageFor(error)} No cards were created.` : !sent && !pending && !(error instanceof ApiError) ? 'Nothing was sent. Check your connection, then try again.'
        : messageFor(error, 'No answer yet. Send it again: it prints the same cards, never a second batch.'));
    } finally { if (live.current) setBusy(false); }
  }

  async function reprint(batch: CardBatch) {
    if (busy) return; setBusy(true); say('');
    try { await verify(); await print(batch); }
    catch (error) { if (live.current) say(failedMessage(error), batch.id); }
    finally { if (live.current) setBusy(false); }
  }

  async function cancelUnsold(event: React.FormEvent, batch: CardBatch) {
    event.preventDefault(); if (busy) return;
    if (voidReason.trim().length < 10) { say('Give a reason of at least 10 characters.', batch.id); return; }
    setBusy(true); say('');
    try {
      await verify();
      const result = await api<{ voided: number; batch: CardBatch }>(`/api/admin/voucher-cards/batches/${batch.id}/void`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: voidReason.trim() }) });
      if (!live.current) return;
      setBatches(previous => previous.map(item => item.id === batch.id ? result.batch : item)); setVoidingId(''); setVoidReason('');
      say(result.voided ? `Cancelled ${result.voided} unsold card${result.voided === 1 ? '' : 's'} in batch ${batch.label}. Sold cards are unaffected; refunds go through Cash and refunds.` : `Batch ${batch.label} had no unsold cards to cancel.`, batch.id);
    } catch (error) { if (live.current) say(failedMessage(error), batch.id); }
    finally { if (live.current) setBusy(false); }
  }

  const selected = published.find(product => product.id === bundleId), service = useContext(StaffCapabilities), canCheck = !service || service.salesSearch === true;
  return <div className="workspace-columns voucher-cards-admin"><div className="admin-stack">
    {canCheck && <CheckCard staff={staff} users={users} ready={checks} verify={verify} />}
    {children}
    {ready && <section className="workspace-card">
      <h3>Print voucher cards</h3>
      <p>Print A4 sheets of ten cards for one bundle. A card is worth nothing until an agent scans it and records the customer’s cash. The sale then takes one voucher from that agent’s stock, so give stock as usual.</p>
      <form className="form-grid" onSubmit={create}>
        {pending && <div className="notice"><p><strong>No answer yet: {quantity} cards of {bundleLabel(products, bundleId)} for {agentId ? agentName(agentId) : 'any agent'}</strong></p><p>Send it again to see the result. It prints the same cards, never a second batch.</p></div>}
        <fieldset disabled={busy || pending}>
          <label>Bundle<select required value={bundleId} onChange={event => setBundleId(event.target.value)}>
            <option value="">Choose a bundle</option>
            {published.map(product => <option key={product.id} value={product.id}>{bundleTerms(product, product.validity_seconds)} · {money(product.price_minor, product.currency)}</option>)}
          </select></label>
          <label>Agent<select value={agentId} onChange={event => setAgentId(event.target.value)}>
            <option value="">Any approved agent</option>
            {agents.map(agent => <option key={agent.staffId} value={agent.staffId}>{agent.displayName}</option>)}
          </select><small>Cards printed for one agent can only be activated by that agent.</small></label>
          <label>Number of cards<input required type="number" min={1} max={500} step={1} value={quantity} onChange={event => setQuantity(event.target.value)} />
            <small>{Number(quantity) > 0 ? `${Math.ceil(Number(quantity) / CARDS_PER_SHEET)} A4 sheet${Number(quantity) > CARDS_PER_SHEET ? 's' : ''}` : 'Ten cards per sheet'}{selected ? ` · face value ${money(selected.price_minor * (Number(quantity) || 0), selected.currency)}` : ''}</small></label>
          <label>Reason<textarea required minLength={10} maxLength={500} rows={2} value={reason} onChange={event => setReason(event.target.value)} placeholder="Cards for Kuwadzana weekend sales" /></label>
        </fieldset>
        <button className="primary" disabled={busy}>{pending ? 'Send it again' : 'Create and print cards'}</button>
        {answer()}
      </form>
    </section>}</div>
    {ready && <section className="workspace-card">
      <div className="workspace-section-head"><h3>Card batches</h3><button className="secondary" disabled={busy} onClick={() => void load()}>Refresh</button></div>
      {message.at === 'list' && <p className="feedback" role="status">{message.text}</p>}
      {!loaded ? message.at !== 'list' && <p role="status">Loading card batches…</p> : batches.length === 0 ? <p>No cards printed yet.</p> : <div className="table-scroll"><table className="stack-table stack-early">
        <thead><tr><th>Batch</th><th>Bundle</th><th>Cards</th><th>Actions</th></tr></thead>
        <tbody>{batches.map(batch => <tr key={batch.id}>
          <td data-label="Batch"><strong>{batch.label}</strong><small>{staffDate(batch.createdAt)}</small><small>{agentName(batch.agentId)}</small></td>
          <td data-label="Bundle"><strong>{bundleTerms(batch, batch.validitySeconds)}</strong><small>{money(batch.priceMinor, batch.currency)}{batch.published ? '' : ' · no longer on sale'}</small></td>
          <td data-label="Cards">{batch.counts.printed} unsold<small>{batch.counts.sold} sold · {batch.counts.void} cancelled</small></td>
          <td data-label="Actions">
            <button className="secondary" disabled={busy || batch.counts.printed === 0} onClick={() => void reprint(batch)}>Print unsold cards</button>
            <button className="secondary" disabled={busy || batch.counts.printed === 0} aria-expanded={voidingId === batch.id} onClick={() => { setVoidingId(voidingId === batch.id ? '' : batch.id); setVoidReason(''); }}>Cancel unsold cards</button>
            {voidingId === batch.id && <form className="form-grid" onSubmit={event => void cancelUnsold(event, batch)}>
              <label>Reason<textarea required minLength={10} maxLength={500} rows={2} value={voidReason} onChange={event => setVoidReason(event.target.value)} placeholder="Sheet lost at the site" /></label>
              <button className="primary" disabled={busy}>Cancel {batch.counts.printed} unsold card{batch.counts.printed === 1 ? '' : 's'}</button>
            </form>}
            {answer(batch.id)}
          </td>
        </tr>)}</tbody>
      </table></div>}
      {nextCursor && <button type="button" className="secondary" disabled={busy} onClick={() => void load(nextCursor)}>Load more batches</button>}
    </section>}
  </div>;
}
