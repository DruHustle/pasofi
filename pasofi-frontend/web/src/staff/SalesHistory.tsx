import { Fragment, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { type Staff, bundleTerms, cashDescription, localDate, messageFor, money } from '../business';
import type { Receipt, Sale } from './AgentWorkspace';
import ActionResult from './ActionResult';
import DeliveryStatus from './DeliveryStatus';
import { saleKinds, sentBySms, voucherState } from './labels';
import { verifyStaff } from './staff-session';
import { InvoiceDownload } from '../InvoiceActions';

export default function SalesHistory({ staff, deliveryEnabled, invoicesEnabled = false, users = [] }: { staff: Staff; deliveryEnabled: boolean; invoicesEnabled?: boolean; users?: Staff[] }) {
  const [sales, setSales] = useState<Sale[]>([]), [nextOffset, setNextOffset] = useState<number | null>(null);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [loaded, setLoaded] = useState(false);
  // One sale at a time shows its receipt or SMS status, inside its own row.
  const [opened, setOpened] = useState<{ saleId: string; show: 'receipt' | 'sms' } | null>(null), [receipt, setReceipt] = useState<Receipt | null>(null), [problem, setProblem] = useState('');
  const live = useRef(false), opener = useRef<HTMLElement | null>(null), heading = useRef<HTMLHeadingElement>(null);
  const admin = staff.role === 'admin', reviewed = admin || sales.some(sale => sentBySms(sale.delivery));
  async function verify() { try { await verifyStaff(staff); } catch (error) { if (error instanceof ApiError && error.status === 401) { setSales([]); setNextOffset(null); setLoaded(false); show(null); setMessage(messageFor(error)); } throw error; } }
  function show(next: typeof opened) { setOpened(next); setReceipt(null); setProblem(''); }
  async function load(more = false) {
    setBusy(true); setMessage('');
    try { await verify(); const result = await api<{ sales: Sale[]; hasMore: boolean; nextOffset: number | null }>(`/api/staff/sales${more && nextOffset !== null ? `?offset=${nextOffset}` : ''}`); if (live.current) { setSales(previous => more ? [...new Map([...previous, ...result.sales].map(sale => [sale.id, sale])).values()] : result.sales); setNextOffset(result.hasMore ? result.nextOffset : null); setLoaded(true); } }
    catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, [staff.staffId, staff.version]);
  useEffect(() => { if (receipt) heading.current?.focus(); }, [receipt]);
  async function reveal(sale: Sale) {
    setBusy(true); show({ saleId: sale.id, show: 'receipt' });
    try { await verify(); const result = await api<{ receipt: Receipt }>(`/api/staff/sales/${sale.id}/receipt`); if (live.current) setReceipt(result.receipt); }
    catch (error) { if (live.current) setProblem(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  function close() { show(null); opener.current?.focus(); }
  return <section className="workspace-card"><div className="workspace-section-head"><div><h3>Agents’ cash sales</h3>{!admin && <p>Sales at your assigned sites. You never need a customer’s password.</p>}</div><button className="secondary" disabled={busy} onClick={() => load()}>Refresh sales</button></div>{message && <p className="feedback" role="status">{message}</p>}
    {!loaded && !message && <p role="status">Loading sales…</p>}{loaded && sales.length === 0 && <p>No cash sales yet.</p>}
    {sales.length > 0 && <div className="table-scroll"><table className="stack-table"><thead><tr><th>Sale</th><th>Site</th>{admin && <th>Agent</th>}<th>Amount</th>{admin && <th>Commission</th>}<th>Delivery</th>{reviewed && <th>Review</th>}</tr></thead><tbody>{sales.map(sale => <Fragment key={sale.id}>
      <tr><td data-label="Sale">{bundleTerms(sale, sale.validitySeconds)}<small>{localDate(sale.soldAt)}{sale.simulation ? ' · Demo' : ''}</small>{admin && <small>Sale reference: {sale.id}</small>}</td><td data-label="Site">{sale.siteName}</td>{admin && <td data-label="Agent">{users.find(user => user.staffId === sale.agentId)?.displayName ?? 'Agent'}<small>{sale.agentId}</small></td>}<td data-label="Amount">{money(sale.priceMinor, sale.currency)}<small>{cashDescription(sale.payment, sale.simulation)}</small></td>{admin && <td data-label="Commission">{money(sale.commissionMinor, sale.currency)}</td>}<td data-label="Delivery">{saleKinds[sale.delivery] ?? sale.delivery}</td>
        {reviewed && <td data-label={admin || sentBySms(sale.delivery) ? 'Review' : undefined}>{admin && <button className="secondary" disabled={busy} onClick={event => { opener.current = event.currentTarget; void reveal(sale); }}>View receipt</button>}{sentBySms(sale.delivery) && <button className="secondary" disabled={busy} onClick={event => { opener.current = event.currentTarget; show({ saleId: sale.id, show: 'sms' }); }}>SMS status</button>}</td>}</tr>
      {opened?.saleId === sale.id && (opened.show === 'sms' || receipt || problem) && <tr className="sale-detail"><td colSpan={admin ? 7 : 5}>
        <ActionResult text={problem} />
        {opened.show === 'sms' && <DeliveryStatus key={sale.id} staff={staff} sale={sale} enabled={deliveryEnabled} close={close} />}
        {receipt && <section className="private-receipt"><div className="workspace-section-head"><h3 ref={heading} tabIndex={-1}>Customer’s receipt</h3><button className="secondary" onClick={close}>Hide receipt</button></div>
          {receipt.voucher.code && <label>Voucher code<input readOnly value={receipt.voucher.code} autoComplete="off" /></label>}
          <strong>{bundleTerms(receipt.sale, receipt.sale.validitySeconds)} · {money(receipt.sale.priceMinor, receipt.sale.currency)}</strong>
          <p>{voucherState(receipt.voucher)}</p><small className="cash-evidence">{receipt.sale.siteName} · {cashDescription(receipt.sale.payment, receipt.sale.simulation)}</small>
          {invoicesEnabled && <InvoiceDownload scope="staff" ownerKey={`${staff.staffId}:${staff.version}`} verify={verify} saleId={receipt.sale.id} disabled={busy} />}</section>}
      </td></tr>}</Fragment>)}</tbody></table></div>}{nextOffset !== null && <button className="secondary" disabled={busy} onClick={() => load(true)}>Load more sales</button>}
  </section>;
}
