import { ApiError, usesNativeCustomerApi } from './api';

import { validAllowanceTerms, type AllowanceTerms, type TimeOnlyAllowance, type MeteredAllowance } from './allowance-contract';
export { allowanceDataLabel, isMetered, isTimeOnly, validAllowanceTerms, validCamelAllowanceTerms } from './allowance-contract';
export type { AllowanceTerms, CamelAllowanceTerms, AllowanceType } from './allowance-contract';

export type Capabilities = {
  allowanceContractVersion?: 2;
  demo: boolean; paymentMode: 'disabled' | 'mock' | 'sandbox' | 'production';
  paymentCheckout: boolean; ecocashCheckout?: boolean; ecocashManual?: boolean; ecocashManualReview?: boolean; vouchers: boolean; receiptPairing: boolean; agentCashPairing?: boolean; cashReceiptRecovery?: boolean;
  invoices?: boolean; invoiceEmail?: boolean; invoiceSms?: boolean;
  staffSales: boolean; paperCashReceipts?: boolean; agentDigitalSales?: boolean; agentCheckoutRecovery?: boolean; deliverySms: boolean; networkAccess: boolean; mobileCookies: boolean; nativeCustomerApiVersion?: number;
};
export type Product = { id: string; price_minor: number; currency: string; validity_seconds: number; /** Read it with `phoneCount`. */ phones?: number } & AllowanceTerms;
export type TimeOnlyProduct = Product & TimeOnlyAllowance;
export type MeteredProduct = Product & MeteredAllowance;
export function validProduct(value: unknown): value is Product {
  if (!value || typeof value !== 'object') return false;
  const product = value as Product;
  return typeof product.id === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(product.id)
    && Number.isSafeInteger(product.price_minor) && product.price_minor > 0
    && typeof product.currency === 'string' && /^[A-Z]{3}$/.test(product.currency)
    && validAllowanceTerms(product) && Number.isSafeInteger(product.validity_seconds) && product.validity_seconds > 0;
}
export type Site = { id: string; name: string };
export type CashEvidence = { method: 'cash' | 'unrecorded'; evidence: 'agent_attestation' | 'unrecorded'; receivedMinor: number | null; currency: string | null; confirmedAt: string | null; confirmedBy: string | null };
export function cashDescription(payment: CashEvidence | undefined, simulation: boolean) {
  return payment?.method === 'cash' && payment.evidence === 'agent_attestation' && payment.receivedMinor !== null && payment.currency
    ? `${simulation ? 'Simulated cash' : 'Cash'} received: ${money(payment.receivedMinor, payment.currency)} · confirmed by agent`
    : 'Cash confirmation was not recorded for this earlier sale.';
}
export type Staff = {
  staffId: string; email: string; displayName: string; status: 'pending' | 'approved' | 'rejected' | 'disabled';
  role: 'admin' | 'agent' | 'support' | null; siteIds: string[]; version: number;
  mfaEnrolled?: boolean; mfaVerified?: boolean; createdAt?: string;
};
export const money = (minor: number, currency = 'USD') => new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(minor / 100);
export const localDate = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
// The app could not read or save its private state. The connection has nothing to do with it.
const storageFaults: Record<string, string> = {
  native_session_storage_unavailable: 'PasoFi could not use the storage on this phone. Close and reopen PasoFi, then try again.',
  native_session_storage_locked: 'PasoFi could not use the storage on this phone. Unlock your phone, then try again.',
};
/** The sentence for a storage fault, or null when something else went wrong. */
export const storageFault = (error: unknown): string | null => error instanceof ApiError ? storageFaults[error.code] ?? null : null;
/** The PasoFi service itself said no, so nothing was done. Without its answer the request may still have worked. */
export const refused = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500 && ![401, 408, 426, 428].includes(error.status) && error.code !== 'request_failed';
export function messageFor(error: unknown, ownText?: string, options: { readOnly?: boolean } = {}) {
  // The step's own sentence knows best what is safe to repeat when no answer came back.
  if (error instanceof ApiError && error.code === 'no_connection') return ownText ?? 'No connection. Check your signal and try again.';
  const fallback = ownText ?? 'This request could not be completed. Try again.';
  if (!(error instanceof ApiError)) return fallback;
  if (error.code === 'session_changed') return 'Your account changed. Close the app and open it again.';
  if (error.code === 'upgrade_required' || error.status === 426) return 'Update PasoFi to access this bundle. Your purchases are safe.';
  if (error.code === 'onesa_sign_in_required') return 'Sign in again to keep this purchase with your PasoFi account.';
  // A wrong sign-in code is answered with 401 too, and signing in again would not help.
  if (error.code === 'invalid_handoff') return 'This sign-in code did not work. Create a new one on your other device.';
  if (error.status === 401) return 'Your sign-in has ended. Sign in again.';
  if (error.status === 403) return 'This account is not allowed to do this. Ask PasoFi.';
  if (error.status === 429) return 'Too many tries. Wait a minute, then try again.';
  const messages: Record<string, string> = {
    invalid_agent_checkout: 'This link is not complete. Ask your agent for it again.',
    agent_checkout_not_found: 'This offer was not found. Ask your agent for a new link.',
    agent_checkout_expired: 'This offer has expired. Ask your agent for a new link.',
    agent_checkout_claimed: 'This offer is already in use. Continue where you started it.',
    agent_checkout_unavailable: 'This offer is not available. Ask your agent.',
    agent_checkout_terms_mismatch: 'This offer has changed. Ask your agent for a new link.',
    agent_checkout_storage_unavailable: 'This device could not save the offer. Allow cookies, then open the link again.',
    agent_checkout_owner_changed: 'You changed the account. Open your agent’s link again.',
    agent_checkout_source_mismatch: 'This order does not match your agent’s offer. Do not pay again; call PasoFi.',
    logout_pending: 'You are not signed out yet. Reconnect, then close the app and open it again.',
    session_retry_expired: 'That unfinished account setup has expired. Try again.',
    ...storageFaults,
    native_customer_disabled: 'Account access is paused for this app. Try again later.',
    credential_contract_conflict: 'Your earlier sign-in is still open. Wait until it ends, then connect again.',
    no_usable_entitlement: 'You have no bundle left that can connect.',
    accounting_review_required: 'PasoFi has to check your last connection first. Ask a PasoFi agent.',
    session_pending_or_active: 'A connection is still open. Refresh, then try again.',
    cookie_not_kept: usesNativeCustomerApi ? 'PasoFi could not use the storage on this phone. Close and reopen the app, then try again. Nothing was paid or redeemed.' : 'This browser did not keep its cookie. Allow cookies for PasoFi, then try again. Nothing was paid or redeemed.',
    version_conflict: 'This has changed meanwhile. Refresh, then check it again.',
    staff_changed: 'This person’s access has changed. Refresh, then check it again.',
    insufficient_inventory: 'There is not enough stock for this sale. Refresh inventory or ask an administrator to allocate stock.',
    out_of_stock: 'This agent has no more of this bundle in stock. Choose another bundle.',
    cash_confirmation_required: 'Confirm that you have received the exact cash, then try again.',
    cash_amount_mismatch: 'The price of this bundle has changed. Refresh, then check the amount.',
    pairing_expired: 'The customer’s code has expired. Ask the customer to show a new one.',
    invalid_pairing: 'That code did not work. Check the code and the site.',
    invalid_voucher: 'This voucher code did not work. Check every letter and number.',
    voucher_unavailable: 'This voucher is expired or replaced. Ask the agent who sold it.',
    quote_still_valid: 'This price is still valid. Check your saved purchase.',
    payment_attempt_exists: 'A payment for this order already exists. Check its status. You were not charged again.',
    payment_in_progress: 'This payment has already started, so it cannot be cancelled. You will not be charged twice.',
    order_not_payable: 'This order cannot be paid. Check its status.',
    pairing_unavailable: 'This code is not valid here, has expired or was already used. Ask the customer to show a new one.',
    refund_payout_pending: 'A refund is still waiting in this shift. Return the cash before you close the shift.',
    refund_payout_not_prepared: 'Reserve the cash for this refund first. Do not return money yet.',
    voucher_refunded: 'This voucher was withdrawn for a refund. Ask the agent who sold it.',
    refund_usage_review_required: 'This bundle may have been used. PasoFi has to check it before a refund.',
    refund_insufficient_cash: 'The open shift has insufficient recorded cash to pay this refund. Check the shift before returning money.',
    refund_already_requested: 'A refund was already requested for this sale. Refresh the refund list.',
    refund_not_approved: 'An administrator must approve this refund before cash is returned.',
    shift_required: 'Open a cash shift for this location and currency before receiving payment.',
    shift_already_open: 'A shift is already open for this location and currency. Refresh shifts to use it.',
    shift_already_closed: 'This shift is already closed. Refresh to see its count.',
    pairing_terms_mismatch: 'This code is for a different bundle or site. Check it again before you take cash.',
    pairing_already_paid: 'The agent already confirmed this sale. Check your receipt; the code can no longer be cancelled.',
    reference_not_found: 'This code was not found. Check every letter and number, or ask the customer to show a new one.',
    cash_selection_required: 'Choose an available bundle before you ask for a code.',
    pairing_required: 'Scan or type the customer’s code first.',
    bundle_unavailable: 'This bundle is no longer sold. Refresh, then choose another one.',
    invalid_phone: 'Check the phone number. It starts with + and the country code.',
    card_not_activated: 'This card isn’t active yet. Pay a PasoFi agent and ask them to scan it, then redeem it again.',
    invalid_or_used: 'This code did not work. Check every letter and number. It may be used already, or too old. Still stuck? Show the card or receipt to a PasoFi agent.',
    voucher_expired: 'This voucher has expired. It had to be started within 30 days.', bundle_expired: 'This bundle has expired. It had to be started within 30 days.',
    voucher_used_up: 'This bundle is used up.',
    voucher_in_account: 'This voucher is in a PasoFi account. Sign in to use it.',
    voucher_signed_in: 'This voucher was used without an account. To get its bundle back, sign out and enter the code again.',
    voucher_window_in_use: 'You already have a bundle or a payment here. Enter this code again when yours is used up.',
    voucher_needs_help: error.newerCode ? 'This code is older. Enter your newest code. It opens all your bundles.' : 'We can bring this bundle back with you. Please call PasoFi on +263 715 092 221.',
    voucher_needs_account: 'Sign up on the phone that paid, then sign in here. Or call PasoFi on +263 715 092 221.',
    voucher_open_limit: 'This code was entered too often today. Try again tomorrow, or call PasoFi on +263 715 092 221.',
    quote_expired: 'This price has expired. Start a new order.',
    time_only_unavailable: 'Unlimited bundles don’t work at this hotspot yet. Use yours at a hotspot that offers Unlimited.',
    time_only_site_unavailable: 'Unlimited bundles aren’t sold at this location yet. Choose a data bundle instead.',
    time_only_ecocash_unsupported: 'EcoCash can’t pay for Unlimited bundles. Choose another payment method or buy from a PasoFi agent.',
    nas_selection_required: 'Choose the PasoFi hotspot you’re at, then connect.',
    nas_control_unavailable: 'This hotspot isn’t ready for sign-in yet. Ask your PasoFi agent for help.',
    network_disabled: 'New connections are paused.',
    voucher_redemption_disabled: 'Voucher redemption is paused. Keep your code and redeem it when service resumes.',
    agent_checkout_closed: 'This offer is closed. Ask your agent for a new link.',
    method_not_qualified: 'This payment method isn’t available for this bundle or location right now. Choose another payment method.',
    payment_pending: 'This payment is still being confirmed. Do not pay again.',
    order_not_expirable: 'This order can no longer be cancelled. Check its status.',
    checkout_expired: 'This card payment has expired. Nothing was charged. Start a new order to buy this bundle.',
    checkout_paused: 'Card payments are paused at the moment. Nothing was charged. Start a new order later or buy from a PasoFi agent.',
    idempotency_conflict: 'This no longer matches your saved request. Put the first details back, then try again.',
    session_already_exists: 'Sign out first, then enter the code again. Bought something here? Sign up first to keep it.',
    invalid_ecocash_code: 'Enter the approval code from your EcoCash message, for example PP261226.1327.P50037.',
    ecocash_code_being_checked: 'We are already checking the code you sent for this order.',
    ecocash_payment_closed: 'This order is closed. If you sent money for it, choose the same bundle again and enter your approval code there.',
    ecocash_code_limit: 'You have used all your tries for this order. Contact PasoFi and keep your EcoCash message ready.',
    ecocash_checks_waiting: 'Three of your EcoCash payments are still being checked. Send this code when one of them is done.',
    ecocash_payments_paused: 'EcoCash payments are paused. Do not send money. Choose another payment method.',
  };
  return messages[error.code] ?? (error.status >= 500 && !options.readOnly ? 'PasoFi did not answer. Check the status before you try again.' : fallback);
}

