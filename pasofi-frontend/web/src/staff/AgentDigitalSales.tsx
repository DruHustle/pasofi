import { validCamelAllowanceTerms, type CamelAllowanceTerms } from '../business';
import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { api, ApiError } from '../api';
import { type Capabilities, type Product, type Site, type Staff, bundleTerms, finishMutation, messageFor, money, mutationIntent, staffDate } from '../business';
import { lastSellingSite, pausedSales, pausedSiteId, sellingSiteId } from './selling-site';
import { type PhoneTerms, termsWithPhones } from './phones';
import { verifyStaff } from './staff-session';

type Stock = { bundleId: string; quantity: number };
type Quote = { bundleId: string; siteId: string; siteName: string; priceMinor: number; currency: string; validitySeconds: number } & PhoneTerms & CamelAllowanceTerms;
type Checkout = {
  id: string; orderId: string | null; quote: Quote; createdAt: string; expiresAt: string; paidAt: string | null;
  simulation: boolean; stockState: 'none' | 'reserved' | 'consumed' | 'released';
  status: 'unclaimed' | 'awaiting_payment' | 'payment_pending' | 'paid' | 'cancelled' | 'expired' | 'reversed' | 'review';
  commission: { basisPoints: number; amountMinor: number; currency: string; state: 'unearned' | 'earned' | 'reversed' | 'review' };
};
type Handoff = { code: string; url: string };
type LinkResponse = { checkout: Checkout; handoff?: Handoff | null; replayed?: boolean };
type Draft = { siteId: string; bundleId: string };
type DigitalCapabilities = Capabilities & { agentDigitalSales?: boolean; agentCheckoutRecovery?: boolean };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const statusLabels: Record<Checkout['status'], string> = {
  unclaimed: 'Waiting for customer', awaiting_payment: 'Customer checkout opened', payment_pending: 'Payment awaiting confirmation',
  paid: 'Payment verified', cancelled: 'Payment cancelled', expired: 'Unused link expired', reversed: 'Payment reversed', review: 'Needs review',
};
const commissionLabels: Record<Checkout['commission']['state'], string> = {
  unearned: 'Awaiting payment', earned: 'Earned', reversed: 'Reversed', review: 'Under review',
};
function checked(value: Checkout): Checkout {
  const q = value?.quote, c = value?.commission;
  if (!value || !uuid.test(value.id) || !q || !uuid.test(q.siteId) || !/^[a-z][a-z0-9-]{0,39}$/.test(q.bundleId)
    || typeof q.siteName !== 'string' || !Number.isSafeInteger(q.priceMinor) || q.priceMinor < 1 || !/^[A-Z]{3}$/.test(q.currency)
    || !validCamelAllowanceTerms(q) || !Number.isSafeInteger(q.validitySeconds) || q.validitySeconds < 1
    || !Number.isFinite(Date.parse(value.createdAt)) || !Number.isFinite(Date.parse(value.expiresAt))
    || !Object.prototype.hasOwnProperty.call(statusLabels, value.status) || !['none', 'reserved', 'consumed', 'released'].includes(value.stockState)
    || typeof value.simulation !== 'boolean' || !c || !Object.prototype.hasOwnProperty.call(commissionLabels, c.state)
    || !Number.isSafeInteger(c.amountMinor) || c.amountMinor < 0 || c.amountMinor > q.priceMinor || c.currency !== q.currency) throw Error('invalid_agent_checkout');
  return value;
}
function checkedHandoff(value: Handoff | null | undefined, checkout: Checkout): Handoff | null {
  // The service says whether a link is still open; this phone's clock may be wrong.
  if (!value || checkout.status !== 'unclaimed') return null;
  const url = new URL(value.url);
  const knownOrigin = ['https://pasofi.mobile.onesa.eu', 'https://hotspot.pasofi.mobile.onesa.eu'].includes(url.origin);
  const localDemo = checkout.simulation && url.origin === location.origin && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!/^[A-Za-z0-9_-]{43}$/.test(value.code) || (!knownOrigin && !localDemo) || url.username || url.password || url.pathname !== '/' || url.search
    || url.hash !== '#checkout?agentCheckout=' + checkout.id + '.' + value.code) throw Error('invalid_agent_checkout_link');
  return value;
}

