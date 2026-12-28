import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { type Capabilities, type Product, type Staff, finishMutation, isSavedMutation, keepMutation, messageFor, money, mutationIntent } from '../business';
import { bundleLabel, pricedBundle } from './labels';
import { isFirstTry, signInCheckMessage, stoppedBySignInCheck, useReturnedForm } from './staff-session';
import './stock-form.css';

// Stock is one pool per agent: an agent sells it at whichever site they work.
export type Stock = { agentId: string; bundleId: string; quantity: number };
type Item = { bundleId: string; quantity: number };
// A request saved by the single form names its bundle directly. It is repeated exactly as it was sent.
type Body = { agentId: string; items: Item[]; reason: string } | { agentId: string; bundleId: string; quantity: number; reason: string };
type Request = { taking: boolean; body: Body };
/** A request without an answer, with the key it was first sent under. */
type Pending = Request & { key: string };
type Entry = { quantities: Record<string, string>; reason: string };
type Form = { taking: boolean; agentId: string; give: Entry; take: Entry };
const emptyForm: Form = { taking: false, agentId: '', give: { quantities: {}, reason: '' }, take: { quantities: {}, reason: '' } };
const mostStock = 100_000, mostBundles = 50;
const operation = (taking: boolean) => taking ? 'stock-return' : 'allocation';
// The server answers these after its replay check and a rollback, so no stock moved.
const refused = ['allocation_agent_not_eligible', 'site_or_bundle_unavailable', 'time_only_unavailable', 'insufficient_stock'];

/** Whether a stock request of this staff member still has no answer. */
export const stockRequestWaits = (owner: string) => !isFirstTry(owner, operation(false)) || !isFirstTry(owner, operation(true));
function savedRequest(owner: string): Pending | null {
  for (const taking of [false, true]) {
    const saved = sessionStorage.getItem(`pamofi.operation:${owner}:${operation(taking)}`);
    if (saved) try { const { key, payload } = JSON.parse(saved) as { key: string; payload: string }; return { taking, key, body: JSON.parse(payload) as Body }; } catch { finishMutation(owner, operation(taking)); }
  }
  return null;
}
const itemsOf = (body: Body): Item[] => 'items' in body ? body.items : [{ bundleId: body.bundleId, quantity: body.quantity }];
const formOf = ({ taking, body }: Request): Form => ({ ...emptyForm, taking, agentId: body.agentId,
  [taking ? 'take' : 'give']: { reason: body.reason, quantities: Object.fromEntries(itemsOf(body).map(item => [item.bundleId, String(item.quantity)])) } });
const inWords = (parts: string[]) => parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? '';

