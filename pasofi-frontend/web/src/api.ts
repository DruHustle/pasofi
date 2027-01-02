import { notePurchase } from './purchase-notes';
import type { DeviceProof } from './staff/staff-passkey';
import { allowanceApiPath, allowanceContractVersion, decodeAllowanceResponse, isAllowanceRoute, observeAllowanceCapabilities } from './allowance-contract';
export class ApiError extends Error {
  /** `bundleId` names the bundle a stock request was refused for. `newerCode`: the customer’s newest code opens all their bundles. `guest`: this was a guest, who has an account now. */
  constructor(public status: number, public code: string, public retryAfterMs?: number, public bundleId?: string, public newerCode = false, public guest = false) { super(code); }
}

export const hotspotPortal = import.meta.env.VITE_PASOFI_HOTSPOT_PORTAL === '1';

// Captive browsers and older WebViews may lack AbortSignal.any/timeout.
// Compose cancellation explicitly and retain the timeout through response parsing.
async function request<T>(path: string, init: RequestInit | undefined, read: (response: Response) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const source = init?.signal;
  const forwardAbort = () => controller.abort();
  if (source?.aborted) forwardAbort();
  else source?.addEventListener('abort', forwardAbort, { once: true });
  const method = (init?.method ?? 'GET').toUpperCase();
  const chatPost = path === '/api/help/chat' && method === 'POST';
  const publicHelpChat = chatPost || (path === '/api/help/chat/availability' && method === 'GET');
  const timeout = chatPost ? 30_000 : 10_000;
  const timer = setTimeout(forwardAbort, timeout);
  try {
    // The dedicated hotspot build stays on the gateway's own HTTPS origin.
    // No browser credential or arbitrary upstream is added to this public path.
    const endpoint = hotspotPortal && path.startsWith('/api/')
      ? '/portal-api/' + path.slice(5) : path;
    const response = await fetch(endpoint, { ...init, credentials: publicHelpChat ? 'omit' : 'same-origin', cache: 'no-store', signal: controller.signal });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const retryAfter = response.headers.get('Retry-After');
      const delay = retryAfter ? /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now() : NaN;
      throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'request_failed', Number.isFinite(delay) && delay > 0 ? Math.min(delay, 300_000) : undefined, typeof body?.bundleId === 'string' ? body.bundleId : undefined, body?.newerCode === true, body?.guest === true);
    }
    return await read(response);
  } finally {
    clearTimeout(timer);
    source?.removeEventListener('abort', forwardAbort);
  }
}

// A step that needs a recent proof of who is here is answered with 428 before anything is
// written. The device gives the proof, then the same request goes out once more. Only where
// that does not work does the staff page ask at its top.
async function withProof<T>(error: unknown, method: string, send: () => Promise<T>): Promise<T> {
  if (!(error instanceof ApiError) || error.status !== 428 || !['staff_mfa_required', 'staff_code_required'].includes(error.code)) throw error;
  let proof: DeviceProof = 'unavailable';
  if (error.code === 'staff_mfa_required' && 'PublicKeyCredential' in window) {
    // Without this small file the device may still be able to confirm, so the page offers it again.
    proof = await import('./staff/staff-passkey').then(device => device.confirmOnDevice(), () => 'failed' as const);
    if (proof === 'confirmed') try { return await send(); } catch (again) {
      if (!(again instanceof ApiError) || again.status !== 428) throw again;
      proof = 'unavailable';
    }
  }
  // A list that needs the code says so in its own place.
  if (proof !== 'ended' && (method !== 'GET' || error.code !== 'staff_code_required')) window.dispatchEvent(new CustomEvent('pasofi:staff-mfa-required', { detail: proof }));
  throw error;
}

let capabilityRead = 0;
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const capabilityRevision = path === '/api/capabilities' ? ++capabilityRead : null;
  const version = path.startsWith('/api/v2/') ? 2 : allowanceContractVersion();
  const endpoint = allowanceApiPath(path, version);
  const method = (init?.method ?? 'GET').toUpperCase();
  const over = notePurchase(path, method, new Headers(init?.headers).get('Idempotency-Key'));
  let outcome: 'accepted' | 'refused' | 'unknown' = 'unknown';
  const send = () => request<T>(endpoint, init, async response => { outcome = 'accepted'; return response.status === 204 ? undefined as T : await response.json(); });
  // The hotspot page has no staff, so this part is left out of its build.
  const value = await (hotspotPortal ? send() : send().catch(error => withProof(error, method, send)))
    .catch(error => { if (error instanceof ApiError && error.status < 500) outcome = 'refused'; throw error; })
    .finally(() => over(outcome));
  if (capabilityRevision === capabilityRead && !init?.signal?.aborted) observeAllowanceCapabilities(value);
  if (!isAllowanceRoute(endpoint)) return value;
  try { return decodeAllowanceResponse(value, version); }
  catch { throw new ApiError(502, 'invalid_allowance_contract'); }
}

/** The answer was lost or the service was away for a moment, so the same request may well work later. */
export const unanswered = (error: unknown) => error instanceof ApiError ? error.status >= 500 : error instanceof TypeError || (error as Error | undefined)?.name === 'AbortError';
const readRetryDelaysMs = [600, 1_500], readRetryWindowMs = 12_000;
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
  });
}
