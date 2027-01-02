import { clearAgentCheckout } from './agent-checkout';
import { api, ApiError, usesNativeCustomerApi } from './api';
import { forgetCashReference } from './cash-reference';
import { forgetBundleEnd } from './bundle-end';
import { clearNetworkRequest } from './network-request';

// A retry secret can recreate its session cookie. Never put it in a URL or localStorage.
const storageKey = 'pamofi.sessionCreationRetry';
// `unconfirmedEmail` names the address of a new account whose owner has not yet opened the link we emailed.
export type CustomerSession = { customerId: string; guest?: boolean; email?: string; unconfirmedEmail?: string };
const customerIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim() : '';
  return email.length <= 254 && /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+$/.test(email) ? email : '';
}
// Whether an account has been used in this phone before. The one account button then
// opens the sign-in page, otherwise sign-up. It holds no name and no address.
const accountKnownKey = 'pasofi.accountKnown';
export function accountKnown(): boolean { try { return localStorage.getItem(accountKnownKey) === '1'; } catch { return false; } }
export function forgetAccount() { try { localStorage.removeItem(accountKnownKey); } catch { /* Nothing was noted. */ } }
export function noteAccount() { try { localStorage.setItem(accountKnownKey, '1'); } catch { /* Sign-up opens next time; it links to sign-in. */ } }
// A guest's session can end while their bundle goes on: they paid or added a voucher in another place, or made an account.
// Noted with the time, so that the app can say so, also at its next opening. After 29 days the session may only have run out.
const guestKey = 'pasofi.guestHere';
export function noteGuest(here: boolean) { if (!here) noteOnlyHere(0); try { if (here) localStorage.setItem(guestKey, String(Date.now())); else localStorage.removeItem(guestKey); } catch { /* The app then says nothing. */ } }
export function guestWasHere(): boolean { try { return Date.now() - Number(localStorage.getItem(guestKey) ?? NaN) < 29 * 86_400_000; } catch { return false; } }
// Until when a guest has something paid that no voucher code brings back, such as a bundle paid by card. The hotspot's own window
// does not know it, so without a connection the app names the one way that works. It holds a time only.
const onlyHereKey = 'pasofi.onlyHereUntil';
export function noteOnlyHere(until: number) { try { if (until > Date.now()) localStorage.setItem(onlyHereKey, String(until)); else localStorage.removeItem(onlyHereKey); } catch { /* The app then names the usual way. */ } }
export function onlyHere(): boolean { try { return Number(localStorage.getItem(onlyHereKey) ?? NaN) > Date.now(); } catch { return false; } }
function validSession(value: CustomerSession): CustomerSession {
  if (!value || !customerIdPattern.test(value.customerId)) throw Error('invalid_session');
  noteGuest(value.guest === true);
  if (value.guest === false) noteAccount();
  // Only a signed-in member's server-provided profile can supply these details.
  const email = value.guest === false ? validEmail(value.email) : '', unconfirmedEmail = value.guest === false ? validEmail(value.unconfirmedEmail) : '';
  return {
    customerId: value.customerId,
    ...(typeof value.guest === 'boolean' ? { guest: value.guest } : {}),
    ...(email ? { email } : {}),
    ...(unconfirmedEmail ? { unconfirmedEmail } : {}),
  };
}
function retryKey(): string {
  const existing = sessionStorage.getItem(storageKey);
  if (existing) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(existing)) throw Error('invalid_retry_key');
    return existing;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const value = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  // If storage is unavailable, fail before creating an account whose retry credential could be lost.
  sessionStorage.setItem(storageKey, value);
  return value;
}
function clearCreationKey() { try { sessionStorage.removeItem(storageKey); } catch { /* An existing cookie still works without storage. */ } }

// Whether the last answer about this phone named a signed-in customer. Kept in memory only, and gone with the account.
let member = false, accountRevision = 0;
export const memberHere = () => member;
export async function readCustomerSession(): Promise<CustomerSession> {
  const revision = accountRevision, note = (answer: boolean) => { if (revision === accountRevision) member = answer; };
  try { const session = validSession(await api<CustomerSession>('/api/session')); note(session.guest === false); return session; }
  catch (error) {
    if (error instanceof ApiError && error.status === 401) note(false);
    // Only an account can have a sign-in that has run out.
    if (error instanceof ApiError && error.code === 'onesa_sign_in_required') noteAccount();
    throw error;
  }
}

