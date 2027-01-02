import { clearAgentCheckout } from './agent-checkout';
import { api, ApiError } from './api';
import { forgetBundleEnd } from './bundle-end';
import { clearNetworkRequest } from './network-request';
import { forgetOpenCashCode } from './purchase-notes';
import { onesaLogoutHeaders, type LogoutResponse } from './onesa-browser-logout';

// A retry secret can recreate its session cookie. Never put it in a URL or localStorage.
const storageKey = 'pamofi.sessionCreationRetry';
// `unconfirmedEmail` names the address of a new account whose owner has not yet opened the link we emailed.
export type CustomerSession = { customerId: string; guest?: boolean; email?: string; unconfirmedEmail?: string };
export type CustomerSessionStatus = 'member' | 'guest' | 'signed-out';
const customerIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validSession(value: CustomerSession): string {
  if (!value || !customerIdPattern.test(value.customerId)) throw Error('invalid_session');
  return value.customerId;
}
function validEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim() : '';
  return email.length <= 254 && /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+$/.test(email) ? email : '';
}
// Whether an account has been used in this browser before. The one account button then
// opens the sign-in page, otherwise sign-up. It holds no name and no address.
const accountKnownKey = 'pasofi.accountKnown';
export function accountKnown(): boolean { try { return localStorage.getItem(accountKnownKey) === '1'; } catch { return false; } }
export function forgetAccount() { try { localStorage.removeItem(accountKnownKey); } catch { /* Nothing was noted. */ } }
function noteAccount() { try { localStorage.setItem(accountKnownKey, '1'); } catch { /* Sign-up opens next time; it links to sign-in. */ } }
// A guest's session can end while their bundle goes on: they paid or added a voucher in another window, or made an account.
// Noted for this window only, so that it can say so, also after a reload. Signing out clears the note.
const guestKey = 'pasofi.guestHere';
export function noteGuest(here: boolean) { try { if (here) sessionStorage.setItem(guestKey, '1'); else sessionStorage.removeItem(guestKey); } catch { /* The window then says nothing. */ } }
export function guestWasHere(): boolean { try { return sessionStorage.getItem(guestKey) !== null; } catch { return false; } }
function sessionProfile(value: CustomerSession): CustomerSession {
  const customerId = validSession(value); noteGuest(value.guest === true);
  if (value.guest === false) noteAccount();
  // Only a signed-in member's server-provided profile can supply these details.
  const email = value.guest === false ? validEmail(value.email) : '', unconfirmedEmail = value.guest === false ? validEmail(value.unconfirmedEmail) : '';
  return { customerId, ...(typeof value.guest === 'boolean' ? { guest: value.guest } : {}), ...(email ? { email } : {}), ...(unconfirmedEmail ? { unconfirmedEmail } : {}) };
}
let sessionRevision = 0, profileRevision = 0;
const profileListeners = new Set<() => void>();
function clearCustomerProfile() {
  ++profileRevision; rememberUnconfirmedEmail('');
  for (const listener of profileListeners) listener();
}
// The address still to confirm, as the last session read named it. Home shows it
// from here, in this page's memory only, so opening Home never asks for a session.
let unconfirmedEmail = '';
const unconfirmedListeners = new Set<() => void>();
function rememberUnconfirmedEmail(email: string) {
  if (email === unconfirmedEmail) return;
  unconfirmedEmail = email;
  for (const listener of unconfirmedListeners) listener();
}
export function knownUnconfirmedEmail(): string { return unconfirmedEmail; }
export function onUnconfirmedEmail(listener: () => void): () => void {
  unconfirmedListeners.add(listener);
  return () => { unconfirmedListeners.delete(listener); };
}
// Other profile details live only in mounted views, never in browser storage.
export function onCustomerProfileCleared(listener: () => void): () => void {
  profileListeners.add(listener);
  return () => { profileListeners.delete(listener); };
}
function assertSessionRevision(revision: number) {
  if (sessionRevision !== revision) throw new ApiError(401, 'session_changed');
}
// A guest's purchases are reachable only through this browser's session cookie,
// so an active guest extends that session once a day. The request carries no
// creation key: the service can only extend the session it receives, never start
// one. It is optional, and is dropped whenever this browser's account changes.
const renewalKey = 'pamofi.guestSessionRenewedAt', renewalInterval = 86_400_000;
let renewal: AbortController | null = null;
export function cancelRenewal() { renewal?.abort(); renewal = null; }
function markSessionRenewed() { try { localStorage.setItem(renewalKey, String(Date.now())); } catch { /* Renewal is optional. */ } }
function renewGuestSession() {
  if (renewal) return;
  try {
    const age = Date.now() - Number(localStorage.getItem(renewalKey) ?? NaN);
    if (age >= 0 && age < renewalInterval) return;
    // Record the attempt first, so a failing service is still asked only daily.
    localStorage.setItem(renewalKey, String(Date.now()));
  } catch { return; }
  const controller = new AbortController(); renewal = controller;
  const timer = setTimeout(() => controller.abort(), 5_000);
  void api('/api/session', { method: 'POST', signal: controller.signal }).catch(() => undefined).finally(() => {
    clearTimeout(timer);
    if (renewal === controller) renewal = null;
  });
}
async function readProfile(path: string): Promise<CustomerSession | null> {
  const revision = sessionRevision, profile = profileRevision;
  try {
    const value = await api<CustomerSession | undefined>(path);
    assertSessionRevision(revision);
    if (value === undefined) { clearCustomerProfile(); return null; }
    const session = sessionProfile(value);
    if (!session.email && !session.unconfirmedEmail) clearCustomerProfile();
    // A later failed check must not be undone by an earlier successful response.
    if (profile !== profileRevision) { delete session.email; delete session.unconfirmedEmail; }
    rememberUnconfirmedEmail(session.unconfirmedEmail ?? '');
    if (session.guest === true) renewGuestSession();
    return session;
  } catch (error) {
    if (sessionRevision === revision) {
      clearCustomerProfile();
      // Only an account can have a sign-in that has run out.
      if (error instanceof ApiError && error.code === 'onesa_sign_in_required') noteAccount();
    }
    throw error;
  }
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

export async function readCustomerSession(): Promise<CustomerSession> {
  const session = await readProfile('/api/session');
  if (!session) throw Error('invalid_session');
  return session;
}
export async function currentSession(): Promise<string> { return (await readCustomerSession()).customerId; }
let browserSessionCheck: Promise<CustomerSession> | null = null;
export function inspectBrowserSession(): Promise<CustomerSession> {
  if (browserSessionCheck) return browserSessionCheck;
  const request = readCustomerSession().finally(() => { if (browserSessionCheck === request) browserSessionCheck = null; });
  browserSessionCheck = request;
  return request;
}
// A quiet check for optional UI such as the account menu: no session is an
// empty answer rather than an error. Older services still answer 401.
export function peekCustomerSession(): Promise<CustomerSession | null> { return readProfile('/api/session?restore=1'); }
let creating: Promise<CustomerSession> | null = null;
export function ensureCustomerSession(): Promise<CustomerSession> {
  if (creating) return creating;
  const revision = sessionRevision;
  const request = (async () => {
    try { const session = await readCustomerSession(); assertSessionRevision(revision); clearCreationKey(); return session; }
    catch (error) { assertSessionRevision(revision); if (!(error instanceof ApiError) || error.status !== 401 || error.code === 'onesa_sign_in_required') throw error; }
    cancelRenewal();
    const created = validSession(await api<CustomerSession>('/api/session', { method: 'POST', headers: { 'Idempotency-Key': retryKey() } }));
    assertSessionRevision(revision);
    markSessionRenewed();
    const confirmed = await readCustomerSession();
    assertSessionRevision(revision);
    if (confirmed.customerId !== created) throw Error('session_changed');
    clearCreationKey();
    return confirmed;
  })().finally(() => { if (creating === request) creating = null; });
  creating = request;
  return request;
}
export async function ensureSession(): Promise<string> { return (await ensureCustomerSession()).customerId; }

type SessionChange = 'signed_out' | 'recovered';
const channel = (() => { try { return typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('pamofi.session') : null; } catch { return null; } })();
export function clearSessionSecrets() {
  ++sessionRevision; clearCustomerProfile(); creating = null; cancelRenewal();
  try { localStorage.removeItem(renewalKey); } catch { /* Renewal is optional. */ }
  clearAgentCheckout(); forgetBundleEnd(); forgetOpenCashCode();
  browserSessionCheck = null;
  clearNetworkRequest();
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key === storageKey || key === guestKey || key.startsWith('pamofi.orderRetry:') || key.startsWith('pamofi.operation:customer:')) sessionStorage.removeItem(key);
    }
  } catch { /* No stored secrets are available when storage is disabled. */ }
}
/** Whether this phone may hold a customer: an account it knows, or a session it renews. */
export function customerHere(): boolean { try { return accountKnown() || localStorage.getItem(renewalKey) !== null; } catch { return false; } }
export function announceSessionChange(change: SessionChange) { channel?.postMessage(change); }
// Revoke this browser's customer session, clear its private retry records and
// tell other tabs. The caller follows the returned provider logout, if any.
export async function signOutCustomer(): Promise<LogoutResponse> {
  ++sessionRevision; clearCustomerProfile(); browserSessionCheck = null; creating = null; cancelRenewal();
  const result = await api<LogoutResponse>('/api/session', { method: 'DELETE', headers: onesaLogoutHeaders(), redirect: 'error' });
  clearSessionSecrets();
  try { for (const key of Object.keys(sessionStorage)) if (key.startsWith('pamofi.operation:customer:')) sessionStorage.removeItem(key); } catch { /* The server session was revoked; private view is still cleared. */ }
  announceSessionChange('signed_out');
  return result;
}
// The staff workspace's sign-out also ends a signed-in customer account in this
// browser, including one whose sign-in has lapsed. A guest's purchases belong to
// no account, so they stay until the guest removes them.
export async function signOutCustomerAccount(): Promise<{ signedOut: boolean; logout?: LogoutResponse }> {
  try {
    const session = await peekCustomerSession();
    if (!session || session.guest === true) return { signedOut: false };
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    if (error.code !== 'onesa_sign_in_required') return { signedOut: false };
  }
  return { signedOut: true, logout: await signOutCustomer() };
}
export function onSessionChange(listener: (change: SessionChange) => void): () => void {
  const receive = (event: MessageEvent) => {
    if (event.data === 'signed_out' || event.data === 'recovered') { clearSessionSecrets(); listener(event.data); }
  };
  channel?.addEventListener('message', receive);
  return () => channel?.removeEventListener('message', receive);
}

/**
 * A voucher code can open the guest who redeemed it before, and then this browser belongs to
 * another customer. Null when that is still the same one; otherwise everything kept for the
 * one before is dropped first. `named` is who the answer to the code names. An older service
 * names nobody, and then the session is read.
 */
export async function customerAfterVoucher(before: string, named?: string): Promise<CustomerSession | null> {
  const session = named && customerIdPattern.test(named) ? { customerId: named, guest: true } : await readCustomerSession();
  if (session.customerId === before) return null;
  clearSessionSecrets(); markSessionRenewed(); noteGuest(true); announceSessionChange('recovered');
  return session;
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
