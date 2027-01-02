import { useCallback, useEffect, useMemo, useState } from 'react';
import { networkRequestLifetimeMs } from './network-request';
import { phonesOf, type UsageSnapshot } from './usage-contract';

// Whether the customer's running connection is on this phone.
//
// The service names one running connection per customer, whichever phone it is on. A page cannot ask
// its own phone: free time brings internet as well, and it may not read what the router says. So only
// what this phone did itself counts:
//   'yes'      it began with sign-in details that were prepared here.
//   'no'       it ran already when a voucher code opened this customer here, or the router sent this
//              phone here to sign in and the connection went on without it.
//   'unknown'  everything else. The router may have let this phone back in by itself after a dropout,
//              the customer may have connected in the app or in another window, or the bundle really is
//              on another phone. Then the page neither says "Connected" nor names another phone.
export type ThisPhone = 'yes' | 'no' | 'unknown';

const storageKey = 'pasofi.thisPhone.v1';
// The details of a sign-in work for two minutes. The router reports a moment later.
const slackMs = 30_000;
// By this phone's clock: a sign-in was asked for here at `from`, and could begin `until` then.
// `mine` is a connection that is known to be this phone's, `elsewhere` one that is known not to be.
type Note = { customerId: string; from?: number; until?: number; mine?: string; elsewhere?: string };
let memory: Note | null = null;
function read(customerId: string): Note {
  let saved: unknown = null;
  try { saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); } catch { /* This page's memory. */ }
  const note = (saved ?? memory) as Note | null;
  return note?.customerId === customerId ? note : { customerId };
}
function write(note: Note) {
  memory = note;
  try { localStorage.setItem(storageKey, JSON.stringify(note)); } catch { /* This page only. */ }
}
/** Sign-in details that were asked for at `from` have arrived here. What begins with them is this phone's own connection. */
export function noteSignInHere(customerId: string, from: number) {
  write({ customerId, from, until: Date.now() + networkRequestLifetimeMs + slackMs });
}

function whose(usage: UsageSnapshot, openedAt: number | null): ThisPhone {
  const { customerId, asOf, session } = usage, phones = phonesOf(usage);
  if (!session) return 'unknown';
  // With several phones on one bundle the service shows a window its own connection only.
  if (phones && phones.allowed > 1) return 'yes';
  const note = read(customerId);
  // The router's word comes first: this phone stood before its sign-in page while the connection went on.
  if (note.elsewhere === session.grantId) return 'no';
  if (note.mine === session.grantId) return 'yes';
  // Only its age counts, because this phone's clock can be wrong.
  const began = Date.now() - (Date.parse(asOf) - Date.parse(session.issuedAt));
  if (began >= note.from! && began <= note.until!) return 'yes';
  return openedAt !== null && began < openedAt ? 'no' : 'unknown';
}
/**
 * `openedAt`: when a voucher code opened this customer here. The function takes a connection that turned out not to
 * be this phone's. What is known about a connection stays known for as long as it lasts, also after a reload.
 */
export function useThisPhone(usage: UsageSnapshot | null, openedAt: number | null): [ThisPhone, (grantId: string) => void] {
  const [found, setFound] = useState(''), customerId = usage?.customerId, grantId = usage?.session?.grantId;
  const phone = useMemo(() => usage ? whose(usage, openedAt) : 'unknown', [usage?.asOf, customerId, grantId, openedAt, found]);
  useEffect(() => {
    if (!customerId || !grantId || phone === 'unknown') return;
    const note = read(customerId);
    // One sign-in makes one connection. The next one that begins may already be another phone's.
    if (phone === 'yes') { if (note.mine !== grantId) write({ customerId, mine: grantId }); }
    else if (note.elsewhere !== grantId) write({ ...note, elsewhere: grantId });
  }, [customerId, grantId, phone]);
  const notHere = useCallback((id: string) => { if (customerId) write({ ...read(customerId), elsewhere: id }); setFound(id); }, [customerId]);
  return [phone, notHere];
}
