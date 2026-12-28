import { type ReactNode, useContext, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { type Staff, askAgainMessage, bundleTerms, localDate, messageFor, money, validCamelAllowanceTerms } from '../business';
import { InvoiceDownload } from '../InvoiceActions';
import { type Invoice, parseInvoicePage } from '../invoice-delivery';
import type { Sale } from './AgentWorkspace';
import ActionResult from './ActionResult';
import { sentBySms } from './labels';
import { useOpenedSale } from './OpenedSale';
import PurchaseField, { type SalesPage, checkNumber, searchRequest, searchSales } from './PurchaseField';
import { StaffCapabilities } from './staff-capabilities';
import { verifyStaff } from './staff-session';

/** A cash sale, an invoice, or a cash sale with its invoice. */
type Hit = { id: string; at: string; sale?: Sale; invoice?: Invoice };
type Found = { search: string; sales: Sale[]; invoices: Invoice[]; nextSales: number | null; nextInvoices: number | null; incomplete: boolean };
const nothing: Found = { search: '', sales: [], invoices: [], nextSales: null, nextInvoices: null, incomplete: false };
const noSales: SalesPage = { sales: [], hasMore: false, nextOffset: null };
// Each of these reads one invoice, and the service allows thirty in a minute.
const namedOnline = 10;

function hits({ sales, invoices }: Found): Hit[] {
  const list = new Map<string, Hit>(sales.map(sale => [sale.id, { id: sale.id, at: sale.soldAt, sale }]));
  for (const invoice of invoices) { const id = invoice.saleId ?? invoice.id; list.set(id, { id, at: invoice.paidAt, ...list.get(id), invoice }); }
  return [...list.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
function answer(found: Found) {
  const count = hits(found).length, more = found.nextSales !== null || found.nextInvoices !== null;
  if (count) return `${count}${more ? '+' : ''} ${count === 1 && !more ? 'purchase' : 'purchases'} found.${found.incomplete ? ' Older ones may be missing. Use a card or invoice number to find them.' : ''}`;
  if (found.incomplete) return 'Nothing found in the newest purchases. For an older one, use its card or invoice number.';
  return found.search.includes('@') ? 'Nothing found. An email address is only known when the invoice was sent to it. Try the card or invoice number.' : `Nothing found. ${checkNumber(found.search)}`;
}

/** An administrator's search over the agents' cash sales and the online payments together. Without it, or with an empty field, the usual lists are shown. */
export default function FindPurchase({ staff, users = [], children }: { staff: Staff; users?: Staff[]; children: ReactNode }) {
  const capabilities = useContext(StaffCapabilities), available = capabilities?.salesSearch === true && staff.role === 'admin', invoicesEnabled = capabilities?.invoices === true;
  const [found, setFound] = useState<Found | null>(null), [bundles, setBundles] = useState<Record<string, string>>({}), [busy, setBusy] = useState(false), [moreProblem, setMoreProblem] = useState(''), [team, setTeam] = useState<Staff[]>([]);
  const sale = useOpenedSale({ staff, verify, deliveryEnabled: capabilities?.deliverySms === true }), latest = useRef<() => boolean>(() => false), shown = useRef(found);
  shown.current = found;
  /** Before a receipt or an invoice of a result. Once the sign-in has ended, other people's purchases leave the screen. */
  async function verify() { try { await verifyStaff(staff); } catch (error) { if (error instanceof ApiError && error.status === 401) { sale.hide(); setFound(nothing); setMoreProblem(messageFor(error)); } throw error; } }
  const agentName = (id: string) => [...users, ...team].find(user => user.staffId === id)?.displayName;
  /** Reads the next page of each list that has one. */
  async function read(from: Found, first: boolean): Promise<Found> {
    await verifyStaff(staff);
    const [sales, invoices] = await Promise.all([
      first || from.nextSales !== null ? searchSales(from.search, from.nextSales ?? 0) : noSales,
      invoicesEnabled && (first || from.nextInvoices !== null) ? api<{ searchIncomplete?: boolean }>('/api/staff/invoices/search', searchRequest(from.search, from.nextInvoices ?? 0)).then(value => ({ ...parseInvoicePage(value), incomplete: value.searchIncomplete === true })) : { invoices: [], hasMore: false, nextOffset: null, incomplete: false },
    ]);
    return { search: from.search, sales: [...from.sales, ...sales.sales], invoices: [...from.invoices, ...invoices.invoices], nextSales: sales.hasMore ? sales.nextOffset : null, nextInvoices: invoices.hasMore ? invoices.nextOffset : null,
      incomplete: from.incomplete || sales.searchIncomplete === true || invoices.incomplete };
  }
  /** An online payment has no sale that names its bundle, so its invoice is asked. The list does not wait for it. */
  async function nameOnline(invoices: Invoice[], current: () => boolean) {
    for (const { id } of invoices.filter(invoice => !invoice.saleId && !bundles[invoice.id]).slice(0, namedOnline)) {
      try {
        const { invoice } = await api<{ invoice: { snapshot?: { line?: { validitySeconds?: unknown } } } }>(`/api/staff/invoices/${id}`), line = invoice.snapshot?.line;
        if (!current()) return;
        if (validCamelAllowanceTerms(line) && Number.isSafeInteger(line.validitySeconds) && Number(line.validitySeconds) > 0) setBundles(previous => ({ ...previous, [id]: bundleTerms(line, Number(line.validitySeconds)) }));
      } catch { return; /* The price, date and number are already there, and the PDF has the rest. */ }
    }
  }
  /** Who sold it. Not every page that shows this field knows the team. */
  async function nameAgents(sales: Sale[], current: () => boolean) {
    if (sales.every(item => agentName(item.agentId))) return;
    try { const result = await api<{ users: Staff[] }>('/api/staff/users'); if (current()) setTeam(result.users); } catch { /* The site and the receipt still name the sale. */ }
  }
  function show(result: Found, before: Found, current: () => boolean) {
    setFound(result); void nameAgents(result.sales, current); void nameOnline(result.invoices.slice(before.invoices.length), current);
  }
  async function find(search: string, current: () => boolean) {
    latest.current = current; sale.hide(); setMoreProblem('');
    try {
      const result = await read({ ...nothing, search }, true); if (!current()) return '';
      setBusy(false); show(result, nothing, current); return answer(result);
    } catch (error) {
      // Without access, other people's purchases leave the screen too.
      if (current()) setFound(error instanceof ApiError && [401, 403].includes(error.status) ? nothing : null);
      throw error;
    }
  }
  async function more() {
    if (!found || busy) return;
    // A new search can answer first. These rows belong only below the ones they continue.
    const from = found, asked = latest.current, current = () => asked() && shown.current === from; setBusy(true); setMoreProblem('');
    try {
      const result = await read(from, false); if (current()) show(result, from, asked);
    } catch (error) { if (current()) { if (error instanceof ApiError && [401, 403].includes(error.status)) setFound(nothing); setMoreProblem(askAgainMessage(error, 'try again')); } }
    finally { setBusy(false); }
  }
  if (!available) return children;
  const paid = ({ sale, invoice }: Hit) => sale ? `Cash with ${agentName(sale.agentId) ?? 'an agent'} at ${sale.siteName}` : invoice?.sourceType === 'cash' ? 'Cash with an agent' : 'Paid online';
  const list = found ? hits(found) : [];
  function opened(hit: Hit) { const detail = sale.saleId === hit.id && sale.detail(hit.sale); return detail && <div className="sale-opened">{detail}</div>; }
  return <><section className="workspace-card"><PurchaseField hint="Card number, invoice number or the buyer’s email" byEmail find={find} onClear={() => { sale.hide(); setMoreProblem(''); setBusy(false); setFound(null); }} />
    {list.length > 0 && <ul className="sale-list purchase-hits" aria-label="Purchases found">{list.map(hit => <li key={hit.id}>
      <div><strong>{[hit.sale ? bundleTerms(hit.sale, hit.sale.validitySeconds) : bundles[hit.id], hit.sale ? money(hit.sale.priceMinor, hit.sale.currency) : money(hit.invoice!.totalMinor, hit.invoice!.currency)].filter(Boolean).join(' · ')}</strong>
        <small>{paid(hit)}</small><small>{localDate(hit.at)}{(hit.sale ?? hit.invoice)!.simulation ? ' · Demo' : ''}</small>
        <small>{[hit.sale?.cardSerial && `Card ${hit.sale.cardSerial}`, hit.invoice?.number].filter(Boolean).join(' · ')}</small></div>
      <div className="purchase-actions">{(hit.sale || hit.invoice?.saleId) && <button type="button" className="secondary" disabled={sale.busy} onClick={event => void sale.openReceipt(hit.id, event.currentTarget)}>View receipt</button>}
        {hit.sale && sentBySms(hit.sale.delivery) && <button type="button" className="secondary" disabled={sale.busy} onClick={event => sale.openSms(hit.id, event.currentTarget)}>SMS status</button>}
        {hit.invoice && <InvoiceDownload scope="staff" ownerKey={`${staff.staffId}:${staff.version}`} verify={verify} invoice={hit.invoice} disabled={sale.busy} />}</div>
      {opened(hit)}</li>)}</ul>}
    <ActionResult text={moreProblem} />
    {found && (found.nextSales !== null || found.nextInvoices !== null) && <button type="button" className="secondary" disabled={busy} onClick={more}>Show more purchases</button>}
  </section>{!found && children}</>;
}
