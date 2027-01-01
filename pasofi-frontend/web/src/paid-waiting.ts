// A customer may pay while this app is closed or the phone sleeps: an agent takes the
// cash, or the card payment arrives a moment later. Every opening and every return to
// the app therefore asks once whether a paid bundle is waiting, so nobody buys it twice.
import { useEffect, useRef, useState } from 'react';
import { allowanceContractVersion, type AllowanceTerms, type CamelAllowanceTerms } from './allowance-contract';
import { ApiError, apiRead } from './api';
import { bundleTerms } from './bundle-terms';
import { customerHere, guestWasHere } from './session';
import { validUsageSnapshot } from './usage-contract';

/** `terms`: the data and time in words, empty when only they could not be read. `redeemed`: in the account already, otherwise it is added on the way to the connection. */
export type PaidWaiting = { terms: string; redeemed: boolean };
type Waiting = AllowanceTerms & { validity_seconds: number };
type Sold = CamelAllowanceTerms & { validitySeconds: number; startBy: string };

async function readPaidWaiting(invoices: boolean, signal: AbortSignal): Promise<PaidWaiting | null> {
  const balance = await apiRead<unknown>('/api/usage', signal);
  if (!validUsageSnapshot(balance, allowanceContractVersion())) throw Error('invalid_usage_snapshot');
  // While a bundle runs, or its connection is still open or under review, there is nothing to add.
  if (balance.session || balance.hold.active || balance.active.remainingBytes !== '0' || balance.timeOnly?.active.length) return null;
  if (balance.queued.remainingBytes !== '0' || balance.timeOnly?.queued.length) {
    // The service lists the bundle that is used next first.
    const next = await apiRead<{ entitlements: Waiting[] }>('/api/access?limit=1', signal).then(({ entitlements }) => entitlements[0], () => undefined);
    return { terms: next ? bundleTerms(next, next.validity_seconds) : '', redeemed: true };
  }
  if (!invoices) return null;
  const { invoices: paid } = await apiRead<{ invoices: { saleId?: string; pairingId?: string }[] }>('/api/customer/invoices?limit=100', signal);
  const sale = paid.find(invoice => invoice.saleId && invoice.pairingId);
  if (!sale) return null;
  // Only the terms are kept. The voucher code stays with the service until the bundle is added.
  const sold = await apiRead<{ status: string; receipt?: { sale: Sold; voucher: { state: string } } }>(`/api/receipt-pairings/${sale.pairingId}`, signal)
    .then(({ status, receipt }) => status === 'ready' && receipt && ['valid', 'issued'].includes(receipt.voucher.state) ? receipt.sale : null);
  return sold && { terms: bundleTerms(sold, sold.validitySeconds), redeemed: false };
}

const awayMs = 300, sessionSettlesMs = 1_500;

/**
 * `shown` on the screens that carry the card: Home, Bundles and the buying pages. Other account screens read and
 * change the balance themselves, so coming back from them asks again. Null capabilities: the service is not confirmed yet.
 */
export function usePaidWaiting(shown: boolean, capabilities: { invoices?: boolean; vouchers?: boolean; networkAccess?: boolean } | null): PaidWaiting | null {
  const [waiting, setWaiting] = useState<PaidWaiting | null>(null), [asked, setAsked] = useState(0);
  const due = useRef(true), ready = !!capabilities?.networkAccess, invoices = !!capabilities?.invoices && !!capabilities.vouchers;
  const ask = () => { due.current = true; setAsked(value => value + 1); };
  useEffect(() => {
    const back = () => { if (!document.hidden) ask(); }, online = () => { if (due.current) ask(); };
    document.addEventListener('visibilitychange', back); addEventListener('online', online);
    return () => { document.removeEventListener('visibilitychange', back); removeEventListener('online', online); };
  }, []);
  useEffect(() => {
    if (shown) return;
    const timer = setTimeout(() => { due.current = true; setWaiting(null); }, awayMs);
    return () => clearTimeout(timer);
  }, [shown]);
  useEffect(() => {
    if (!due.current || !shown || !ready || document.hidden || !navigator.onLine) return;
    // A phone without a customer is never asked about.
    if (!customerHere() && !guestWasHere()) { due.current = false; return; }
    const controller = new AbortController(); let again: ReturnType<typeof setTimeout> | undefined;
    const run = (retry: boolean) => void readPaidWaiting(invoices, controller.signal).then(found => {
      if (controller.signal.aborted) return;
      due.current = false; setWaiting(found);
    }, error => {
      if (controller.signal.aborted) return;
      // The buying pages extend a guest's session once a day, which stops every other request.
      if (retry && error instanceof ApiError && error.code === 'session_changed') { again = setTimeout(() => run(false), sessionSettlesMs); return; }
      if (error instanceof ApiError && error.status === 401) { due.current = false; setWaiting(null); }
      // Without an answer nothing is claimed. The next return to the app, or the line coming back, asks again.
    });
    run(true);
    return () => { clearTimeout(again); controller.abort(); };
  }, [asked, shown, ready, invoices]);
  return waiting;
}
