import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { type Staff, messageFor } from '../business';
import { cash, countGap } from './CashShifts';
import { forgottenShift, shortDay } from './labels';
import { verifyStaff } from './staff-session';
import './cash-day.css';

type Amounts = { currency: string; saleCount: number; salesMinor: string; refundCount: number; refundsMinor: string; netMinor: string; uncountedMinor: string; shortMinor: string; overMinor: string; closedShifts: number; openShifts: number; openSince: string | null };
type Day = { date: string; timeZone: string; totals: Amounts[]; entries: (Amounts & { siteId: string; siteName: string | null; agentId: string })[] };
const firstDay = '2000-01-01';
const at = (date: string) => new Date(`${date}T12:00:00Z`);
const movedBy = (date: string, days: number) => new Date(at(date).getTime() + days * 86_400_000).toISOString().slice(0, 10);
const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
/** "Today", "Yesterday" or "Fri, 25 Dec". The day belongs to the sites, so the reader's own time zone never moves it. */
function dayName(date: string, today: string) {
  return date === today ? 'Today' : date === movedBy(today, -1) ? 'Yesterday'
    : at(date).toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', ...(date.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }) });
}
const sales = (row: Amounts) => row.saleCount ? `${plural(row.saleCount, 'sale')}, ${cash(row.salesMinor, row.currency)}` : 'no sales';
const refunds = (row: Amounts) => `${plural(row.refundCount, 'refund')}, ${cash(row.refundsMinor, row.currency)}`;
const forgotten = (row: Amounts) => row.openShifts > 0 && !!row.openSince && forgottenShift({ openedAt: row.openSince, closedAt: null });
/** What is counted and what still lies in open shifts. A refund can leave a shift that sold nothing that day. */
function counted(row: Amounts) {
  const open = BigInt(row.uncountedMinor), closed = BigInt(row.netMinor) - open, amount = (value: bigint) => cash(value < 0n ? -value : value, row.currency);
  if (!row.refundCount && open === 0n) return 'All of it is counted.';
  if (!row.refundCount && closed === 0n && row.openShifts) return 'All of it is still in open shifts.';
  const parts = [closed && `${amount(closed)} ${closed > 0n ? 'is counted' : 'was paid back from closed shifts'}`,
    open && `${amount(open)} ${open < 0n ? 'was paid back from open shifts' : row.openShifts ? 'is still in open shifts' : 'was never counted'}`].filter(Boolean);
  return parts.length ? `${parts.join(' and ')}.` : '';
}

/** One day of cash for the administrator: what was sold, what of it is counted, and where something is wrong. */
export default function CashDay({ staff, users, reads }: { staff: Staff; users: Staff[]; /** Grows when the rest of the page is read again. */ reads: number }) {
  const [day, setDay] = useState<Day | null>(null), [today, setToday] = useState(''), [chosen, setChosen] = useState(''), [draft, setDraft] = useState<string | null>(null), [loading, setLoading] = useState(true), [message, setMessage] = useState('');
  const revision = useRef(0);
  /** An empty date asks for today, which the service knows and this device may not. */
  async function read(date: string) {
    const request = ++revision.current; setLoading(true); setMessage('');
    try {
      await verifyStaff(staff);
      const result = await api<Day>(`/api/admin/cash-day${date ? `?date=${date}` : ''}`);
      if (request !== revision.current) return;
      setDay(result); setChosen(result.date); if (!date) setToday(result.date);
    } catch (error) {
      if (request !== revision.current) return;
      setDay(null);
      setMessage(error instanceof ApiError && [401, 403, 429].includes(error.status) ? messageFor(error) : `${date ? 'The cash of this day' : 'Today’s cash'} could not be loaded.`);
    } finally { if (request === revision.current) setLoading(false); }
  }
  const show = (date: string) => { setChosen(date); void read(date === today ? '' : date); };
  useEffect(() => { void read(chosen === today ? '' : chosen); return () => { ++revision.current; }; }, [staff.staffId, staff.version, reads]);
  // A phone brought back later, or the next morning, must not call an old total today's.
  useEffect(() => {
    if (chosen !== today) return;
    const again = () => { if (!document.hidden) void read(''); };
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, [chosen, today, staff.staffId, staff.version]);
  const name = day ? dayName(day.date, today) : '', agentName = (id: string) => users.find(user => user.staffId === id)?.displayName || 'An agent';
  const totals = (day?.totals ?? []).filter(row => row.saleCount || row.refundCount);
  // An agent and site with nothing to say is left out.
  const entries = (day?.entries ?? []).filter(row => row.saleCount || row.refundCount || BigInt(row.shortMinor) || BigInt(row.overMinor) || forgotten(row));
  return <section className="workspace-card cash-day" aria-label="Cash of the day" aria-busy={loading}>
    {today && <div className="cash-day-choice">
      <button type="button" className="secondary" aria-label="Previous day" disabled={chosen <= firstDay} onClick={() => show(movedBy(chosen, -1))}>←</button>
      <input type="date" aria-label="Day" min={firstDay} max={today} value={draft ?? chosen} onBlur={() => setDraft(null)} onChange={event => {
        // A year that is still being typed is not a day yet.
        const { value } = event.target, ready = isDay(value) && value >= firstDay && value <= today;
        setDraft(ready ? null : value); if (ready) show(value);
      }} />
      <button type="button" className="secondary" aria-label="Next day" disabled={chosen >= today} onClick={() => show(movedBy(chosen, 1))}>→</button>
    </div>}
    <div role="status">
      {loading && !day && <p>Loading the cash of the day…</p>}
      {message && <p className="notice">{message}</p>}
      {day && (totals.length === 0 ? <h3>{name === 'Today' ? 'Nothing was sold today.' : name === 'Yesterday' ? 'Nothing was sold yesterday.' : `Nothing was sold on ${name}.`}</h3>
        : totals.map(row => <div className="cash-day-total" key={row.currency}><h3>{name}: {sales(row)}</h3>
          <p>{row.refundCount > 0 && `${plural(row.refundCount, 'refund')} paid back: ${cash(row.refundsMinor, row.currency)}. `}{row.saleCount > 0 && counted(row)}</p></div>))}
    </div>
    {message && <button type="button" className="secondary" disabled={loading} onClick={() => void read(chosen === today ? '' : chosen)}>Try again</button>}
    {entries.length > 0 && <ul className="inventory-list cash-day-entries">{entries.map(row => <li key={`${row.currency}:${row.siteId}:${row.agentId}`}>
      <div><strong>{agentName(row.agentId)}{row.siteName ? ` · ${row.siteName}` : ''}</strong><span>{[row.saleCount || !row.refundCount ? sales(row) : '', row.refundCount ? refunds(row) : ''].filter(Boolean).join(' · ')}</span></div>
      {(row.shortMinor !== '0' || row.overMinor !== '0' || forgotten(row)) && <p>{row.shortMinor !== '0' && <span className="status-pill status-pending">{countGap(-BigInt(row.shortMinor), row.currency)}</span>}
        {row.overMinor !== '0' && <span className="status-pill status-pending">{countGap(BigInt(row.overMinor), row.currency)}</span>}
        {forgotten(row) && <span className="status-pill status-pending">Not closed since {shortDay(row.openSince!)}</span>}</p>}</li>)}</ul>}
  </section>;
}
