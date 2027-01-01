import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { type Staff, messageFor, money, staffDate } from '../business';
import { InvoiceDownload } from '../InvoiceActions';
import { type Invoice, parseInvoicePage } from '../invoice-delivery';
import { boughtTerms } from './labels';
import { verifyStaff } from './staff-session';

/** Every paid purchase, also those no agent was part of. */
export default function PaidInvoices({ staff }: { staff: Staff }) {
  const [invoices, setInvoices] = useState<Invoice[]>([]), [nextOffset, setNextOffset] = useState<number | null>(null);
  const [busy, setBusy] = useState(false), [loaded, setLoaded] = useState(false), [message, setMessage] = useState('');
  const live = useRef(false), verify = () => verifyStaff(staff);
  async function load(offset = 0) {
    setBusy(true); setMessage('');
    try {
      await verify();
      const page = parseInvoicePage(await api(`/api/staff/invoices?limit=50&offset=${offset}`));
      if (!live.current) return;
      setInvoices(previous => offset ? [...new Map([...previous, ...page.invoices].map(item => [item.id, item])).values()] : page.invoices);
      setNextOffset(page.hasMore ? page.nextOffset : null); setLoaded(true);
    } catch (error) { if (live.current) setMessage(messageFor(error, 'Paid invoices could not be loaded. Try again.')); }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => { live.current = true; void load(); return () => { live.current = false; }; }, [staff.staffId, staff.version]);
  return <section className="workspace-card"><div className="workspace-section-head"><h3>Paid invoices</h3><button className="secondary" disabled={busy} onClick={() => load()}>Refresh invoices</button></div>
    {message && <p className="feedback" role="status">{message}</p>}
    {!loaded && !message && <p role="status">Loading invoices…</p>}{loaded && invoices.length === 0 && <p>Nothing has been paid yet.</p>}
    {invoices.length > 0 && <ul className="sale-list" aria-label="Paid invoices">{invoices.map(item => <li key={item.id}>
      <div><strong>{[boughtTerms(item), money(item.totalMinor, item.currency)].filter(Boolean).join(' · ')} · {item.sourceType === 'cash' ? 'Cash with an agent' : 'Paid online'}</strong><small>{item.number} · {staffDate(item.paidAt)}{item.simulation ? ' · Demo' : ''}</small></div>
      <InvoiceDownload scope="staff" ownerKey={`${staff.staffId}:${staff.version}`} verify={verify} invoice={item} disabled={busy} /></li>)}</ul>}
    {nextOffset !== null && <button className="secondary" disabled={busy} onClick={() => load(nextOffset)}>Load more invoices</button>}
  </section>;
}