// A guest's purchases are reachable only through this app's private session, so
// opening the account extends that session once a day. The native transport treats
// the request as an identity change: it stops every other request, and it keeps
// the creation key until a session read confirms the same customer.
const renewalKey = 'pamofi.guestSessionRenewedAt', renewalInterval = 86_400_000, renewalTimeout = 8_000;
export function guestRenewalDue(session: CustomerSession): boolean {
  if (!usesNativeCustomerApi || session.guest !== true) return false;
  try {
    const age = Date.now() - Number(localStorage.getItem(renewalKey) ?? NaN);
    return !(age >= 0 && age < renewalInterval);
  } catch { return false; }
}
export async function renewGuestSession(session: CustomerSession): Promise<void> {
  // Record the attempt first, so a failing service is still asked only daily.
  try { localStorage.setItem(renewalKey, String(Date.now())); } catch { return; }
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), renewalTimeout);
  let confirmed: CustomerSession;
  try {
    await api('/api/session', { method: 'POST', signal: controller.signal });
    confirmed = validSession(await api<CustomerSession>('/api/session', { signal: controller.signal }));
  } catch { return; /* Renewal is optional; the session that was just read still works. */ }
  finally { clearTimeout(timer); }
  if (confirmed.customerId !== session.customerId) throw new ApiError(401, 'session_changed');
}
export async function currentSession(): Promise<string> { return (await readCustomerSession()).customerId; }
let creating: Promise<CustomerSession> | null = null;
export function ensureCustomerSession(): Promise<CustomerSession> {
  if (creating) return creating;
  creating = (async () => {
    // The native transport privately persists its own creation retry credential,
    // including across an ambiguous response or process restart.
    if (usesNativeCustomerApi) clearCreationKey();
    try { const session = await readCustomerSession(); clearCreationKey(); return session; }
    catch (error) { if (!(error instanceof ApiError) || error.status !== 401 || error.code !== 'not_authenticated') throw error; }
    const created = validSession(await api<CustomerSession>('/api/session', usesNativeCustomerApi ? { method: 'POST' } : { method: 'POST', headers: { 'Idempotency-Key': retryKey() } }));
    const confirmed = await readCustomerSession();
    if (confirmed.customerId !== created.customerId) throw Error('session_changed');
    clearCreationKey();
    // It has just started, so it is not extended today, and the app knows that it holds one.
    if (usesNativeCustomerApi && confirmed.guest === true) try { localStorage.setItem(renewalKey, String(Date.now())); } catch { /* It is extended at the next opening instead. */ }
    return confirmed;
  })().finally(() => { creating = null; });
  return creating;
}
export async function ensureSession(): Promise<string> { return (await ensureCustomerSession()).customerId; }

/** A voucher code has opened the guest who holds its bundle. Nothing of the guest who was here stays; the new session is fresh. */
export function guestOpened() {
  clearSessionSecrets();
  if (usesNativeCustomerApi) try { localStorage.setItem(renewalKey, String(Date.now())); } catch { /* It is extended at the next opening instead. */ }
  noteGuest(true);
  announceSessionChange('recovered');
}

type SessionChange = 'signed_out' | 'recovered';
const channel = (() => { try { return typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('pamofi.session') : null; } catch { return null; } })();
export function clearSessionSecrets() {
  ++accountRevision; member = false;
  clearAgentCheckout(); forgetBundleEnd();
  clearNetworkRequest();
  forgetCashReference();
  try { localStorage.removeItem(renewalKey); } catch { /* Renewal is optional. */ }
  noteGuest(false);
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key === storageKey || key.startsWith('pamofi.orderRetry:') || key.startsWith('pamofi.operation:customer:')) sessionStorage.removeItem(key);
    }
  } catch { /* No stored secrets are available when storage is disabled. */ }
}
/** Whether this phone may hold a customer: an account it knows, or a session it renews. */
export function customerHere(): boolean { try { return accountKnown() || localStorage.getItem(renewalKey) !== null; } catch { return false; } }
export function announceSessionChange(change: SessionChange) { channel?.postMessage(change); }
export function onSessionChange(listener: (change: SessionChange) => void): () => void {
  const receive = (event: MessageEvent) => {
    if (event.data === 'signed_out' || event.data === 'recovered') { clearSessionSecrets(); listener(event.data); }
  };
  channel?.addEventListener('message', receive);
  return () => channel?.removeEventListener('message', receive);
}

type Intent = { key: string; orderId?: string };
const intentStorageKey = (customerId: string, bundleId: string) => `pamofi.orderRetry:${customerId}:${bundleId}`;
export function orderIntent(customerId: string, bundleId: string): Intent | null {
  const saved = sessionStorage.getItem(intentStorageKey(customerId, bundleId));
  if (!saved) return null;
  const value = JSON.parse(saved) as Intent;
  if (!value || !/^[A-Za-z0-9_-]{16,128}$/.test(value.key) || (value.orderId && !customerIdPattern.test(value.orderId))) throw Error('invalid_order_retry');
  return value;
}
export function saveOrderIntent(customerId: string, bundleId: string, intent: Intent) { sessionStorage.setItem(intentStorageKey(customerId, bundleId), JSON.stringify(intent)); }
export function clearOrderIntent(customerId: string, bundleId: string) { sessionStorage.removeItem(intentStorageKey(customerId, bundleId)); }
