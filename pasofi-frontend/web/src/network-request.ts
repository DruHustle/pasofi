// The network authority issues credentials for two minutes. This tab cache
// carries only an idempotency reference; the server still authorizes every replay.
// It names no end time: the phone's clock can be wrong, so only the server's
// answer (credential_expired) says that a saved request is over.
export const networkRequestLifetimeMs = 120_000;
const storageKey = 'pamofi.networkRequest.v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// `preparedAt` is read from the phone's clock and only compared with other times from it.
export type NetworkRequest = { customerId: string; siteId: string; nasId: string; key: string; preparedAt: number };
const fields = ['customerId', 'siteId', 'nasId', 'key'];
function valid(value: unknown): value is NetworkRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return fields.every(key => typeof row[key] === 'string' && uuid.test(row[key] as string))
    // Earlier versions saved no time, or an end time by the phone's clock.
    && Object.keys(row).every(key => fields.includes(key) || (['preparedAt', 'expiresAt'].includes(key) && Number.isSafeInteger(row[key])));
}
/** A sign-in prepared a moment ago says where this phone is. An older one does not: the phone may have been somewhere else since. */
export const justPrepared = (request: NetworkRequest) => Math.abs(Date.now() - request.preparedAt) < networkRequestLifetimeMs;
export function clearNetworkRequest() { try { sessionStorage.removeItem(storageKey); } catch { /* Memory-only retries remain available when tab storage is disabled. */ } }
export function readNetworkRequest(customerId: string): NetworkRequest | null {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const saved: unknown = raw.length <= 1024 ? JSON.parse(raw) : null;
    if (valid(saved) && saved.customerId === customerId) return { customerId, siteId: saved.siteId, nasId: saved.nasId, key: saved.key, preparedAt: saved.preparedAt ?? 0 };
  } catch { /* Malformed or unavailable storage must never authorize a replay. */ }
  clearNetworkRequest();
  return null;
}
export function saveNetworkRequest(request: NetworkRequest) {
  if (!valid(request)) { clearNetworkRequest(); return; }
  // Explicit fields prevent a credential or private replay authority from being
  // included accidentally if a caller later adds fields to its in-memory object.
  const { customerId, siteId, nasId, key, preparedAt } = request;
  try { sessionStorage.setItem(storageKey, JSON.stringify({ customerId, siteId, nasId, key, preparedAt })); } catch { /* Keep the current in-memory request for a safe retry. */ }
}
