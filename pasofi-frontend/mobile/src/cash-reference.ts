import { usesNativeCustomerApi } from './native-api';

// The system can end the installed app while a customer waits for the agent, and
// tab storage ends with it. Asking again with the same request returns the same
// code, so the app keeps only that request: never the code, voucher or receipt.
const storageKey = 'pasofi.cashReference.v1';
const lifetimeMs = 24 * 3600_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sessionKey = (customerId: string) => `pamofi.operation:customer:${customerId}:receipt-pairing`;
type Saved = { customerId: string; key: string; payload: string; at: number };

function valid(value: unknown): value is Saved {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  if (typeof row.customerId !== 'string' || !uuid.test(row.customerId) || typeof row.key !== 'string' || !uuid.test(row.key)
    || typeof row.payload !== 'string' || row.payload.length > 256 || typeof row.at !== 'number') return false;
  const age = Date.now() - row.at;
  return age >= 0 && age < lifetimeMs;
}
export function forgetCashReference() { try { localStorage.removeItem(storageKey); } catch { /* Nothing was kept. */ } }
/** Whether an agent may still be paid for a code this app asked for. It closes after five minutes; the rest is reserve. */
export function cashReferenceSaved() {
  const raw = localStorage.getItem(storageKey);
  if (raw === null) return false;
  const saved: unknown = JSON.parse(raw);
  return valid(saved) && Date.now() - saved.at < 10 * 60_000;
}
/** Copies this customer's saved cash request out of tab storage. */
export function keepCashReference(customerId: string) {
  if (!usesNativeCustomerApi) return;
  try {
    const { key, payload } = JSON.parse(sessionStorage.getItem(sessionKey(customerId))!) as Saved;
    localStorage.setItem(storageKey, JSON.stringify({ customerId, key, payload, at: Date.now() }));
  } catch { /* The code still works while the app stays open. */ }
}
/** Puts the request back after the app was closed. True only when it was missing from tab storage. */
export function restoreCashReference(customerId: string): boolean {
  if (!usesNativeCustomerApi) return false;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw || sessionStorage.getItem(sessionKey(customerId))) return false;
    const saved: unknown = JSON.parse(raw);
    if (valid(saved) && saved.customerId === customerId) {
      sessionStorage.setItem(sessionKey(customerId), JSON.stringify({ key: saved.key, payload: saved.payload }));
      return true;
    }
  } catch { /* An unreadable request cannot be repeated. */ }
  forgetCashReference();
  return false;
}
