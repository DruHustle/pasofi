import { useEffect, useId, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { askAgainMessage } from '../business';
import type { Sale } from './AgentWorkspace';
import ActionResult from './ActionResult';
import './purchase-search.css';

export type SalesPage = { sales: Sale[]; hasMore: boolean; nextOffset: number | null; searchIncomplete?: boolean };
/** The text can be a buyer's address, so it travels in the request body: never in a web address, where hosts write it to their logs. */
export const searchRequest = (search: string, offset = 0): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ search, limit: 50, offset }) });
export const searchSales = (search: string, offset = 0) => api<SalesPage>('/api/staff/sales/search', searchRequest(search, offset));

const cardNumber = /^(?=.*[A-Z])[A-HJ-NP-Z2-9]{4}[0-9]{1,3}$/;
/** What to do when nothing was found. The number of a card can be right although nobody has sold it. */
export const checkNumber = (search: string) => cardNumber.test(search.toUpperCase().replace(/[-\s]/g, '')) ? 'Check the number. A card that is not activated yet has no sale.' : 'Check the number and try again.';

function problem(error: unknown, byEmail: boolean) {
  if (error instanceof ApiError && error.status === 400) return `That is not a ${byEmail ? 'card number, invoice number or email address' : 'card number or invoice number'}. A card number looks like 7K3Q-014.`;
  return error instanceof ApiError && error.status === 429 ? 'Too many searches. Wait a minute, then search again.' : askAgainMessage(error, 'search again');
}

/**
 * One field that finds a purchase by what a customer can read out or show.
 * `find` shows what it found and returns the answer in words; `current` is false once the field was cleared, changed or asked something else.
 * What was typed stays in this field: it is never stored.
 */
export default function PurchaseField({ hint, byEmail = false, find, onClear }: {
  hint: string; byEmail?: boolean; find: (search: string, current: () => boolean) => Promise<string>; onClear: () => void;
}) {
  const [text, setText] = useState(''), [asked, setAsked] = useState(''), [busy, setBusy] = useState(false), [answer, setAnswer] = useState('');
  const turn = useRef(0), field = useRef<HTMLInputElement>(null), id = useId();
  useEffect(() => () => { ++turn.current; }, []);
  function clear(value = '') { ++turn.current; setText(value); setBusy(false); setAnswer(''); onClear(); }
  async function search(event: React.FormEvent) {
    event.preventDefault(); const wanted = text.trim(); if (!wanted || busy) return;
    const mine = ++turn.current, current = () => turn.current === mine;
    setBusy(true); setAsked(wanted); setAnswer('');
    try { const found = await find(wanted, current); if (current()) setAnswer(found); }
    catch (error) { if (current()) setAnswer(problem(error, byEmail)); }
    finally { if (current()) setBusy(false); }
  }
  return <form className="purchase-search" role="search" aria-label="Find a purchase" onSubmit={search}>
    <label htmlFor={id}>Find a purchase</label>
    <div className="purchase-search-row"><input id={id} ref={field} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} enterKeyHint="search" maxLength={254} aria-describedby={`${id}-hint`} value={text}
      onChange={event => { const value = event.target.value; /* An answer still on its way was for the text before. */ if (busy || !value) clear(value); else setText(value); }} />
      <button className="secondary" disabled={busy || !text.trim()}>{busy ? 'Searching…' : 'Find'}</button></div>
    <small id={`${id}-hint`}>{hint}</small>
    <ActionResult text={answer} />
    {answer && text.trim() !== asked && <small>This answer is for {asked}.</small>}
    {answer && <button type="button" className="text-button" onClick={() => { clear(); field.current?.focus(); }}>Clear search</button>}
  </form>;
}
