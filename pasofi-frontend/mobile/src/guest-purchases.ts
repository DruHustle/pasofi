import { api } from './api';
import { cashReferenceSaved } from './cash-reference';
import type { UsageSnapshot } from './usage-contract';

type Placed = { id: string; status: string; created_at?: string; ecocash_manual_state?: string | null };
type Attempt = { state: string };

/**
 * Whether signing in to an account that already exists would cost this guest
 * something: a bundle that still works, a paid voucher that is not redeemed yet,
 * or a payment that may still arrive. Any doubt counts as yes, so nothing is
 * given up without asking the customer.
 */
export async function guestHoldsPurchases(): Promise<boolean> {
  try {
    if (cashReferenceSaved() || Object.keys(sessionStorage).some(key => /^pamofi\.operation:customer:[^:]+:receipt-pairing$/.test(key))) return true;
    const [balance, placed, paid] = await Promise.all([
      api<UsageSnapshot>('/api/usage'), api<{ orders: Placed[] }>('/api/orders'),
      api<{ invoices: { pairingId?: string }[] }>('/api/customer/invoices?limit=100'),
    ]);
    // The server decides what still works, so a wrong clock on the phone changes nothing.
    if (balance.totals.remainingBytes !== '0' || balance.timeOnly?.active.length || balance.timeOnly?.queued.length) return true;
    if (paid.invoices.some(invoice => invoice.pairingId)) return true;
    const yesterday = Date.parse(balance.asOf) - 86_400_000;
    const waiting = await Promise.all(placed.orders.filter(order => order.status === 'awaiting_payment').map(async order => {
      // Staff may still be checking a payment sent by phone days ago.
      if (['awaiting_code', 'to_check', 'not_found'].includes(order.ecocash_manual_state ?? '')) return true;
      const { attempts, safeToRequote } = await api<{ attempts: Attempt[]; safeToRequote?: boolean }>(`/api/orders/${order.id}/status`);
      // A payment page left open for more than a day can no longer be paid.
      return safeToRequote !== true && attempts.some(({ state }) => !['failed', 'reversed'].includes(state)
        && !(state === 'pending' && Date.parse(order.created_at ?? '') < yesterday));
    }));
    return waiting.includes(true);
  } catch { return true; }
}
