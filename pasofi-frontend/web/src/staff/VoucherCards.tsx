import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { allowanceDataLabel, finishMutation, localDate, messageFor, money, mutationIntent, type Product, type Staff } from '../business';
import { planName } from '../planName';
import { CARDS_PER_SHEET, clearVoucherCardPrint, printVoucherCards, type CardBatch, type SheetCard } from './VoucherCardSheet';

type Draft = { bundleId: string; agentId: string | null; quantity: number; reason: string };
const operation = 'voucher-cards';
// Only these answers come after the server's replay check and a rollback.
const rejected = ['invalid_card_batch', 'card_agent_not_eligible', 'bundle_unavailable', 'time_only_unavailable'];

export default function VoucherCards({ staff, products, agents, verify }: {
  staff: Staff; products: (Product & { published: boolean })[]; agents: Staff[]; verify: () => Promise<void>;
}) {
  const owner = `staff:${staff.staffId}`, live = useRef(false);
  const published = products.filter(product => product.published);
  const [batches, setBatches] = useState<CardBatch[]>([]), [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [pending, setPending] = useState(false);
  const [bundleId, setBundleId] = useState(''), [agentId, setAgentId] = useState(''), [quantity, setQuantity] = useState('20'), [reason, setReason] = useState('');
  const [voidingId, setVoidingId] = useState(''), [voidReason, setVoidReason] = useState('');
  const agentName = (id: string | null) => id ? agents.find(agent => agent.staffId === id)?.displayName ?? 'Assigned agent' : 'Any agent';

  async function load() {
    setBusy(true);
    try {
      const result = await api<{ batches: CardBatch[] }>('/api/admin/voucher-cards/batches');
      if (live.current) { setBatches(result.batches); setLoaded(true); }
    } catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => {
    live.current = true;
    const saved = sessionStorage.getItem(`pamofi.operation:${owner}:${operation}`);
    if (saved) {
      try {
        const draft = JSON.parse(JSON.parse(saved).payload) as Draft;
        setBundleId(draft.bundleId); setAgentId(draft.agentId ?? ''); setQuantity(String(draft.quantity)); setReason(draft.reason); setPending(true);
        setMessage('A card batch request is awaiting confirmation. Retry it safely before printing another batch; it cannot create two batches.');
      } catch { finishMutation(owner, operation); }
    }
    void load();
    return () => { live.current = false; queueMicrotask(clearVoucherCardPrint); };
  }, [staff.staffId, staff.version]);

  async function print(batch: CardBatch) {
    const sheet = await api<{ batch: CardBatch; cards: SheetCard[] }>(`/api/admin/voucher-cards/batches/${batch.id}/sheet`);
    if (!live.current) return;
    const unsold = sheet.cards.filter(card => card.state === 'printed').length;
    if (!unsold) { setMessage(`Batch ${batch.label} has no unsold cards left to print.`); return; }
    const printed = printVoucherCards(sheet.batch, sheet.cards, agentName(sheet.batch.agentId));
    setMessage(printed
      ? `Printing ${printed} card${printed === 1 ? '' : 's'} from batch ${batch.label} on ${Math.ceil(printed / CARDS_PER_SHEET)} A4 sheet${printed > CARDS_PER_SHEET ? 's' : ''}. Cards stay inactive until an agent scans one and records the cash. Keep sheets out of public view.`
      : 'Printing is unavailable in this browser. Try again from a computer connected to the printer.');
  }

  async function create(event: React.FormEvent) {
    event.preventDefault(); if (busy) return;
    const draft: Draft = { bundleId, agentId: agentId || null, quantity: Number(quantity), reason: reason.trim() };
    if (!pending && (!bundleId || !Number.isInteger(draft.quantity) || draft.quantity < 1 || draft.quantity > 500 || draft.reason.length < 10)) {
      setMessage('Choose a bundle, between 1 and 500 cards, and a reason of at least 10 characters.'); return;
    }
    setBusy(true); setMessage('');
    try {
      await verify();
      const key = mutationIntent(owner, operation, draft); setPending(true);
      const result = await api<{ batch: CardBatch; replayed: boolean }>('/api/admin/voucher-cards/batches', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(draft) });
      finishMutation(owner, operation);
      if (!live.current) return;
      setPending(false); setReason(''); setBatches(previous => [result.batch, ...previous.filter(item => item.id !== result.batch.id)]);
      setMessage(`Batch ${result.batch.label} is ready with ${result.batch.quantity} cards. Opening the print dialog…`);
      // The batch exists from here on. A retry of this form would create a second one.
      try { await print(result.batch); }
      catch { if (live.current) setMessage(`Batch ${result.batch.label} was created, but its cards could not be opened for printing. Choose Print unsold cards next to it. Don’t create another batch.`); }
    } catch (error) {
      const rolledBack = error instanceof ApiError && (error.status === 400 || (error.status === 409 && rejected.includes(error.code)));
      if (rolledBack) { finishMutation(owner, operation); if (live.current) setPending(false); }
      if (live.current) setMessage(rolledBack ? `${messageFor(error)} No cards were created.` : messageFor(error, 'The batch could not be confirmed. Retry the saved request: it will print the same batch, never a second one.'));
    } finally { if (live.current) setBusy(false); }
  }

  async function reprint(batch: CardBatch) {
    if (busy) return; setBusy(true); setMessage('');
    try { await verify(); await print(batch); }
    catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }

  async function cancelUnsold(event: React.FormEvent, batch: CardBatch) {
    event.preventDefault(); if (busy) return;
    if (voidReason.trim().length < 10) { setMessage('Give a reason of at least 10 characters.'); return; }
    setBusy(true); setMessage('');
    try {
      await verify();
      const result = await api<{ voided: number; batch: CardBatch }>(`/api/admin/voucher-cards/batches/${batch.id}/void`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: voidReason.trim() }) });
      if (!live.current) return;
      setBatches(previous => previous.map(item => item.id === batch.id ? result.batch : item)); setVoidingId(''); setVoidReason('');
      setMessage(result.voided ? `Cancelled ${result.voided} unsold card${result.voided === 1 ? '' : 's'} in batch ${batch.label}. Sold cards are unaffected; refunds go through Cash and refunds.` : `Batch ${batch.label} had no unsold cards to cancel.`);
    } catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }

  const selected = published.find(product => product.id === bundleId);
  return <div className="workspace-columns voucher-cards-admin">
    <section className="workspace-card">
      <h3>Print voucher cards</h3>
      <p>Print A4 sheets of ten cards for one bundle. A card is worth nothing until an agent scans it and records the customer’s cash. The sale then takes one unit of that agent’s stock, so allocate stock as usual.</p>
      {message && <p className="feedback" role="status">{message}</p>}
      <form className="form-grid" onSubmit={create}>
        <fieldset disabled={busy || pending}>
          <label>Bundle<select required value={bundleId} onChange={event => setBundleId(event.target.value)}>
            <option value="">Choose a bundle</option>
            {published.map(product => <option key={product.id} value={product.id}>{planName(product.id)} · {money(product.price_minor, product.currency)} · {allowanceDataLabel(product)}</option>)}
          </select></label>
          <label>Agent<select value={agentId} onChange={event => setAgentId(event.target.value)}>
            <option value="">Any approved agent</option>
            {agents.map(agent => <option key={agent.staffId} value={agent.staffId}>{agent.displayName}</option>)}
          </select><small>Cards printed for one agent can only be activated by that agent.</small></label>
          <label>Number of cards<input required type="number" min={1} max={500} step={1} value={quantity} onChange={event => setQuantity(event.target.value)} />
            <small>{Number(quantity) > 0 ? `${Math.ceil(Number(quantity) / CARDS_PER_SHEET)} A4 sheet${Number(quantity) > CARDS_PER_SHEET ? 's' : ''}` : 'Ten cards per sheet'}{selected ? ` · face value ${money(selected.price_minor * (Number(quantity) || 0), selected.currency)}` : ''}</small></label>
          <label>Reason<textarea required minLength={10} maxLength={500} rows={2} value={reason} onChange={event => setReason(event.target.value)} placeholder="Cards for Kuwadzana weekend sales" /></label>
        </fieldset>
        <button className="primary" disabled={busy}>{pending ? 'Retry saved batch safely' : 'Create and print cards'}</button>
      </form>
    </section>
    <section className="workspace-card">
      <div className="workspace-section-head"><h3>Card batches</h3><button className="secondary" disabled={busy} onClick={() => void load()}>Refresh</button></div>
      {!loaded ? <p role="status">Loading card batches…</p> : batches.length === 0 ? <p>No cards printed yet.</p> : <div className="table-scroll"><table className="stack-table">
        <thead><tr><th>Batch</th><th>Bundle</th><th>Cards</th><th>Actions</th></tr></thead>
        <tbody>{batches.map(batch => <tr key={batch.id}>
          <td data-label="Batch"><strong>{batch.label}</strong><small>{localDate(batch.createdAt)}</small><small>{agentName(batch.agentId)}</small></td>
          <td data-label="Bundle">{planName(batch.bundleId)}<small>{money(batch.priceMinor, batch.currency)}{batch.published ? '' : ' · no longer on sale'}</small></td>
          <td data-label="Cards">{batch.counts.printed} unsold<small>{batch.counts.sold} sold · {batch.counts.void} cancelled</small></td>
          <td data-label="Actions">
            <button className="secondary" disabled={busy || batch.counts.printed === 0} onClick={() => void reprint(batch)}>Print unsold cards</button>
            <button className="secondary" disabled={busy || batch.counts.printed === 0} aria-expanded={voidingId === batch.id} onClick={() => { setVoidingId(voidingId === batch.id ? '' : batch.id); setVoidReason(''); }}>Cancel unsold cards</button>
            {voidingId === batch.id && <form className="form-grid" onSubmit={event => void cancelUnsold(event, batch)}>
              <label>Reason<textarea required minLength={10} maxLength={500} rows={2} value={voidReason} onChange={event => setVoidReason(event.target.value)} placeholder="Sheet lost at the site" /></label>
              <button className="primary" disabled={busy}>Cancel {batch.counts.printed} unsold card{batch.counts.printed === 1 ? '' : 's'}</button>
            </form>}
          </td>
        </tr>)}</tbody>
      </table></div>}
    </section>
  </div>;
}
