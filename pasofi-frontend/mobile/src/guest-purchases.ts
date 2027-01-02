import { apiRead } from './api';
import { cashReferenceSaved } from './cash-reference';
import { purchaseUnderWay } from './purchase-notes';
import type { UsageSnapshot } from './usage-contract';

type Placed = { id: string; status: string; ecocash_manual_state?: string | null };
type Attempt = { state: string; createdAt?: string };
// On a dead line, ask the customer rather than keep them waiting.
const patienceMs = 8_000;

/** What this guest has paid for and can still use: a bundle that works, or a voucher that is not redeemed yet. */
async function held(signal: AbortSignal): Promise<{ holds: boolean; asOf: string }> {
  const [balance, paid] = await Promise.all([
    apiRead<UsageSnapshot>('/api/usage', signal), apiRead<{ invoices: { pairingId?: string }[] }>('/api/customer/invoices?limit=100', signal),
  ]);
  // The server decides what still works, so a wrong clock on the phone changes nothing.
  return { asOf: balance.asOf, holds: balance.totals.remainingBytes !== '0' || !!balance.timeOnly?.active.length || !!balance.timeOnly?.queued.length || paid.invoices.some(invoice => invoice.pairingId) };
}

/** Whether to tell this guest that an account keeps what they bought. Any doubt counts as no: nobody reads about a purchase they never made. */
export async function guestBought(): Promise<boolean> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), patienceMs);
  try { return (await held(controller.signal)).holds; } catch { return false; } finally { clearTimeout(timer); }
}

/**
 * Whether signing in to an account that already exists would cost this guest
 * something: a bundle that still works, a paid voucher that is not redeemed yet,
 * or a payment that may still arrive. Any doubt counts as yes, so nothing is
 * given up without asking the customer.
 */
export async function guestHoldsPurchases(): Promise<boolean> {
  const controller = new AbortController(), { signal } = controller;
  const timer = setTimeout(() => controller.abort(), patienceMs);
  try {
    if (cashReferenceSaved() || purchaseUnderWay()) return true;
    const [{ holds, asOf }, placed] = await Promise.all([held(signal), apiRead<{ orders: Placed[] }>('/api/orders', signal)]);
    if (holds) return true;
    const hourAgo = Date.parse(asOf) - 3_600_000;
    const waiting = await Promise.all(placed.orders.filter(order => order.status === 'awaiting_payment').map(async order => {
      // Staff may still be checking a payment sent by phone days ago.
      if (['awaiting_code', 'to_check', 'not_found'].includes(order.ecocash_manual_state ?? '')) return true;
      const { attempts, safeToRequote } = await apiRead<{ attempts: Attempt[]; safeToRequote?: boolean }>(`/api/orders/${order.id}/status`, signal);
      // Only this guest's own payment page can still finish a pending payment.
      // One that was opened over an hour ago has been abandoned.
      return safeToRequote !== true && attempts.some(({ state, createdAt }) => !['failed', 'reversed'].includes(state)
        && !(state === 'pending' && Date.parse(createdAt ?? '') < hourAgo));
    }));
    return waiting.includes(true);
  } catch { return true; } finally { clearTimeout(timer); }
}
