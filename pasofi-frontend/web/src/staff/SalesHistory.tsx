import { Fragment, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { type Staff, bundleTerms, cashDescription, localDate, messageFor, money } from '../business';
import type { Sale } from './AgentWorkspace';
import FindPurchase from './FindPurchase';
import { saleKind, sentBySms } from './labels';
import { useOpenedSale } from './OpenedSale';
import { verifyStaff } from './staff-session';

export default function SalesHistory({ staff, deliveryEnabled, invoicesEnabled = false, users = [] }: { staff: Staff; deliveryEnabled: boolean; invoicesEnabled?: boolean; users?: Staff[] }) {
  const [sales, setSales] = useState<Sale[]>([]), [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setBusy] = useState(false), [message, setMessage] = useState(''), [loaded, setLoaded] = useState(false);
  const live = useRef(false), opened = useOpenedSale({ staff, verify, deliveryEnabled, invoicesEnabled }), busy = loading || opened.busy;
  const admin = staff.role === 'admin', reviewed = admin || sales.some(sale => sentBySms(sale.delivery));
  async function verify() { try { await verifyStaff(staff); } catch (error) { if (error instanceof ApiError && error.status === 401) { setSales([]); setNextOffset(null); setLoaded(false); opened.hide(); setMessage(messageFor(error)); } throw error; } }
  async function load(more = false) {
    setBusy(true); setMessage('');
    try { await verify(); const result = await api<{ sales: Sale[]; hasMore: boolean; nextOffset: number | null }>(`/api/staff/sales${more && nextOffset !== null ? `?offset=${nextOffset}` : ''}`); if (live.current) { setSales(previous => more ? [...new Map([...previous, ...result.sales].map(sale => [sale.id, sale])).values()] : result.sales); setNextOffset(result.hasMore ? result.nextOffset : null); setLoaded(true); } }
    catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, [staff.staffId, staff.version]);
  /** What is open for a sale stands in a row of its own, right below it. */
  function openedRow(sale: Sale) { const detail = opened.saleId === sale.id && opened.detail(sale); return detail && <tr className="sale-detail"><td colSpan={admin ? 7 : 5}>{detail}</td></tr>; }
  return <FindPurchase staff={staff} users={users}><section className="workspace-card"><div className="workspace-section-head"><div><h3>Agents’ cash sales</h3>{!admin && <p>Sales at your assigned sites. You never need a customer’s password.</p>}</div><button className="secondary" disabled={busy} onClick={() => load()}>Refresh sales</button></div>{message && <p className="feedback" role="status">{message}</p>}
    {!loaded && !message && <p role="status">Loading sales…</p>}{loaded && sales.length === 0 && <p>No cash sales yet.</p>}
    {sales.length > 0 && <div className="table-scroll"><table className="stack-table"><thead><tr><th>Sale</th><th>Site</th>{admin && <th>Agent</th>}<th>Amount</th>{admin && <th>Commission</th>}<th>Delivery</th>{reviewed && <th>Review</th>}</tr></thead><tbody>{sales.map(sale => <Fragment key={sale.id}>
      <tr><td data-label="Sale">{bundleTerms(sale, sale.validitySeconds)}<small>{localDate(sale.soldAt)}{sale.simulation ? ' · Demo' : ''}</small>{admin && <small>Sale reference: {sale.id}</small>}</td><td data-label="Site">{sale.siteName}</td>{admin && <td data-label="Agent">{users.find(user => user.staffId === sale.agentId)?.displayName ?? 'Agent'}<small>{sale.agentId}</small></td>}<td data-label="Amount">{money(sale.priceMinor, sale.currency)}<small>{cashDescription(sale.payment, sale.simulation)}</small></td>{admin && <td data-label="Commission">{money(sale.commissionMinor, sale.currency)}</td>}<td data-label="Delivery">{saleKind(sale)}</td>
        {reviewed && <td data-label={admin || sentBySms(sale.delivery) ? 'Review' : undefined}>{admin && <button className="secondary" disabled={busy} onClick={event => void opened.openReceipt(sale.id, event.currentTarget)}>View receipt</button>}{sentBySms(sale.delivery) && <button className="secondary" disabled={busy} onClick={event => opened.openSms(sale.id, event.currentTarget)}>SMS status</button>}</td>}</tr>
      {openedRow(sale)}</Fragment>)}</tbody></table></div>}{nextOffset !== null && <button className="secondary" disabled={busy} onClick={() => load(true)}>Load more sales</button>}
  </section></FindPurchase>;
}
