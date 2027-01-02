import { allowanceApiPath, allowanceContractVersion, decodeAllowanceResponse, isAllowanceRoute, observeAllowanceCapabilities } from './allowance-contract';
import { notePurchase } from './purchase-notes';
import { NativeApiError, nativeApiResponse, usesNativeCustomerApi } from './native-api';
export { usesNativeCustomerApi } from './native-api';

export class ApiError extends Error {
  /** `newerCode`: the customer’s newest code opens all their bundles. `guest`: this was a guest, who has an account now. */
  constructor(public status: number, public code: string, public retryAfterMs?: number, public newerCode = false, public guest = false) { super(code); }
}
export const mobileApiOrigin = (() => {
  const configured = import.meta.env.VITE_PAMOFI_API_BASE_URL?.trim();
  if (!configured) return null;
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') return null;
    return parsed.origin;
  } catch { return null; }
})();
// Advertise account tools only when the configured gateway URL passed validation.
export const mobileApiConfigured = mobileApiOrigin !== null;

// Native sessions use a separate private cookie transport. Browser previews keep
// their existing credentialed fetch contract and never fall back from native HTTP.
async function request<T>(path: string, init: RequestInit | undefined, read: (response: Response) => Promise<T>, responseType: 'json' | 'pdf' = 'json'): Promise<T> {
  if (!mobileApiOrigin || !path.startsWith('/api/')) throw new ApiError(503, 'mobile_api_not_configured');
  const controller = new AbortController(), source = init?.signal;
  const abort = () => controller.abort();
  if (source?.aborted) abort(); else source?.addEventListener('abort', abort, { once: true });
  const method = (init?.method ?? 'GET').toUpperCase();
  const chatPost = path === '/api/help/chat' && method === 'POST';
  const publicHelpChat = chatPost || (path === '/api/help/chat/availability' && method === 'GET');
  const timeout = chatPost ? 30_000 : 10_000;
  const timer = setTimeout(abort, timeout);
  try {
    if (usesNativeCustomerApi) {
      const response = await nativeApiResponse(mobileApiOrigin, path, init, responseType, controller.signal);
      if (response.status >= 300) {
        const body = response.data as { error?: unknown; newerCode?: unknown; guest?: unknown } | null;
        const delay = response.retryAfterMs;
        throw new ApiError(response.status, typeof body?.error === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(body.error) ? body.error : 'request_failed', typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? Math.min(delay, 300_000) : undefined, body?.newerCode === true, body?.guest === true);
      }
      if (responseType === 'json') return (response.status === 204 ? undefined : response.data) as T;
      if (response.contentType !== 'application/pdf' || typeof response.data !== 'string' || response.data.length > 4 * Math.ceil((2 * 1024 * 1024) / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(response.data)) throw new ApiError(502, 'invalid_invoice_pdf');
      let decoded: string;
      try { decoded = atob(response.data); } catch { throw new ApiError(502, 'invalid_invoice_pdf'); }
      if (decoded.length > 2 * 1024 * 1024 || !decoded.startsWith('%PDF-')) throw new ApiError(502, 'invalid_invoice_pdf');
      return new Blob([Uint8Array.from(decoded, value => value.charCodeAt(0))], { type: 'application/pdf' }) as T;
    }
    const response = await fetch(new URL(path, mobileApiOrigin), { ...init, mode: 'cors', credentials: publicHelpChat ? 'omit' : 'include', cache: 'no-store', redirect: 'error', signal: controller.signal });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const retryAfter = response.headers.get('Retry-After');
      const delay = retryAfter ? /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now() : NaN;
      throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'request_failed', Number.isFinite(delay) && delay > 0 ? Math.min(delay, 300_000) : undefined, body?.newerCode === true, body?.guest === true);
    }
    return await read(response);
  } catch (error) {
    // The phone never got an answer. A real 502 without a body is also 'request_failed', so this one gets its own name.
    if (error instanceof NativeApiError) throw new ApiError(error.code === 'session_changed' ? 401 : error.code === 'logout_pending' ? 409 : 503, error.code === 'request_failed' ? 'no_connection' : error.code);
    throw error;
  } finally { clearTimeout(timer); source?.removeEventListener('abort', abort); }
}

let capabilityRead = 0;
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const capabilityRevision = path === '/api/capabilities' ? ++capabilityRead : null;
  const version = path.startsWith('/api/v2/') ? 2 : allowanceContractVersion();
  const endpoint = allowanceApiPath(path, version);
  const answered = notePurchase(path, init?.method);
  const value = await request<T>(endpoint, init, async response => response.status === 204 ? undefined as T : await response.json()).finally(answered);
  if (capabilityRevision === capabilityRead && !init?.signal?.aborted) observeAllowanceCapabilities(value);
  if (!isAllowanceRoute(endpoint)) return value;
  try { return decodeAllowanceResponse(value, version); }
  catch { throw new ApiError(502, 'invalid_allowance_contract'); }
}

const readRetryDelaysMs = [600, 1_500], readRetryWindowMs = 12_000;
/** The answer was lost or the service was away for a moment, so the same request may well work later. */
export const unanswered = (error: unknown) => error instanceof ApiError ? error.status >= 500 : error instanceof TypeError || (error as Error | undefined)?.name === 'AbortError';
/** Nothing answered this phone at all, as when the line is gone. */
export const noLine = (error: unknown) => unanswered(error) && !(error instanceof ApiError && error.code !== 'no_connection');
/**
 * A read that quietly tries again before the customer sees an error. Phones drop
 * single requests while they join Wi-Fi, and a release restarts the service for a
 * moment. Only reads belong here: a repeated read changes nothing on the server.
 * A clear answer (any 4xx) is final and is never repeated.
 */
export function apiRead<T>(path: string, signal: AbortSignal): Promise<T> {
  return readPatiently(() => api<T>(path, { signal }), () => signal.aborted);
}
/** The same for a read that does more than ask, for example one that checks who the answer belongs to. */
export async function readPatiently<T>(read: () => Promise<T>, unwanted: () => boolean): Promise<T> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try { return await read(); }
    catch (error) {
      const wait = readRetryDelaysMs[attempt];
      if (unwanted() || !unanswered(error) || wait === undefined || Date.now() - started + wait > readRetryWindowMs) throw error;
      await new Promise(resolve => setTimeout(resolve, wait));
      if (unwanted()) throw error;
    }
  }
}

export function apiPdf(path: string, init?: RequestInit): Promise<Blob> {
  return request(path, { ...init, redirect: 'error' }, async response => {
    if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/pdf' || !response.body) throw new ApiError(502, 'invalid_invoice_pdf');
    const reader = response.body.getReader(), chunks: ArrayBuffer[] = []; let size = 0;
    while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.length;
      if (size > 2 * 1024 * 1024) { await reader.cancel(); throw new ApiError(502, 'invalid_invoice_pdf'); }
      chunks.push(new Uint8Array(part.value).buffer);
    }
    const blob = new Blob(chunks, { type: 'application/pdf' });
    if (await blob.slice(0, 5).text() !== '%PDF-') throw new ApiError(502, 'invalid_invoice_pdf');
    return blob;
  }, 'pdf');
}