/** Gives an agent stock of several bundles at once, or takes it back. Stays mounted, so a page change keeps what was typed. */
export default function StockForm({ staff, active, users, products, stock, capabilities, busy, answer, moreAgents, verify, say, onBusy, onStock }: {
  staff: Staff; active: boolean; users: Staff[]; products: (Product & { published: boolean })[]; stock: Stock[]; capabilities: Capabilities; busy: boolean;
  /** The answer to the last request, which the workspace clears with its other answers. */
  answer: ReactNode; moreAgents: (() => void) | null;
  verify: () => Promise<void>; say: (text: string) => void; onBusy: (busy: boolean) => void; onStock: (stock: Stock[]) => void;
}) {
  const owner = `staff:${staff.staffId}`, live = useRef(false);
  const returned: Partial<Form> | null = useReturnedForm(staff.staffId, (): Form => form, 'stock');
  const [pending, setPending] = useState<Pending | null>(() => savedRequest(owner));
  const [form, setForm] = useState<Form>(() => pending ? formOf(pending) : { ...emptyForm, ...returned });
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // Opening another page clears the answers. One that arrived meanwhile is shown when this page opens again.
  const shown = useRef(active), unseen = useRef(''); shown.current = active;
  useEffect(() => { if (active && unseen.current) { say(unseen.current); unseen.current = ''; } }, [active]);
  function tell(text: string) { if (!shown.current) unseen.current = text; say(text); }

  const { taking } = form, entry = taking ? form.take : form.give, canSend = taking || (capabilities.inventoryAllocation ?? capabilities.staffSales);
  const setEntry = (change: Partial<Entry>, side: 'give' | 'take' = taking ? 'take' : 'give') => setForm(current => ({ ...current, [side]: { ...current[side], ...change } }));
  const has = (agentId: string, bundleId: string, list = stock) => list.find(item => item.agentId === agentId && item.bundleId === bundleId)?.quantity ?? 0;
  const sells = (user?: Staff) => user?.status === 'approved' && user.role === 'agent';
  const person = (id: string) => users.find(user => user.staffId === id);
  const agentName = (id: string) => person(id)?.displayName || person(id)?.email || (moreAgents ? 'Agent not loaded yet' : 'Agent no longer listed');
  const byName = (one: string, other: string) => agentName(one).localeCompare(agentName(other));
  const holders = [...new Set(stock.filter(item => item.quantity > 0).map(item => item.agentId))];
  // Stock can also be taken back from someone who no longer sells.
  const choices = !taking ? users.filter(sells).map(user => user.staffId)
    : [...users.filter(user => user.staffId === form.agentId || holders.includes(user.staffId)).map(user => user.staffId), ...(moreAgents ? [] : holders.filter(id => !person(id)))];
  choices.sort(byName);
  const agentId = choices.includes(form.agentId) ? form.agentId : '';
  function choiceLabel(id: string) {
    const user = person(id); if (!user) return agentName(id);
    return `${user.displayName && user.displayName !== user.email ? `${user.displayName} · ${user.email}` : user.email}${sells(user) ? '' : ' · no longer an agent'}`;
  }
  const typed = (bundleId: string) => (entry.quantities[bundleId] ?? '').trim();
  // A bundle that was sold out meanwhile stays in the list while it still has a number.
  const rows = !agentId ? [] : [...new Set([...products.map(product => product.id), ...stock.map(item => item.bundleId)])]
    .filter(id => taking ? has(agentId, id) > 0 || !!typed(id) : products.some(product => product.id === id && product.published));
  const isNumber = (text: string) => /^\d{1,6}$/.test(text) && Number(text) <= mostStock;
  const wrong = (bundleId: string) => !!typed(bundleId) && (!isNumber(typed(bundleId)) || (taking && Number(typed(bundleId)) > has(agentId, bundleId)));
  /** Two versions with the same data and time are told apart by their price. */
  const named = (items: Item[]) => (bundleId: string) => items.some(item => item.bundleId !== bundleId && bundleLabel(products, item.bundleId) === bundleLabel(products, bundleId)) ? pricedBundle(products, bundleId) : bundleLabel(products, bundleId);

  function choose(change: Partial<Form>) { say(''); setForm(current => ({ ...current, ...change })); }
  /** The request as typed, or what is missing. */
  function typedRequest(): Request | string {
    const filled = rows.filter(id => typed(id)), items = filled.filter(id => Number(typed(id)) !== 0).map(id => ({ bundleId: id, quantity: Number(typed(id)) })), name = named(items);
    const notNumber = filled.find(id => !isNumber(typed(id))); if (notNumber) return `Enter a whole number for ${bundleLabel(products, notNumber)}, at most ${mostStock.toLocaleString()}.`;
    if (!items.length) return 'Enter a number for at least one bundle.';
    if (items.length > mostBundles) return `Choose at most ${mostBundles} bundles at a time.`;
    const tooMany = taking ? items.filter(item => item.quantity > has(agentId, item.bundleId)) : [];
    if (tooMany.length) return `${agentName(agentId)} has only ${inWords(tooMany.map(item => `${has(agentId, item.bundleId)} of ${name(item.bundleId)}`))}.`;
    if (entry.reason.trim().length < 10) return 'Enter a reason of at least 10 characters.';
    return { taking, body: { agentId, items, reason: entry.reason.trim() } };
  }
  async function readStock() { const { inventory } = await api<{ inventory: Stock[] }>('/api/staff/inventory'); if (live.current) onStock(inventory); return inventory; }
  async function send(event: FormEvent) {
    event.preventDefault(); if (busy || (!pending && !canSend)) return;
    const request = pending ?? typedRequest();
    if (typeof request === 'string') { say(request); return; }
    const { body } = request, items = itemsOf(body), agent = agentName(body.agentId), name = named(items), nothing = request.taking ? 'Nothing was taken back.' : 'No stock was given.';
    onBusy(true); say('');
    let firstTry = false, sent = false, key = '';
    // A late answer from an earlier copy of this page must not clear a newer request.
    const finish = () => { if (isSavedMutation(owner, operation(request.taking), key)) finishMutation(owner, operation(request.taking)); };
    try {
      await verify(); firstTry = !pending && isFirstTry(owner, operation(request.taking));
      // An unanswered request keeps its own key, also when an earlier copy of this page has just finished it.
      if (pending) keepMutation(owner, operation(pending.taking), pending.key, body);
      key = mutationIntent(owner, operation(request.taking), body); sent = true;
      await api(`/api/admin/inventory/${request.taking ? 'returns' : 'allocations'}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) });
      finish();
      if (!live.current) return;
      // The same stock is often given to several agents, so the agent and the reason stay.
      setPending(savedRequest(owner)); setEntry({ quantities: {} }, request.taking ? 'take' : 'give');
      const moved = `${request.taking ? 'Taken back from' : 'Given to'} ${agent}: ${inWords(items.map(item => `${item.quantity} of ${name(item.bundleId)}`))}.`;
      try {
        const inventory = await readStock(); if (!live.current) return;
        const totals = items.map(item => `${has(body.agentId, item.bundleId, inventory)} of ${name(item.bundleId)} (${item.quantity} ${request.taking ? 'taken back' : 'added'})`);
        const known = request.taking || items.every(item => inventory.some(row => row.agentId === body.agentId && row.bundleId === item.bundleId));
        tell(!known ? moved : totals.length > 1 ? `${agent} now has:\n${totals.join('\n')}` : `${agent} now has ${totals[0]}.`);
      } catch { if (live.current) tell(`${moved} The new total could not be loaded. Choose Refresh to see it.`); }
    } catch (error) {
      // Nothing incomplete is ever stored, so a first try answered with 400 moved no stock either. An older service answers 404 to a take-back.
      const rejected = error instanceof ApiError && ((error.status === 409 && refused.includes(error.code)) || ([400, 404].includes(error.status) && firstTry)), stopped = stoppedBySignInCheck(error, firstTry);
      if (rejected || stopped) finish();
      if (!live.current) return;
      if (!rejected) {
        // From here on only the same request may be sent again.
        if (sent && !stopped) setPending({ ...request, key });
        say(stopped ? signInCheckMessage : !sent && !pending && !(error instanceof ApiError) ? 'Nothing was sent. Check your connection, then try again.' : messageFor(error, 'No answer yet. Send it again to see the result. It is counted once.'));
        return;
      }
      setPending(null);
      const bundle = error.bundleId ? name(error.bundleId) : 'One of these bundles';
      if (error.code === 'insufficient_stock') {
        const left = await readStock().catch(() => null); if (!live.current) return;
        const short = left ? items.filter(item => item.quantity > has(body.agentId, item.bundleId, left)) : [];
        tell(short.length ? `${agent} now has only ${inWords(short.map(item => `${has(body.agentId, item.bundleId, left!)} of ${name(item.bundleId)}`))}. ${nothing} Change the number, then try again.`
          : `${agent} has less ${error.bundleId ? `of ${bundle}` : 'stock'} now. ${nothing} ${left ? 'Check the numbers' : 'Choose Refresh, check the numbers'}, then try again.`);
      } else tell(error.code === 'allocation_agent_not_eligible' ? `${agent} is no longer an approved agent. ${nothing} Choose Refresh, then check the details.`
        : error.status === 409 ? `${bundle} is no longer available. ${nothing} Choose Refresh, then check the list.` : error.status === 404 ? `${nothing} This isn’t available right now. Reload the page, then try again.` : `${nothing} Check the numbers and the reason, then try again.`);
    } finally { if (live.current) onBusy(false); }
  }

  if (!active) return null;
  const waiting = pending && itemsOf(pending.body), waitingName = waiting && named(waiting);
  const listed = [...new Set([...users.filter(sells).map(user => user.staffId), ...holders])].sort(byName);
  return <div className="workspace-columns"><section className="workspace-card stock-form" aria-label="Give stock or take it back">
    <div className="stock-choice" role="radiogroup" aria-label="What to do">{[false, true].map(value => <label key={String(value)} className={(pending ?? form).taking === value ? 'selected' : undefined}>
      <input type="radio" name="stock-choice" checked={(pending ?? form).taking === value} disabled={busy || !!pending} onChange={() => choose({ taking: value })} />{value ? 'Take back' : 'Give stock'}</label>)}</div>
    {!pending && <p>{taking ? 'The agent can no longer sell what you take back. This records no payment.' : capabilities.demo ? 'Demo stock is for trying things out only.' : 'Stock is how many vouchers an agent may sell. Giving it records no payment.'}</p>}
    {!taking && !capabilities.staffSales && <p className="notice">Customer sales are paused. {canSend ? 'You can already give stock to approved agents.' : 'Stock can’t be given right now.'}</p>}
    <form className="form-grid" noValidate onSubmit={send}>
      {pending ? <div className="notice"><p><strong>No answer yet: {pending.taking && 'taking back '}{inWords(waiting!.map(item => `${item.quantity} of ${waitingName!(item.bundleId)}`))} {pending.taking ? 'from' : 'for'} {agentName(pending.body.agentId)}</strong></p><p>Send it again to see the result. It is counted once.</p></div>
        : taking && choices.length === 0 && holders.length === 0 ? <p>No agent has stock to take back.</p>
        : <fieldset disabled={busy || !canSend}>
          <label>Agent<select value={agentId} onChange={event => choose({ agentId: event.target.value, take: { ...form.take, quantities: {} } })}><option value="">{taking ? 'Choose an agent' : 'Choose an approved agent'}</option>{choices.map(id => <option key={id} value={id}>{choiceLabel(id)}</option>)}</select></label>
          {agentId && (rows.length === 0 ? <p>{taking ? `${agentName(agentId)} has no stock left.` : 'No bundle is on sale.'}</p> : <>
            <ul className="stock-rows" aria-label={taking ? 'Bundles to take back' : 'Bundles to give'}>{rows.map(id => { const product = products.find(item => item.id === id); return <li key={id}>
              <label><span><strong>{bundleLabel(products, id)}</strong><small>{product ? `${money(product.price_minor, product.currency)} · ` : ''}<b>Has {has(agentId, id)}</b>{product?.published === false ? ' · No longer on sale' : ''}</small></span>
                <input name={id} inputMode="numeric" autoComplete="off" maxLength={7} aria-invalid={wrong(id) || undefined} value={entry.quantities[id] ?? ''} onChange={event => setEntry({ quantities: { ...entry.quantities, [id]: event.target.value } })} /></label></li>; })}</ul>
            <label>Reason<textarea maxLength={500} rows={2} value={entry.reason} onChange={event => setEntry({ reason: event.target.value })} /></label></>)}
        </fieldset>}
      {(pending || rows.length > 0) && <button className="primary" disabled={busy || (!pending && !canSend)}>{pending ? 'Send it again' : taking ? 'Take back' : 'Give stock'}</button>}
      {answer}
    </form>
    {moreAgents && <button type="button" className="secondary" disabled={busy} onClick={moreAgents}>Load more agents</button>}
  </section>
  <section className="workspace-card" aria-labelledby="stock-by-agent"><h3 id="stock-by-agent">Stock by agent</h3>
    {listed.length === 0 ? <p>No approved agents yet.</p> : <ul className="stock-holders">{listed.map(id => { const items = stock.filter(item => item.agentId === id && item.quantity > 0), left = person(id) && !sells(person(id)) && <span className="status-pill">No longer an agent</span>; return <li key={id}>
      {items.length === 0 ? <p><strong>{agentName(id)}</strong><span>No stock</span></p>
        : <details><summary><strong>{agentName(id)}</strong>{left}<span>{items.reduce((sum, item) => sum + item.quantity, 0)}</span></summary>
          <ul>{items.map(item => <li key={item.bundleId}><span>{pricedBundle(products, item.bundleId)}</span><span>{item.quantity}</span></li>)}</ul></details>}</li>; })}</ul>}
  </section></div>;
}
