import { ApiError } from './api';

import { validAllowanceTerms, type AllowanceTerms, type TimeOnlyAllowance, type MeteredAllowance } from './allowance-contract';
export { allowanceDataLabel, isMetered, isTimeOnly, validAllowanceTerms, validCamelAllowanceTerms } from './allowance-contract';
export type { AllowanceTerms, CamelAllowanceTerms, AllowanceType } from './allowance-contract';

export type Capabilities = {
  allowanceContractVersion?: 2;
  demo: boolean; paymentMode: 'disabled' | 'mock' | 'sandbox' | 'production';
  paymentCheckout: boolean; ecocashCheckout?: boolean; ecocashManual?: boolean; ecocashManualReview?: boolean; vouchers: boolean; receiptPairing: boolean; agentCashPairing?: boolean; cashReceiptRecovery?: boolean;
  invoices?: boolean; invoiceEmail?: boolean; invoiceSms?: boolean; receiptPrinting?: boolean; nativeReceiptPrinting?: boolean; nativeReceiptPrintingAndroid?: boolean;
  staffSales: boolean; paperCashReceipts?: boolean; voucherCards?: boolean; voucherCardPrinting?: boolean; agentDigitalSales?: boolean; agentCheckoutRecovery?: boolean; inventoryAllocation?: boolean; salesLocationStatus?: boolean; deliverySms: boolean; networkAccess: boolean; mobileCookies: boolean;
  routerFleet?: boolean; routerFleetWrite?: boolean; stockReturns?: boolean; cashDay?: boolean;
  /** One purchase can be found by its card number, invoice number or the buyer's email. */
  salesSearch?: boolean;
};
export type Product = { id: string; price_minor: number; currency: string; validity_seconds: number } & AllowanceTerms;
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
export type Site = { id: string; name: string; enabled?: boolean; version?: string; cashSalesApproved?: boolean; kind?: 'physical' | 'online' };
export type CashEvidence = { method: 'cash' | 'unrecorded'; evidence: 'agent_attestation' | 'unrecorded'; receivedMinor: number | null; currency: string | null; confirmedAt: string | null; confirmedBy: string | null };
export function cashDescription(payment: CashEvidence | undefined, simulation: boolean) {
  return payment?.method === 'cash' && payment.evidence === 'agent_attestation' && payment.receivedMinor !== null && payment.currency
    ? `${simulation ? 'Simulated cash' : 'Cash'} received: ${money(payment.receivedMinor, payment.currency)} · confirmed by agent`
    : 'Cash confirmation was not recorded for this earlier sale.';
}
export type Staff = {
  staffId: string; email: string; displayName: string; status: 'pending' | 'approved' | 'rejected' | 'disabled';
  role: 'admin' | 'agent' | 'support' | null; siteIds: string[]; version: number;
  mfaEnrolled?: boolean; mfaVerified?: boolean; managedSignIn?: boolean; createdAt?: string;
  /** Just signed in with password and code, and this sign-in has no device check yet. */
  offerPasskey?: boolean;
};
export const money = (minor: number, currency = 'USD') => new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(minor / 100);
export const localDate = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** Staff pages and receipts keep Zimbabwe’s time on every device, as the day totals do. Customers see their own clock. */
export const staffTimeZone = 'Africa/Harare';
export const staffDate = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: staffTimeZone });
/** The next step after a stop by the sign-in check. `useSignInText` shortens it once nothing at the top asks any more. */
export const confirmFirst = 'Confirm it’s you at the top of this page, then press the button again.';
/** The PasoFi service itself said no, so nothing was done. Without its answer the request may still have worked. */
export const refused = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500 && ![401, 408, 426, 428].includes(error.status) && error.code !== 'request_failed';
export function messageFor(error: unknown, fallback = 'This request could not be completed. Please try again.') {
  if (!(error instanceof ApiError)) return fallback;
  if (error.code === 'upgrade_required' || error.status === 426) return 'Update PasoFi to access this bundle. Your purchases are safe.';
  if (error.code === 'onesa_sign_in_required') return 'Sign in again to keep this purchase with your PasoFi account.';
  // A wrong sign-in code is answered with 401 too, and signing in again would not help.
  if (error.code === 'invalid_handoff') return 'This sign-in code did not work. It may have expired or already been used. Create a new one on your other device.';
  if (error.status === 401) return 'Your session or verification has expired. Sign in again to continue.';
  if (error.status === 403) return 'Your account is not allowed to do this. If it should be, ask PasoFi or your administrator.';
  if (error.status === 429) return 'Too many attempts. Wait a minute before trying again.';
  const messages: Record<string, string> = {
    invalid_agent_checkout: 'This agent checkout link is invalid. Ask your agent for the complete link.',
    agent_checkout_not_found: 'This agent checkout could not be verified. Ask your agent for a new link.',
    agent_checkout_expired: 'This agent checkout link has expired. Ask your agent for a new link.',
    agent_checkout_claimed: 'This agent checkout is already in use. Resume the saved checkout in the account and browser that started it.',
    agent_checkout_unavailable: 'This agent checkout is not available for a new payment. Ask your agent to check its status.',
    agent_checkout_terms_mismatch: 'This offer no longer matches your agent’s checkout. Ask your agent for a new link.',
    agent_checkout_storage_unavailable: 'This device could not save the agent checkout safely. Enable session storage, then reopen the link.',
    agent_checkout_owner_changed: 'The account for this agent checkout changed. Sign in to the intended account and reopen the link.',
    agent_checkout_source_mismatch: 'The order does not match the saved agent checkout. Check the original purchase with support before paying again.',
    staff_mfa_required: confirmFirst,
    staff_code_required: 'Verify your staff sign-in again to manage access.',
    staff_administration_unavailable: 'Staff invitations and access requests are temporarily unavailable.',
    staff_review_conflict: 'This request changed. Refresh access requests before reviewing it again.',
    credential_contract_conflict: 'Your earlier hotspot sign-in was prepared before this update. Keep the original request and wait for its expiry before preparing another connection; do not start a second request.',
    no_usable_entitlement: 'Your account has no bundle eligible for a new hotspot session. Check the remaining data and validity of your bundles.',
    accounting_review_required: 'Your previous connection needs an accounting review. Contact your PasoFi agent before reconnecting.',
    session_pending_or_active: 'A hotspot session is still open. Check its status before starting another connection.',
    cookie_not_kept: 'This browser did not keep the account cookie. Allow cookies for the configured PasoFi service, then retry. No voucher or payment was submitted.',
    version_conflict: 'This record changed while you were reviewing it. Refresh and review the current details.',
    sale_not_recorded: 'No sale was found for this request. New sales are paused. Check sales history before returning any cash.',
    cash_sale_site_unavailable: 'Sales are paused at this location. Return any cash received for this sale to the customer.',
    cash_site_not_accepted: 'This site has not passed live customer-access acceptance. Do not collect cash here until it is approved.',
    cash_sales_not_ready: 'Cash sales are not launched yet. Check the network acceptance and site status before collecting money.',
    sms_delivery_disabled: 'SMS vouchers are switched off. Sell a new voucher or use the customer’s code instead.',
    sms_delivery_unavailable: 'SMS delivery isn’t working right now. Sell a new voucher or use the customer’s code instead.',
    site_unavailable: 'This site is not selling at the moment. Receipts and bundles already paid for still work.',
    staff_changed: 'This staff record changed. Refresh and review the latest details.',
    insufficient_inventory: 'There is not enough stock for this sale. Refresh the stock or ask an administrator for more.',
    out_of_stock: 'This agent has no more of this bundle in stock. Choose another bundle.',
    cash_confirmation_required: 'This unused request needs an explicit confirmation that the exact cash amount was received. Review the customer and amount before issuing a new sale.',
    cash_amount_mismatch: 'The cash confirmation does not match this bundle’s published price and currency. Refresh the catalogue and review the correct amount.',
    pairing_expired: 'The customer’s code has expired. Ask the customer to show a new one.',
    invalid_pairing: 'That code could not be verified. Check the code and the site.',
    invalid_voucher: 'The voucher could not be verified. Check all characters and try again.',
    voucher_unavailable: 'This voucher is expired, replaced, or unavailable. Ask the selling agent to review the receipt.',
    quote_still_valid: 'The quote is still valid. Review its terms or check payment status; no purchase retry details were discarded.',
    payment_attempt_exists: 'A payment attempt already exists for this order. Check its verified status; the saved purchase is preserved and no new charge was started.',
    payment_in_progress: 'This payment has already started, so it cannot be cancelled. Check its verified status; you will not be charged twice.',
    order_not_payable: 'This order cannot begin payment. Check its verified status, or ask the service to close an expired unused quote.',
    pairing_unavailable: 'This code is not valid here, has expired or was already used. Ask the customer to show a new one.',
    refund_payout_pending: 'A cash refund is reserved against this shift. Complete its cash return before closing the shift.',
    refund_payout_not_prepared: 'Reserve the approved refund against an open cash shift before returning money.',
    voucher_refunded: 'This sale has been withdrawn for a refund. Check the receipt and refund status with the agent.',
    refund_usage_review_required: 'This bundle has usage or unresolved network activity. Its refund needs an accounting review; no automatic refund was approved.',
    refund_insufficient_cash: 'The open shift does not hold enough cash for this refund. Check the shift before returning money.',
    refund_already_requested: 'A refund request already exists for this sale. Refresh the refund list to review it.',
    refund_not_approved: 'An administrator must approve this refund before cash is returned.',
    shift_required: 'Open a cash shift for this site and currency before you take cash.',
    shift_already_open: 'A shift is already open for this site and currency. Refresh shifts to use it.',
    shift_already_closed: 'This shift is already closed. Refresh its recorded count before taking further action.',
    pairing_terms_mismatch: 'This code is for a different bundle or site. Check it again before you take cash.',
    pairing_already_paid: 'The agent already confirmed this sale. Check your receipt; the code can no longer be cancelled.',
    reference_not_found: 'This code was not found. Check every letter and number, or ask the customer to show a new one.',
    cash_selection_required: 'Choose an available bundle before you ask for a code.',
    pairing_required: 'Scan or type the customer’s code first.',
    bundle_unavailable: 'This bundle version is unavailable. Refresh the published catalogue before choosing another.',
    invalid_phone: 'Check the customer phone number and use the supported international format.',
    card_not_activated: 'This card isn’t active yet. Pay a PasoFi agent and ask them to scan it, then redeem it again.',
    card_not_found: 'This card wasn’t recognised. Scan it again or enter the voucher code printed on it.',
    card_already_sold: 'This card is already activated. Don’t take payment for it again.',
    card_void: 'This card was cancelled. Don’t sell it; use another card.',
    card_other_agent: 'This card was printed for another agent. Use a card from your own sheet.',
    card_bundle_mismatch: 'This card is for a different bundle. Scan the card again.',
    card_agent_not_eligible: 'Choose an approved agent, or print the sheet for any agent.',
    invalid_card_batch: 'Choose a bundle, between 1 and 500 cards, and a reason of at least 10 characters.',
    invalid_card_void: 'Give a reason of at least 10 characters.',
    invalid_card: 'Enter the 16-character code printed on the card.',
    invalid_or_used: 'This code did not work. Check every letter and number. It may already be used, or too old to start. A used code’s bundle is on the phone, browser or account that used it. Still stuck? Show the card or receipt to a PasoFi agent.',
    voucher_expired: 'This voucher has expired. It had to be started within 30 days.', bundle_expired: 'This bundle has expired. It had to be started within 30 days.',
    voucher_used_up: 'This bundle is used up.',
    voucher_in_account: 'This voucher is in a PasoFi account. Sign in to use it.',
    voucher_signed_in: 'This voucher was used without an account. To get its bundle back, sign out and enter the code again.',
    voucher_window_in_use: 'You already have a bundle or a payment here, so nothing was changed. Enter this code again when yours is used up.',
    voucher_needs_help: 'We can bring this bundle back with you. Please call PasoFi on +263 715 092 221.',
    voucher_open_limit: 'This code was entered too often today. Try again tomorrow, or call PasoFi on +263 715 092 221.',
    quote_expired: 'This price quote has expired. Review a new order before paying.',
    time_only_unavailable: 'Unlimited bundles aren’t available at this hotspot yet. Any Unlimited bundle you already have is safe; use it at a hotspot that offers Unlimited.',
    time_only_site_unavailable: 'Unlimited bundles aren’t sold at this location yet. Choose a data bundle instead.',
    time_only_ecocash_unsupported: 'EcoCash can’t pay for Unlimited bundles. Choose another payment method or buy from a PasoFi agent.',
    nas_selection_required: 'Choose the PasoFi hotspot you’re at, then connect.',
    nas_control_unavailable: 'This hotspot isn’t ready for sign-in yet. Ask your PasoFi agent for help.',
    network_disabled: 'New hotspot connections are paused. You can still check or disconnect a current connection.',
    voucher_redemption_disabled: 'Voucher redemption is paused. Keep your code and redeem it when service resumes.',
    agent_checkout_closed: 'This agent checkout is closed. Ask your agent for a new link.',
    method_not_qualified: 'This payment method isn’t available for this bundle or location right now. Choose another payment method.',
    payment_pending: 'A payment for this order is still being confirmed. Check its verified status before paying again.',
    order_not_expirable: 'This order can no longer be cancelled. Check its verified payment status.',
    checkout_expired: 'This card payment has expired. Nothing was charged. Start a new order to buy this bundle.',
    checkout_paused: 'Card payments are paused at the moment. Nothing was charged. Start a new order later or buy from a PasoFi agent.',
    bundle_version_immutable: 'This version ID is already used. Choose another one.',
    site_name_taken: 'There is already a site with this name. Choose another name.',
    idempotency_conflict: 'This retry no longer matches the original request. Restore the original details before retrying.',
    session_already_exists: 'Sign out first, then enter the code again. If you bought something here without signing in, choose Sign up or sign in under Account to keep it.',
    invalid_ecocash_code: 'Enter the approval code from your EcoCash message, for example PP261226.1327.P50037.',
    ecocash_code_being_checked: 'We are already checking the code you sent for this order.',
    ecocash_payment_closed: 'This order is closed. If you sent money for it, choose the same bundle again and enter your approval code there.',
    ecocash_code_limit: 'You have used all your tries for this order. Contact PasoFi and keep your EcoCash message ready.',
    ecocash_checks_waiting: 'Three of your EcoCash payments are still being checked. Send this code when one of them is done.',
    ecocash_payments_paused: 'EcoCash payments are paused. Do not send money. Choose another payment method.',
    ecocash_payment_not_found: 'This payment was not found. Refresh the list.',
    ecocash_code_used: 'This approval code has already paid for another bundle. Do not confirm it again.',
    ecocash_code_changed: 'The customer has sent a different code since you opened this. Check the new code.',
    ecocash_amount_too_low: 'The amount is less than the price. Do not confirm it; choose “Not found” and then “The amount is less than the price”.',
    ecocash_payment_already_checked: 'Someone has already checked this payment. Refresh the list.',
    ecocash_payment_not_confirmed: 'Only a confirmed payment can be reversed.',
    ecocash_payment_already_reversed: 'This payment has already been reversed.',
    invalid_ecocash_decision: 'Check the amount and the reason, then try again.',
  };
  return messages[error.code] ?? (error.status >= 500 ? 'The service is temporarily unavailable. A request may still have completed; check its status before retrying.' : fallback);
}

/** For a question that changes nothing, such as a search. After a failure there is nothing to check first, only to ask again. */
export function askAgainMessage(error: unknown, again: string) {
  if (!(error instanceof ApiError)) return `No answer. Check your connection, then ${again}.`;
  if (error.status === 428) return `Verify your staff sign-in, then ${again}.`;
  if (error.status >= 500) return `PasoFi can’t answer right now. Wait a minute, then ${again}.`;
  return messageFor(error, `That did not work. Wait a minute, then ${again}.`);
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
/** Saves a request again under the key it was first sent with, so sending it twice stays one request. */
export function keepMutation(owner: string, operation: string, key: string, payload: unknown) {
  sessionStorage.setItem(`pamofi.operation:${owner}:${operation}`, JSON.stringify({ key, payload: JSON.stringify(payload) }));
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

export function cashListUrl(path: string, active: boolean, before: string | null) {
  const query = new URLSearchParams();
  if (active) query.set('active', 'true');
  if (before) query.set('before', before);
  return query.size ? `${path}?${query}` : path;
}

export { bundleDuration, bundleTerms } from './bundle-terms.ts';
