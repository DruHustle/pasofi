import { api } from './api';

type Held = { byte_limit?: string | null; allowance_type?: string; consumed_bytes: string; validity_seconds: number; activated_at: string | null; revoked_at: string | null; start_by: string };
type Placed = { id: string; status: string; created_at?: string };

function usable(item: Held, now: number) {
  if (item.revoked_at) return false;
  if (item.allowance_type !== 'time_only' && BigInt(item.consumed_bytes) >= BigInt(item.byte_limit ?? 0)) return false;
  return item.activated_at ? Date.parse(item.activated_at) + item.validity_seconds * 1000 > now : Date.parse(item.start_by) >= now;
}

/**
 * Whether signing in to an account that already exists would cost this guest
 * something: a bundle that still works, or a payment that may still arrive. Any
 * doubt counts as yes, so nothing is given up without asking the customer.
 */
export async function guestHoldsPurchases(now = Date.now()): Promise<boolean> {
  try {
    if (Object.keys(sessionStorage).some(key => /^pamofi\.operation:customer:[^:]+:receipt-pairing$/.test(key))) return true;
    const [held, placed] = await Promise.all([api<{ entitlements: Held[] }>('/api/access'), api<{ orders: Placed[] }>('/api/orders')]);
    if (held.entitlements.some(item => usable(item, now))) return true;
    const open = placed.orders.filter(order => order.status === 'awaiting_payment' && !(Date.parse(order.created_at ?? '') < now - 86_400_000));
    const paid = await Promise.all(open.map(async order => {
      const { attempts, safeToRequote } = await api<{ attempts: { state: string }[]; safeToRequote?: boolean }>(`/api/orders/${order.id}/status`);
      return safeToRequote !== true && attempts.some(attempt => !['failed', 'reversed'].includes(attempt.state));
    }));
    return paid.includes(true);
  } catch { return true; }
}
