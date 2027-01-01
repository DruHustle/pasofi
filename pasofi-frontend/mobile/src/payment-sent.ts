// A card payment left this phone and is not decided yet. Noted, so that an app that was closed
// meanwhile offers neither to pay it again nor to cancel it. The service refuses both either way.
export type SentKind = 'submitted' | 'uncertain';
/** So long a payment counts as being confirmed. One that may never have left the phone is given less time. */
export const sentDecidesMs = { submitted: 15 * 60_000, uncertain: 3 * 60_000, restored: 15 * 60_000 };
const key = 'pasofi.paymentSent.v1';
export function notePaymentSent(orderId: string, kind: SentKind) {
  try { localStorage.setItem(key, JSON.stringify({ orderId, kind, at: Date.now() })); } catch { /* After a restart the service alone is asked. */ }
}
export function forgetPaymentSent() { try { localStorage.removeItem(key); } catch { /* It runs out by itself. */ } }
export function paymentSentBefore(orderId: string): { kind: SentKind; at: number } | null {
  try {
    const note = JSON.parse(localStorage.getItem(key) ?? 'null') as { orderId?: unknown; kind?: unknown; at?: unknown } | null;
    const kind = note?.kind === 'submitted' || note?.kind === 'uncertain' ? note.kind : null, at = Number(note?.at);
    return kind && note?.orderId === orderId && Math.abs(Date.now() - at) < sentDecidesMs[kind] ? { kind, at } : null;
  } catch { return null; }
}
