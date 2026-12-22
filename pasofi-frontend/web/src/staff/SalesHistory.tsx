import { useEffect, useRef, useState } from 'react';
import { planName } from '../planName';
import { api, ApiError } from '../api';
import { type Staff, cashDescription, localDate, messageFor, money } from '../business';
import type { Sale } from './AgentWorkspace';
import DeliveryStatus from './DeliveryStatus';
import { verifyStaff } from './staff-session';
import { InvoiceDownload } from '../InvoiceActions';

export default function SalesHistory({ staff, deliveryEnabled, invoicesEnabled = false, users = [] }: { staff: Staff; deliveryEnabled: boolean; invoicesEnabled?: boolean; users?: Staff[] }) {
  const [sales, setSales] = useState<Sale[]>([]), [nextOffset, setNextOffset] = useState<number | null>(null);
  const [selected, setSelected] = useState<Sale | null>(null), [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [loaded, setLoaded] = useState(false);
  const [receipt, setReceipt] = useState<{ sale: Sale; voucher: { code: string; state: string } } | null>(null);
  const live = useRef(false);
  async function verify() { try { await verifyStaff(staff); } catch (error) { if (error instanceof ApiError && error.status === 401) { setSales([]); setSelected(null); setReceipt(null); } throw error; } }
  async function load(more = false) {
    setBusy(true); setMessage('');
    try { await verify(); const result = await api<{ sales: Sale[]; hasMore: boolean; nextOffset: number | null }>(`/api/staff/sales${more && nextOffset !== null ? `?offset=${nextOffset}` : ''}`); if (live.current) { setSales(previous => more ? [...new Map([...previous, ...result.sales].map(sale => [sale.id, sale])).values()] : result.sales); setNextOffset(result.hasMore ? result.nextOffset : null); setLoaded(true); } }
    catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, [staff.staffId, staff.version]);
  async function reveal(sale: Sale) {
    setBusy(true); setMessage(''); setReceipt(null);
    try { await verify(); const result = await api<{ receipt: { sale: Sale; voucher: { code: string; state: string } } }>(`/api/staff/sales/${sale.id}/receipt`); if (live.current) setReceipt(result.receipt); }
    catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  return <div><section className="workspace-card"><div className="workspace-section-head"><div><h3>Sales and delivery</h3><p>{staff.role === 'admin' ? 'Review sales across authorized sites.' : 'Only sales at your assigned sites are available.'} Recovery keys and private account credentials are never needed for delivery support.</p></div><button className="secondary" disabled={busy} onClick={() => load()}>Refresh sales</button></div>{message && <p className="feedback" role="status">{message}</p>}
    {!loaded && !message && <p role="status">Loading sales…</p>}{loaded && sales.length === 0 && <p>No sales are available for your scope.</p>}
    {sales.length > 0 && <div className="table-scroll"><table className="stack-table"><thead><tr><th>Sale</th><th>Site</th>{staff.role === 'admin' && <th>Agent</th>}<th>Amount</th>{staff.role === 'admin' && <th>Commission</th>}<th>Delivery</th><th>Review</th></tr></thead><tbody>{sales.map(sale => <tr key={sale.id}><td data-label="Sale">{planName(sale.bundleId)}<small>{localDate(sale.soldAt)}{sale.simulation ? ' · Demo' : ''}</small>{staff.role === 'admin' && <small>Sale reference: {sale.id}</small>}</td><td data-label="Site">{sale.siteName}</td>{staff.role === 'admin' && <td data-label="Agent">{users.find(user => user.staffId === sale.agentId)?.displayName ?? 'Agent'}<small>{sale.agentId}</small></td>}<td data-label="Amount">{money(sale.priceMinor, sale.currency)}<small>{cashDescription(sale.payment, sale.simulation)}</small></td>{staff.role === 'admin' && <td data-label="Commission">{money(sale.commissionMinor, sale.currency)}</td>}<td data-label="Delivery">{sale.delivery === 'card' ? 'printed card' : sale.delivery}</td><td data-label="Review"><button className="secondary" disabled={busy} onClick={() => setSelected(sale)}>Delivery status</button>{staff.role === 'admin' && <button className="secondary" disabled={busy} onClick={() => reveal(sale)}>View private receipt</button>}{invoicesEnabled && staff.role !== 'support' && <InvoiceDownload scope="staff" ownerKey={`${staff.staffId}:${staff.version}`} verify={verify} saleId={sale.id} disabled={busy} />}</td></tr>)}</tbody></table></div>}{nextOffset !== null && <button className="secondary" disabled={busy} onClick={() => load(true)}>Load more sales</button>}</section>
    {selected && <DeliveryStatus key={selected.id} staff={staff} sale={selected} enabled={deliveryEnabled} close={() => setSelected(null)} />}
    {receipt && <section className="private-receipt"><div className="workspace-section-head"><h3>Private customer receipt</h3><button className="secondary" onClick={() => setReceipt(null)}>Hide receipt</button></div><p>{receipt.sale.siteName} · {planName(receipt.sale.bundleId)} · {money(receipt.sale.priceMinor, receipt.sale.currency)}</p><p className="cash-evidence">{cashDescription(receipt.sale.payment, receipt.sale.simulation)}</p><label>Voucher code<input readOnly value={receipt.voucher.code} autoComplete="off" /></label><p>State: {receipt.voucher.state}. Give this only to the customer for this sale.</p>{invoicesEnabled && staff.role !== 'support' && <InvoiceDownload scope="staff" ownerKey={`${staff.staffId}:${staff.version}`} verify={verify} saleId={receipt.sale.id} disabled={busy} />}</section>}
  </div>;
}