/** From the service's own two times, so a wrong clock on this phone changes nothing. */
const linkMinutes = (checkout: Checkout) => Math.max(1, Math.round((Date.parse(checkout.expiresAt) - Date.parse(checkout.createdAt)) / 60_000));
// The service answers these before a link exists, so the saved request can be let go.
const refusedLink: Record<string, string> = {
  method_not_qualified: 'This bundle can’t be paid by card here. Sell it for cash or choose another one.',
  out_of_stock: 'You have none of this bundle left. Choose another one or ask an administrator for stock.',
  site_or_bundle_unavailable: 'This bundle is not on sale at this site right now. Choose another one.',
  agent_checkout_unavailable: 'Payment links are paused right now. Sell for cash instead.',
  time_only_unavailable: 'Unlimited bundles are not on sale right now. Choose another one.',
  time_only_site_unavailable: 'Unlimited bundles are not on sale at this site. Choose another one.',
};

export default function AgentDigitalSales({ staff, capabilities, sites, products, stock, onInventoryChanged, refreshVersion = 0, showing, selectedSiteId, openShiftSites, onSite }: {
  staff: Staff; capabilities: DigitalCapabilities | null; sites: Site[]; products: (Product & PhoneTerms)[]; stock: Stock[]; onInventoryChanged: () => void; refreshVersion?: number;
  /** False while another section is showing; its payment is then not checked in the background. */
  showing: boolean; selectedSiteId: string; openShiftSites: string[]; onSite: (siteId: string) => void;
}) {
  const supported = capabilities?.agentCheckoutRecovery === true || capabilities?.agentDigitalSales === true;
  const selling = capabilities?.agentDigitalSales === true;
  const owner = 'staff:' + staff.staffId, boundary = owner + ':' + staff.version;
  const [bundleId, setBundleId] = useState(products.length === 1 ? products[0].id : '');
  const [rows, setRows] = useState<Checkout[]>([]), [nextOffset, setNextOffset] = useState<number | null>(null);
  const [current, setCurrent] = useState<Checkout | null>(null), [handoff, setHandoff] = useState<Handoff | null>(null);
  const [readState, setReadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [busy, setBusy] = useState(false), [pending, setPending] = useState(false), [message, setMessage] = useState('');
  const mounted = useRef(false), ownerRef = useRef(boundary), selected = useRef<string | null>(null), savedDraft = useRef<Draft | null>(null);
  const historyRevision = useRef(0), requestActive = useRef(false), queued = useRef<string | null>(null), currentRef = useRef<Checkout | null>(null);
  ownerRef.current = boundary; currentRef.current = current;
  // The link this tab is showing to a customer comes back after a reload; older ones wait in the list.
  const shownKey = 'pasofi.agent-link:' + staff.staffId;
  function rememberShown(id: string | null) { try { if (id) sessionStorage.setItem(shownKey, id); else sessionStorage.removeItem(shownKey); } catch { /* It is still in the list. */ } }
  const active = (expected: string) => mounted.current && ownerRef.current === expected;
  const whereabouts = [sites, selectedSiteId, undefined, openShiftSites, lastSellingSite(staff.staffId)] as const;
  const siteId = pending && savedDraft.current ? savedDraft.current.siteId : sellingSiteId(...whereabouts), pausedSite = pending || !selling ? '' : pausedSiteId(...whereabouts);
  // Card payments start at one dollar; a cheaper bundle would only be refused.
  const cashOnly = (item: Product) => capabilities?.paymentMode === 'production' && item.currency === 'USD' && item.price_minor < 100;
  const product = products.find(item => item.id === bundleId);
  // Whether just made or opened from the list, the customer's QR code comes into view.
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { if (current) panel.current?.scrollIntoView({ block: 'center' }); }, [current?.id]);
  const available = stock.find(item => item.bundleId === bundleId)?.quantity ?? 0;
  function clearPrivateView(error: unknown, expected: string) {
    if (!active(expected)) return;
    if (error instanceof ApiError && [401, 403].includes(error.status)) { selected.current = null; setCurrent(null); setHandoff(null); setRows([]); }
  }
  const verify = () => verifyStaff(staff);
  function accept(result: LinkResponse, expected: string) {
    const checkout = checked(result.checkout), link = checkedHandoff(result.handoff, checkout);
    if (!active(expected) || selected.current !== checkout.id) return;
    const previous = currentRef.current;
    setCurrent(checkout); setHandoff(link); currentRef.current = checkout;
    setRows(old => [checkout, ...old.filter(item => item.id !== checkout.id)]);
    if (previous?.id === checkout.id && previous.stockState !== checkout.stockState) onInventoryChanged();
  }
  // A failed check is reported until one succeeds.
  const failedCheck = useRef('');
  async function inspect(id: string, quiet = false) {
    if (requestActive.current) {
      // A tap during a background check must not be lost.
      if (!quiet) { queued.current = id; setBusy(true); setMessage(''); }
      return;
    }
    const expected = boundary; requestActive.current = true;
    if (!quiet) { setBusy(true); setMessage(''); }
    try {
      await verify();
      if (!active(expected)) return;
      const result = await api<LinkResponse>('/api/staff/agent-checkouts/' + id);
      if (result.checkout.id !== id) throw Error('invalid_agent_checkout');
      accept(result, expected);
      if (active(expected) && failedCheck.current) { const old = failedCheck.current; failedCheck.current = ''; setMessage(shown => shown === old ? '' : shown); }
    } catch (error) {
      clearPrivateView(error, expected);
      if (active(expected) && !quiet) { failedCheck.current = messageFor(error, 'This payment status could not be checked. Do not collect a second payment.'); setMessage(failedCheck.current); }
    } finally {
      requestActive.current = false;
      const next = queued.current; queued.current = null;
      if (active(expected) && next && selected.current === next) void inspect(next);
      else if (active(expected) && (!quiet || next)) setBusy(false);
    }
  }
  async function load(offset = 0) {
    const expected = boundary, revision = ++historyRevision.current; setBusy(true); setMessage(''); setReadState('loading');
    try {
      await verify();
      if (!active(expected) || revision !== historyRevision.current) return;
      const result = await api<{ checkouts: Checkout[]; hasMore: boolean; nextOffset: number | null }>('/api/staff/agent-checkouts' + (offset ? '?offset=' + offset : ''));
      const checkouts = result.checkouts.map(checked);
      if (!active(expected) || revision !== historyRevision.current) return;
      setRows(old => offset ? [...new Map([...old, ...checkouts].map(item => [item.id, item])).values()] : checkouts);
      setNextOffset(result.hasMore ? result.nextOffset : null); setReadState('ready');
      let shown: string | null = null; try { shown = sessionStorage.getItem(shownKey); } catch { /* It is still in the list. */ }
      const reopened = !selected.current && !savedDraft.current && checkouts.find(item => item.id === shown);
      if (reopened) { selected.current = reopened.id; setCurrent(reopened); void inspect(reopened.id, true); }
    } catch (error) { clearPrivateView(error, expected); if (active(expected) && revision === historyRevision.current) { setReadState('failed'); setMessage(messageFor(error)); } }
    finally { if (active(expected) && revision === historyRevision.current) setBusy(false); }
  }
  useEffect(() => {
    mounted.current = true; selected.current = null; savedDraft.current = null; queued.current = null; setCurrent(null); setHandoff(null); setRows([]); setPending(false);
    if (supported) {
      try {
        const raw = sessionStorage.getItem('pamofi.operation:' + owner + ':agent-checkout');
        if (raw) {
          const draft = JSON.parse(JSON.parse(raw).payload) as Draft;
          if (!uuid.test(draft.siteId) || !/^[a-z][a-z0-9-]{0,39}$/.test(draft.bundleId)) throw Error('invalid_saved_link');
          savedDraft.current = draft; setBundleId(draft.bundleId); setPending(true);
        }
      } catch { setMessage('The saved link request could not be read. Start another link to choose its details again.'); }
      void load();
    }
    return () => { mounted.current = false; ++historyRevision.current; };
  }, [boundary, supported]);
  // The page's own Refresh, beside its title, reloads this list too. A link being made is left to finish.
  useEffect(() => { if (refreshVersion && supported && !busy) void load(); }, [refreshVersion]);
  useEffect(() => {
    if (!showing || !current || !['unclaimed', 'awaiting_payment', 'payment_pending'].includes(current.status)) return;
    const id = current.id;
    const timer = setInterval(() => { if (document.visibilityState === 'visible' && !busy && selected.current === id) void inspect(id, true); }, 5000);
    return () => clearInterval(timer);
  }, [current?.id, current?.status, busy, boundary, showing]);
  async function create(event: React.FormEvent) {
    event.preventDefault(); if (busy || (!pending && (!selling || !product || cashOnly(product) || available < 1 || !siteId))) return;
    const expected = boundary; setBusy(true); setMessage('');
    try {
      await verify();
      if (!active(expected)) return;
      const payload = pending && savedDraft.current ? savedDraft.current : { siteId, bundleId };
      const key = mutationIntent(owner, 'agent-checkout', payload); savedDraft.current = payload; setPending(true);
      const result = await api<LinkResponse>('/api/staff/agent-checkouts', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(payload) });
      checked(result.checkout);
      if (result.checkout.quote.siteId !== payload.siteId || result.checkout.quote.bundleId !== payload.bundleId) throw Error('agent_checkout_terms_mismatch');
      const link = checkedHandoff(result.handoff, result.checkout);
      if (result.checkout.status === 'unclaimed' && !link) throw Error('missing_agent_checkout_link');
      if (!active(expected)) return;
      finishMutation(owner, 'agent-checkout'); savedDraft.current = null; setPending(false); selected.current = result.checkout.id; rememberShown(result.checkout.id);
      accept(result, expected);
      setMessage(link ? (result.replayed ? 'The original payment link was recovered. No extra sale was created.' : 'Payment link ready. Ask the customer to open it on their own device.') : 'The original sale was recovered. Check its payment status below.');
    } catch (error) {
      clearPrivateView(error, expected);
      const refused = error instanceof ApiError && error.status === 409 ? refusedLink[error.code] : undefined;
      if (refused) finishMutation(owner, 'agent-checkout');
      if (!active(expected)) return;
      if (refused) { savedDraft.current = null; setPending(false); }
      setMessage(refused ?? messageFor(error, savedDraft.current ? 'No answer yet. Try again to get the same link.' : 'Not sent. No link was created. Check your connection and try again.'));
    }
    finally { if (active(expected)) setBusy(false); }
  }
  function startAnother() {
    if (busy) return;
    // Creating a link neither reserves stock nor starts a payment. An unknown
    // creation can safely be left unshared while the agent prepares a new link.
    finishMutation(owner, 'agent-checkout'); savedDraft.current = null; setPending(false); selected.current = null; rememberShown(null);
    setCurrent(null); setHandoff(null); setMessage(''); setBundleId(products.length === 1 ? products[0].id : '');
  }
  async function copy() {
    if (!handoff) return;
    const expected = boundary;
    try { await navigator.clipboard.writeText(handoff.url); if (active(expected)) setMessage('Payment link copied. Share it with this customer.'); }
    catch { if (active(expected)) setMessage('Copy is unavailable. Select the payment link to copy it manually.'); }
  }
  if (!supported) return null;
  return <section className="workspace-card agent-digital-sales" aria-label="Payment links" aria-busy={busy}>
    <p>The customer pays by card, Apple Pay or Google Pay on their own phone.</p>
    {!selling && <p className="notice">New card and wallet sales are paused. You can still check existing payments.</p>}
    {message && !!current && <p className="feedback" role="status">{message}</p>}
    {!current && <form className="form-grid" onSubmit={create} aria-label="Create customer payment link">
      <fieldset disabled={busy || pending || !selling}>
        <label>Selling at<select required value={siteId} onChange={event => onSite(event.target.value)}><option value="">Choose where you are</option>{pending && siteId && !sites.some(site => site.id === siteId) && <option value={siteId}>Site from saved request</option>}{sites.map(site => <option key={site.id} value={site.id} disabled={site.enabled === false}>{site.name}</option>)}</select></label>
        {pausedSite && <p className="notice">{pausedSales(sites, pausedSite)}</p>}
        <label>Bundle<select required value={bundleId} onChange={event => setBundleId(event.target.value)}><option value="">Choose a bundle</option>{products.map(item => <option key={item.id} value={item.id} disabled={cashOnly(item)}>{termsWithPhones(item, item.validity_seconds)} · {money(item.price_minor, item.currency)}{cashOnly(item) ? ' · cash only' : ''}</option>)}</select></label>
        {product && <div className="summary-tile"><small>The customer pays</small><strong>{money(product.price_minor, product.currency)}</strong><span>{termsWithPhones(product, product.validity_seconds)} · {available} in stock</span></div>}
      </fieldset>
      {pending && <p className="notice">One link is not confirmed yet. Trying again gives you the same link.</p>}
      {message && <p className="feedback" role="status">{message}</p>}
      <button className="primary" disabled={busy || (!pending && (!selling || !product || cashOnly(product) || !siteId || available < 1))}>{pending ? 'Try again' : 'Create payment link'}</button>
      {pending && <button type="button" className="secondary" disabled={busy} onClick={startAnother}>New payment link</button>}
      <small>These sales do not add cash to your shift.</small>
    </form>}
    {current && <><div ref={panel} className="summary-tile" aria-label="Selected card or wallet sale">
      <small>{termsWithPhones(current.quote, current.quote.validitySeconds)} · {current.quote.siteName}</small><strong>{money(current.quote.priceMinor, current.quote.currency)}</strong>
      <span role="status">{statusLabels[current.status]}</span>{current.simulation && <p className="notice">Test payment · no real money is collected.</p>}
      {handoff && <><div className="agent-checkout-qr"><QRCodeSVG value={handoff.url} size={180} title="Customer payment link" /></div><label>Customer payment link<input readOnly value={handoff.url} autoComplete="off" onFocus={event => event.target.select()} /></label><button type="button" className="secondary" onClick={copy}>Copy payment link</button><small>The customer opens it on their own phone. It works for {linkMinutes(current)} minutes after it was made.</small></>}
      {current.stockState === 'reserved' && <p>One bundle is held while this payment is checked. Ask the customer to resume their saved checkout instead of paying again.</p>}
      {current.status === 'paid' && <p>The customer’s bundle and receipt are available in their own account.</p>}
      <span>Commission: {money(current.commission.amountMinor, current.commission.currency)} · {commissionLabels[current.commission.state]}</span>
      <button type="button" className="secondary" disabled={busy} onClick={() => void inspect(current.id)}>Check this payment</button>
    </div><button type="button" className="primary" disabled={busy} onClick={startAnother}>New payment link</button></>}
    <h4>Recent card and wallet sales</h4>{rows.length === 0 ? <p>{readState === 'loading' ? 'Loading card and wallet sales…' : readState === 'failed' ? 'Card and wallet sales could not be loaded. Choose Refresh to try again.' : 'No card or wallet sales recorded yet.'}</p> : <div className="table-scroll"><table className="stack-table"><thead><tr><th>Bundle</th><th>Site</th><th>Amount</th><th>Status</th><th>Commission</th><th>Details</th></tr></thead><tbody>{rows.map(item => <tr key={item.id}><td data-label="Bundle">{bundleTerms(item.quote, item.quote.validitySeconds)}<small>{staffDate(item.createdAt)}{item.simulation ? ' · Test' : ''}</small></td><td data-label="Site">{item.quote.siteName}</td><td data-label="Amount">{money(item.quote.priceMinor, item.quote.currency)}</td><td data-label="Status">{statusLabels[item.status]}</td><td data-label="Commission">{money(item.commission.amountMinor, item.commission.currency)}<small>{commissionLabels[item.commission.state]}</small></td><td data-label="Details"><button className="secondary" disabled={busy} onClick={() => { selected.current = item.id; rememberShown(item.id); if (item.id === current?.id) panel.current?.scrollIntoView({ block: 'center' }); else setHandoff(null); setCurrent(item); void inspect(item.id); }}>View payment details</button></td></tr>)}</tbody></table></div>}
    {nextOffset !== null && <button className="secondary" disabled={busy} onClick={() => void load(nextOffset)}>Load more card and wallet sales</button>}
  </section>;
}