// Mutation retries survive panel closes/reloads. Requests are scoped by the authenticated owner.
export function mutationIntent(owner: string, operation: string, payload: unknown): string {
  const storage = `pamofi.operation:${owner}:${operation}`;
  const fingerprint = JSON.stringify(payload);
  const previous = sessionStorage.getItem(storage);
  if (previous) {
    const saved = JSON.parse(previous) as { key: string; payload: string };
    if (saved.payload !== fingerprint) throw new ApiError(409, 'idempotency_conflict');
    return saved.key;
  }
  const key = crypto.randomUUID();
  sessionStorage.setItem(storage, JSON.stringify({ key, payload: fingerprint }));
  return key;
}
/** Whether this request is still the saved one. A newer request may have replaced it since. */
export function isSavedMutation(owner: string, operation: string, key: string) {
  try { return (JSON.parse(sessionStorage.getItem(`pamofi.operation:${owner}:${operation}`) ?? 'null') as { key?: string } | null)?.key === key; } catch { return false; }
}
export function finishMutation(owner: string, operation: string) { sessionStorage.removeItem(`pamofi.operation:${owner}:${operation}`); }
export function discardStaffDrafts(preserveStaffId?: string) {
  try { for (const key of Object.keys(sessionStorage)) if (key.startsWith('pamofi.operation:staff:') && (!preserveStaffId || !key.startsWith(`pamofi.operation:staff:${preserveStaffId}:`))) sessionStorage.removeItem(key); } catch { /* Private data remains memory-only if browser storage is disabled. */ }
}

const staffChannel = (() => { try { return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('pamofi.staff-session'); } catch { return null; } })();
export function announceStaffSession(kind: 'signed_in' | 'signed_out', staffId?: string) { staffChannel?.postMessage({ kind, staffId }); }
export function onStaffSessionChange(listener: (kind: 'signed_in' | 'signed_out', staffId?: string) => void) {
  const receive = (event: MessageEvent) => { if (event.data?.kind === 'signed_in' || event.data?.kind === 'signed_out') listener(event.data.kind, typeof event.data.staffId === 'string' ? event.data.staffId : undefined); };
  staffChannel?.addEventListener('message', receive);
  return () => staffChannel?.removeEventListener('message', receive);
}

export { bundleDuration, bundleTerms, phoneCount, phonesAfter, phonesAtOnce } from './bundle-terms.ts';
