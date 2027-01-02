import { normalizePrintedVoucher as normalizeVoucherCode, voucherCharacters } from './printed-voucher';
import AllowanceUpgrade from './AllowanceUpgrade';
import { planName } from './planName';
import { allowanceDataLabel, isTimeOnly, validProduct, type AllowanceTerms, type CamelAllowanceTerms } from './business';
import { agentCheckoutChanged, bindAgentCheckout, clearAgentCheckout, matchingAgentSource, readAgentCheckout, sameAgentCheckout, sameAgentSource, validAgentCheckout, validAgentPreview, validAgentQuote, type AgentCheckoutEntry, type AgentCheckoutIntent, type AgentCheckoutPreview, type AgentCheckoutQuote, type AgentCheckoutSource } from './agent-checkout';
import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { cashCodeUrl } from './cash-code';
import { api, apiRead, ApiError, hotspotPortal, readPatiently } from './api';
import { useKeepAsking } from './keep-asking';
import { accountKnown, customerAfterVoucher, inspectBrowserSession, readCustomerSession, ensureCustomerSession, clearSessionSecrets, guestWasHere, noteGuest, onCustomerProfileCleared, signOutCustomer, type CustomerSession, type CustomerSessionStatus } from './session';
import { forgetCashCode, forgetOpenCashCode, noteOpenCashCode, openCashCode } from './purchase-notes';
import type { PaidWaiting } from './paid-waiting';
import ReadyBundle from './ReadyBundle';
import { type Capabilities, type Product, type Site, type CashEvidence, bundleTerms, cashDescription, finishMutation, isSavedMutation, keepMutation, localDate, messageFor, money, mutationIntent, phoneCount, phonesAfter, phonesAtOnce, refused, bundleDuration } from './business';
import { AccountSafety } from './AccountClosure';
import ConfirmEmail from './ConfirmEmail';
import NetworkAccess, { automaticReconnectWaitMs, useConfirmedHotspot, type ConnectRequest } from './NetworkAccess';
import { useThisPhone } from './this-phone';
import ReturnCode from './ReturnCode';
import { codeEnds, returnCodeOf, unfinished } from './return-code';
import { PolicyNotice } from './Policies';
import { InvoiceDeliveryFields, InvoiceDownload, InvoiceHistory } from './InvoiceActions';
import { type InvoiceDelivery, invoiceIdPattern, invoiceDeliveryError, invoiceDeliveryPayload } from './invoice-delivery';
import { noteVoucherRedeemed } from './bundle-end';
import LiveUsage, { useLiveUsage, dataAmount, type UsageSnapshot } from './LiveUsage';
import CustomerActivity from './CustomerActivity';
import { PurchaseContextNotice, usePurchaseContext, validPurchaseContext, type PurchaseContext } from './purchase-context';
import StripeCheckout,{type StripePayment} from './StripeCheckout';
import PaymentChoices, { type CardWallets, type Wallet } from './PaymentChoices';
import { useDeviceWallet } from './device-wallet';
import { endsIn, hasEnded } from './page-clock';
import EcoCashPay from './EcoCashPay';
import { pendingEcoCashOrder, pendingEcoCashText, validEcoCashManual, withEcoCashManual, type EcoCashManualPayment } from './ecocash-manual';
import WhatsAppLink from './WhatsAppLink';
import { cardFormUnavailableMessage, prepareStripeForm, stripeFormReachable } from './stripe-reachability';
import OnesaCustomerSignIn from './OnesaCustomerSignIn';
import StaffEntry from './StaffEntry';
import { captiveBrowser, windowMayFilm, type ReconnectRequest } from './reconnect';
import { askRouter, routerStatusPage } from './router-reachability';
import { hotspotNow, iphoneSignInWindow, readHotspotHint, reconnectLink } from './hotspot-hint';
import { followOnesaLogout, type LogoutResponse } from './onesa-browser-logout';
import { signOutStaffIfSignedIn, StaffRequestOpenError } from './staff-sign-out';
import './customer-premium.css';
import './customer-voucher.css';
import VoucherForm from './VoucherForm';
import PhonesOnBundle from './PhonesOnBundle';
import { sharedPhones } from './usage-contract';
import SuccessMark, { FailureMark } from './SuccessMark';

const voucherFormatMessage = 'Enter the 16 characters on your voucher. Codes never use I, O, 0 or 1.';
const voucherRedeemed = 'Voucher redeemed. Its time starts when you first connect.';
// The same code once more, where it was added. Above a bundle that has nothing left the screen says that instead.
const addedHere = 'You already added this voucher on this phone.', addedToAccount = 'This voucher was already redeemed into your account.';
const confirmedForMs = 60_000, paidAgainMs = 5_000;

type Entitlement = { id: string; bundle_id: string; consumed_bytes: string; validity_seconds: number; purchased_at?: string; activated_at: string | null; revoked_at: string | null; start_by: string; /** The voucher code of an unfinished bundle. Absent without one, and from an older service. */ returnCode?: string; /** How many phones may use it at once, once the service says so. */ phones?: number } & AllowanceTerms;
type CashPairingDetails = { bundleId: string; siteId?: string }; // Site is present only on saved legacy requests.
type CashPairingQuote = Pick<AgentCheckoutQuote, 'bundleId' | 'priceMinor' | 'currency' | 'validitySeconds' | 'phones'> & CamelAllowanceTerms & { siteId: string | null; siteName: string | null };
type Pairing = { id: string; code: string; expiresAt: string; status?: string; quote?: CashPairingQuote | null };
// A cash code works for five minutes and an agent's payment link for fifteen.
// Both are counted from when they arrived; the server's status ends them earlier.
const pairingLifetimeMs = 5 * 60_000, agentOfferLifetimeMs = 15 * 60_000;
type Receipt = { sale: { id: string; siteName: string; bundleId: string; priceMinor: number; currency: string; validitySeconds: number; startBy: string; simulation: boolean; phones?: number; payment?: CashEvidence } & CamelAllowanceTerms; voucher: { id: string; code: string; state: string } };
type Order = { id: string; bundle_id: string; price_minor: number; currency: string; status: string; quote_expires_at: string; agentCheckout?: AgentCheckoutSource | null };
// payerMsisdn is the customer's own EcoCash number, kept only in this tab's
// retry record until the checkout settles. The PIN is never collected here.
type PurchaseDetails = { bundleId: string; siteId: string; methodCode: string; payerMsisdn?: string; invoiceDelivery?: InvoiceDelivery; agentCheckout?: AgentCheckoutIntent; agentQuote?: AgentCheckoutQuote };
type EcoCashPayment = { provider: 'ecocash'; payerHint: string; awaitingApproval: boolean };
const ecocashNumber = (value: string) => /^(?:\+?263|0)?7[0-9]{8}$/.test(value.replace(/[\s-]/g, ''));
type PaymentMethod = { code: string; name: string; currency: string; minMinor: number; maxMinor: number };
// The answer belongs to one site and bundle. Until it arrives the methods are still
// being checked, so the page never says that none exist before the server has said so.
type MethodsAnswer = { key: string; methods: PaymentMethod[]; wallets?: CardWallets; unavailable: string; failed: boolean };
type PaymentMethods = { enabled: boolean; methods: PaymentMethod[]; manualMethods?: PaymentMethod[]; cardWallets?: CardWallets; unavailableReason?: string | null; minimumMinor?: number; maximumMinor?: number; currency?: string };
function paymentUnavailableMessage(value: PaymentMethods) {
  const validCurrency = typeof value.currency === 'string' && /^[A-Z]{3}$/.test(value.currency);
  if (value.unavailableReason === 'amount_below_minimum' && validCurrency && Number.isSafeInteger(value.minimumMinor) && value.minimumMinor! > 0) return `Online payments start at ${money(value.minimumMinor!, value.currency)}.`;
  if (value.unavailableReason === 'amount_above_maximum' && validCurrency && Number.isSafeInteger(value.maximumMinor) && value.maximumMinor! > 0) return `This bundle exceeds the online payment limit of ${money(value.maximumMinor!, value.currency)}.`;
  if (value.unavailableReason === 'currency_not_supported') return 'No online payment method supports this bundle’s currency.';
  if (value.unavailableReason === 'site_not_qualified') return 'Online payments are unavailable for this bundle right now.';
  return 'No online payment method is currently available for this bundle.';
}
type PaymentStatus = { order: Order; attempts: { id: string; state: string; failureCode?: string | null }[]; entitlementId: string | null; simulation: boolean; fulfillmentState: 'unconfirmed' | 'fulfilled' | 'reversed' | 'pending_review'; entitlementRevokedAt: string | null; safeToRequote?: boolean; ecocashManual?: EcoCashManualPayment | null };
type PendingOrder = Order & { created_at?: string; ecocash_manual_state?: string };
// Once a payment may have been made, its status is read automatically: quickly at
// first, then less often, and never for longer than an unattended page needs.
const paymentWatchMs = 15 * 60_000, paymentWatchFastMs = 2 * 60_000, paymentWatchSlowMs = 20_000, paymentReadsBeforeNotice = 3;
// A person checks an EcoCash code, so its page keeps looking for longer.
const codeCheckWatchMs = 2 * 60 * 60_000;
// 'submitted' is only claimed once a payment was sent. A reopened order, or a
// payment whose reply was lost, is checked the same way without that claim.
// `since` starts again when the customer comes back; `sentAt` stays the moment of the payment.
type PaymentWatch = { orderId: string; since: number; sentAt: number; kind: 'submitted' | 'uncertain' | 'restored' };
// Until a payment that was sent is decided, the page offers neither to pay it again nor to cancel it.
// One that may never have left this phone is given less time. The service refuses a second payment either way.
const sentDecidesMs = { submitted: paymentWatchMs, uncertain: 3 * 60_000 };
const paymentNotStartedMessage = 'The payment did not go through. Nothing was charged. Try again, or cancel this checkout.';
const bundleBack = 'Your bundle is back.';
const dayOf = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) : '';
// Refusals of a new order. An order that already exists is returned instead.
const orderRefusals = ['bundle_unavailable', 'site_or_bundle_unavailable', 'time_only_unavailable', 'time_only_site_unavailable', 'agent_checkout_not_found', 'agent_checkout_claimed', 'agent_checkout_expired', 'agent_checkout_unavailable', 'agent_checkout_terms_mismatch'];
const checkoutBlockedBy = (value: PaymentStatus | null) => !!value && (paymentIsSettled(value) || value.fulfillmentState !== 'unconfirmed');
function paymentIsSettled(value: PaymentStatus) {
  return value.safeToRequote === true || ['fulfilled', 'reversed'].includes(value.fulfillmentState)
    || (value.fulfillmentState === 'unconfirmed' && value.attempts.length > 0
      && value.attempts.every(attempt => ['failed', 'reversed'].includes(attempt.state)));
}
/** Usage in a browser that holds no bundle: the router's own page shows it for the phone, whoever bought it. */
function ThisPhonesBundle() {
  const [shown, setShown] = useState(false);
  // Away from PasoFi Wi-Fi that address leads to a certificate warning, so the router is asked first.
  // Where the browser may not ask, only a phone that a router's page led here before sees the link.
  useEffect(() => { let here = true; void askRouter().then(reach => { if (here && (reach === 'yes' || reach === 'perhaps' && readHotspotHint())) setShown(true); }); return () => { here = false; }; }, []);
  return shown ? <p className="customer-follow-usage">On PasoFi Wi-Fi? <a href={routerStatusPage}>See this phone’s bundle</a></p> : null;
}
// Plan names read like the bundle cards: "three-week-v1" shows as THREE WEEK.
export type CustomerTab = 'access' | 'wifi' | 'history' | 'voucher' | 'receipt' | 'purchase' | 'recovery';
type CustomerIcon = 'data' | 'voucher' | 'wifi' | 'history' | 'shield' | 'receipt' | 'user' | 'arrow' | 'back' | 'help' | 'document';
function CustomerGlyph({ name }: { name: CustomerIcon }) {
  const paths: Record<CustomerIcon, string> = {
    data: 'M12 3v18M3 12h18',
    voucher: 'M4 5h16v5a2 2 0 0 0 0 4v5H4v-5a2 2 0 0 0 0-4V5Zm8 0v3m0 3v2m0 3v3',
    wifi: 'M3 8a15 15 0 0 1 18 0M6 12a10 10 0 0 1 12 0m-9 4a5 5 0 0 1 6 0m-3 4h.01',
    history: 'M4 10a8 8 0 1 1 1 8M4 4v6h6m2-3v5l3 2',
    shield: 'm12 3 8 3v5c0 5-5 8-8 10-3-2-8-5-8-10V6l8-3Zm-4 9 3 3 5-6',
    receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2V3Zm3 5h6m-6 4h6',
    user: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2a8 8 0 0 1 16 0v2',
    arrow: 'M5 12h14m-6-6 6 6-6 6',
    back: 'M19 12H5m6-6-6 6 6 6',
    help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-2.6-11.4a2.6 2.6 0 1 1 3.7 2.4c-.7.3-1.1.9-1.1 1.6v.6m0 3h.01',
    document: 'M7 3h7l4 4v14H7V3Zm7 0v4h4m-8 5h5m-5 4h5',
  };
  return <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
function withUsage(item: Entitlement, snapshot: UsageSnapshot | null): Entitlement {
  const update = snapshot?.entitlementUpdates.find(value => value.id === item.id);
  // Counters and first activation/revocation are monotonic. A slow history read
  // must not roll back a newer usage snapshot (or vice versa).
  return update ? { ...item, consumed_bytes: BigInt(update.consumed_bytes) > BigInt(item.consumed_bytes) ? update.consumed_bytes : item.consumed_bytes, activated_at: item.activated_at ?? update.activated_at, revoked_at: item.revoked_at ?? update.revoked_at } : item;
}
/** Bundles that still count: the running one and those after it. */
const bundlesIn = ({ totals, timeOnly }: UsageSnapshot) => totals.bundleCount + (timeOnly?.active.length ?? 0) + (timeOnly?.queued.length ?? 0);
/** The bundles that the balance counts and this list does not show, as "1 of 3". Empty when it shows them all. */
function unlisted(list: Entitlement[], { asOf, totals, timeOnly }: UsageSnapshot) {
  const at = Date.parse(asOf), timed = [...timeOnly?.active ?? [], ...timeOnly?.queued ?? []];
  const current = (item: Entitlement) => !item.revoked_at && (item.activated_at ? Date.parse(item.activated_at) + item.validity_seconds * 1000 : Date.parse(item.start_by)) > at;
  const count = Math.max(0, totals.bundleCount - list.filter(item => !isTimeOnly(item) && current(item)).length) + timed.filter(({ id }) => !list.some(item => item.id === id)).length;
  return count ? `${count} of ${totals.bundleCount + timed.length}` : '';
}
// The service refused the request itself, so no code exists that an agent could take money for.
const codeUnanswered = 'We could not get your code. Do not pay yet. Check your connection and try again.';
const codeCheckMissed = 'Connection lost. Your code is still valid.';
const paidBundleReady = 'Payment received. Your bundle is ready.', paymentAdded = 'Payment received. Your bundle’s time starts when you first connect.';
const paidBundleWaiting = 'Your payment has arrived. Your bundle will follow. Do not pay again.';
const codeNeverIssued = (error: unknown) => error instanceof ApiError && ((error.status === 409 && ['site_or_bundle_unavailable', 'time_only_unavailable', 'time_only_site_unavailable'].includes(error.code)) || (error.status === 400 && error.code === 'cash_selection_required'));
// Answered before the service looks for a saved request, so an earlier one may still have a code.
const cashClosed = (error: unknown) => error instanceof ApiError && ['cash_sales_not_ready', 'cash_site_not_accepted'].includes(error.code);

// Opening a page only reads, so there is no earlier request to check, and it reads again by itself.
const openingUnanswered = 'PasoFi could not be reached. Trying again…';
/** For a guest whose session has ended: they have no login, and their bundle is where they paid last. */
const guestEndedText = 'This window no longer shows your bundle. Use the phone or browser where you last paid, or sign in.';
/** The guest who was here has an account now, made on another phone with the same code. It says no more than this page knows. */
const inAccount = (bundle: boolean, online: boolean) => `${bundle ? 'This bundle' : 'What you had here'} is now in an account.${online ? ' This phone stays online.' : ''} Sign in to see it here.`;

export default function CustomerAccess({ close, capabilities, selectedBundle = null, requestedBundleId = null, initialTab = 'access', printedVoucher, onSessionStatus, onAccountDeleted, onNavigate, onBuyData, onStaff, staffEntryDue, reconnect = null, onReconnectHandled, startConnect = false, onStartConnect, paidWaiting: readyBundle = null, severalPhones = false }: { /** Bundles for several phones at once are on sale. */ severalPhones?: boolean; paidWaiting?: PaidWaiting | null; onStaff?: (button: HTMLButtonElement) => void; staffEntryDue?: boolean; close: () => void; capabilities: Capabilities; selectedBundle?: Product | null; requestedBundleId?: string | null; initialTab?: CustomerTab; printedVoucher?: { code: string } | null; onSessionStatus: (status: CustomerSessionStatus) => void; onAccountDeleted?: (logout: LogoutResponse) => void; onNavigate?: (tab: CustomerTab, bundleId?: string) => void; onBuyData?: () => void; reconnect?: ReconnectRequest | null; onReconnectHandled?: () => void; startConnect?: boolean; onStartConnect?: () => void }) {
  const [upgradeRequired, setUpgradeRequired] = useState(false);
  // A hotspot the phone has just joined, shown by name before a one-tap connection uses it.
  const [safariLink, setSafariLink] = useState<'idle' | 'copied' | 'manual'>('idle');
  /** Whether this answer says that the guest's session has ended. What is left of it here could only fail again, so it goes. */
  function endGuest(error: unknown) {
    if (!guestHere.current || !(error instanceof ApiError) || error.status !== 401 || error.code !== 'not_authenticated') return false;
    invalidateAccount(); return true;
  }
  function customerMessage(error: unknown, fallback?: string) {
    // The page says where that bundle is. "Sign in again" is for somebody who has signed in before.
    if (movedText.current && error instanceof ApiError && error.code === 'onesa_sign_in_required') return '';
    if (error instanceof ApiError && (error.status === 426 || error.code === 'upgrade_required')) setUpgradeRequired(true);
    return endGuest(error) ? guestEndedText : messageFor(error, fallback);
  }
  const [tab, setTab] = useState<CustomerTab>(selectedBundle ? capabilities.staffSales && capabilities.receiptPairing ? 'receipt' : 'purchase' : initialTab), [owner, setOwner] = useState<string | null>(null);
  // Why nobody knows yet who is here. The page says so and keeps asking; until then it claims neither that somebody is signed in nor that nobody is.
  const [unanswered, setUnanswered] = useState('');
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [problem, setProblem] = useState(''), [now, setNow] = useState(Date.now());
  // A message that reports a failure is shown as one, never in the success colour.
  const showProblem = (text: string) => { setFailure(last => last.text ? { ...last, text: '' } : last); setProblem(text); setMessage(text); };
  const [success, setSuccess] = useState('');
  const showSuccess = (text: string) => { setSuccess(text); setMessage(text); };
  // The voucher was certainly not redeemed. Counted, so that the same answer to a second try is shown again.
  const [failure, setFailure] = useState({ text: '', times: 0 });
  const showFailure = (text: string) => { showProblem(text); setFailure(last => ({ text, times: last.times + 1 })); };
  const [memberSignInRequired, setMemberSignInRequired] = useState(false);
  // What this page had of a guest when their session ended, and what it says once it knows that an account holds it now.
  const atHand = useRef({ bundle: false, online: false }), movedText = useRef(''), [askingWhere, setAskingWhere] = useState(false);
  const [guestSession, setGuestSession] = useState(false), guestHere = useRef(false);
  const [memberEmail, setMemberEmail] = useState<string | null>(null), [unconfirmedEmail, setUnconfirmedEmail] = useState<string | null>(null);
  const [savedCheckout, setSavedCheckout] = useState(false), [savedCashReference, setSavedCashReference] = useState(false);
  const [access, setAccess] = useState<Entitlement[]>([]), [nextOffset, setNextOffset] = useState<number | null>(null);
  const [connect, setConnect] = useState<ConnectRequest | null>(null);
  const [voucherCode, setVoucherCode] = useState(''), [pairing, setPairing] = useState<(Pairing & { openUntil: number }) | null>(null), [pairingState, setPairingState] = useState(''), [receipt, setReceipt] = useState<Receipt | null>(null), [paidNow, setPaidNow] = useState(false), [cardReady, setCardReady] = useState(false);
  useEffect(() => { if (printedVoucher && initialTab === 'voucher') setVoucherCode(printedVoucher.code); }, [printedVoucher, initialTab]);
  useEffect(() => { if (tab !== 'voucher' && initialTab !== 'voucher') setVoucherCode(''); }, [tab, initialTab]);
  const [products, setProducts] = useState<Product[]>([]), [selection, setBundleId] = useState(selectedBundle?.id ?? requestedBundleId ?? ''), [siteId, setSiteId] = useState('');
  const [publicPurchaseContext, setPublicPurchaseContext] = useState<PurchaseContext | null>(null);
  const [referencePending, setReferencePending] = useState(false);
  // The bundle a saved cash code was made for. The customer may since have picked another
  // one: their pick stays on screen, and that code is cancelled when they ask for a new one.
  const [codeBundleId, setCodeBundleId] = useState('');
  const replacingCode = referencePending && !!codeBundleId && codeBundleId !== selection;
  const agentPurchaseAvailable = capabilities.staffSales && capabilities.receiptPairing;
  const agentCashPairingAvailable = agentPurchaseAvailable && capabilities.agentCashPairing === true;
  const savedPairing = (referencePending || savedCashReference) && !replacingCode;
  const onlineCheckout = tab === 'purchase';
  const showPurchaseOptions = !upgradeRequired && (onlineCheckout || (tab === 'receipt' && (agentPurchaseAvailable || savedPairing)));
  const [bundleListUnavailable, setBundleListUnavailable] = useState(false);
  const pairingRevision = useRef(0);
  const [methodsAnswer, setMethodsAnswer] = useState<MethodsAnswer | null>(null), [methodCode, setMethodCode] = useState(''), [cardWallet, setCardWallet] = useState<Wallet | null>(null);
  const [methodsAttempt, setMethodsAttempt] = useState(0);
  const [order, setOrder] = useState<Order | null>(null), [payment, setPayment] = useState<PaymentStatus | null>(null), [redirectUrl, setRedirectUrl] = useState('');
  const [checkoutPending, setCheckoutPending] = useState(false);
  const [paymentWatch, setPaymentWatch] = useState<PaymentWatch | null>(null);
  const watching = useRef(false), lastWatched = useRef(0);
  const paymentReads = useRef({ sent: 0, applied: 0 }), [failedReads, setFailedReads] = useState(0);
  const [ecocashManual, setEcocashManual] = useState<EcoCashManualPayment | null>(null), [pendingEcoCash, setPendingEcoCash] = useState<PendingOrder | null>(null);
  // The customer's EcoCash step replaces the general payment text while it is open.
  const codeSent = !!ecocashManual && ['to_check', 'not_found', 'confirmed'].includes(ecocashManual.state);
  const watchKind = order && paymentWatch?.orderId === order.id && !checkoutBlockedBy(payment) ? paymentWatch.kind : null;
  const awaitingPayment = !!watchKind && !!paymentWatch && now - paymentWatch.since < (codeSent ? codeCheckWatchMs : paymentWatchMs);
  function watchPayment(orderId: string, kind: PaymentWatch['kind'], sentAt = Date.now()) { lastWatched.current = Date.now(); setFailedReads(0); setPaymentWatch({ orderId, since: Date.now(), sentAt, kind }); }
  /** A card payment was sent from this tab. Noted, so that a reload does not offer to pay or cancel it. */
  function cardPaymentSent(orderId: string, kind: 'submitted' | 'uncertain') {
    watchPayment(orderId, kind);
    try { sessionStorage.setItem(`pamofi.operation:customer:${ownerRef.current}:payment-sent`, JSON.stringify({ orderId, kind, at: Date.now() })); } catch { /* A reload then asks the service alone. */ }
  }
  /** It is decided, or never began. */
  function forgetSentPayment() { if (ownerRef.current) finishMutation(`customer:${ownerRef.current}`, 'payment-sent'); }
  function sentCardPayment(id: string, orderId: string): { kind: 'submitted' | 'uncertain'; at: number } | null {
    try {
      const note = JSON.parse(sessionStorage.getItem(`pamofi.operation:customer:${id}:payment-sent`) ?? 'null') as { orderId?: unknown; kind?: unknown; at?: unknown } | null;
      const kind = note?.kind === 'submitted' || note?.kind === 'uncertain' ? note.kind : null, at = Number(note?.at);
      return kind && note?.orderId === orderId && Math.abs(Date.now() - at) < sentDecidesMs[kind] ? { kind, at } : null;
    } catch { return null; }
  }
  const [agentEntry, setAgentEntry] = useState<AgentCheckoutEntry | null>(readAgentCheckout);
  const [agentPreview, setAgentPreview] = useState<AgentCheckoutPreview & { openUntil: number } | null>(null), [agentPreviewLoading, setAgentPreviewLoading] = useState(false), [agentPreviewError, setAgentPreviewError] = useState(''), [agentPreviewAttempt, setAgentPreviewAttempt] = useState(0);
  const [savedPurchase, setSavedPurchase] = useState<PurchaseDetails | null>(null);
  // An online checkout keeps its own bundle until it is finished or cancelled. It never decides what a cash code is for.
  const bundleId = tab === 'receipt' ? selection : order?.bundle_id ?? savedPurchase?.bundleId ?? selection;
  const purchaseDetails = useRef<PurchaseDetails | null>(null), orderRecord = useRef<Order | null>(null);
  const agentIntent = agentEntry && 'intent' in agentEntry ? agentEntry.intent : null;
  const agentMode = !!agentEntry || !!savedPurchase?.agentCheckout || !!order?.agentCheckout;
  const agentQuote = savedPurchase?.agentQuote ?? (agentIntent?.id === agentPreview?.checkout.id ? agentPreview?.checkout.quote : null);
  const agentReady = !!agentIntent && !!agentPreview?.available && agentPreview.checkout.status === 'unclaimed' && agentPreview.checkout.id === agentIntent.id && !hasEnded(agentPreview.openUntil);

  const [stripePayment,setStripePayment]=useState<StripePayment|null>(null);
  const [payerMsisdn, setPayerMsisdn] = useState(''), [ecocashPayment, setEcocashPayment] = useState<EcoCashPayment | null>(null);
  const [invoiceDelivery, setInvoiceDelivery] = useState<InvoiceDelivery>({ channel: 'download' });
  const [loadedCatalogue, setLoadedCatalogue] = useState<'online' | 'cash' | null>(null), [catalogueLoading, setCatalogueLoading] = useState(true), [catalogueError, setCatalogueError] = useState(false), [catalogueAttempt, setCatalogueAttempt] = useState(0), [recoveryReminder, setRecoveryReminder] = useState(false);
  const restoredMethod = useRef(''), savedOrderLookup = useRef(0);
  const [leaving, setLeaving] = useState(false), signingOut = useRef(false);
  const [visibleIds, setVisibleIds] = useState<string[]>([]);
  // When the server last named this account, and how many bundle lists are being read.
  const confirmedAt = useRef(-Infinity), readingList = useRef(0);
  // A bundle was added, and the balance on this page is still the one from before it.
  const [adding, setAdding] = useState(false);
  // A code opened the guest who redeemed it, and their balance is not here yet.
  const [reopened, setReopened] = useState(false), [repeated, setRepeated] = useState('');
  // When that happened. What was online by then was not connected in this window.
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  // A bundle that was paid with a cash code just now: the code that brings it back is shown with it, once.
  const [paidCode, setPaidCode] = useState('');
  // The bundle added last, so that it is not taken for the one that runs before it.
  const [added, setAdded] = useState('');
  // "Your bundle is back" waits while a connection of another phone is open or ending.
  const backWaits = useRef(false);
  useEffect(() => tab === 'wifi' ? () => setPaidCode('') : undefined, [tab]);
  // The day that bundle was first used, for a customer who never used the code before.
  const [firstUsed, setFirstUsed] = useState('');
  const live = useRef(false), heading = useRef<HTMLHeadingElement>(null), ownerRef = useRef<string | null>(null), polling = useRef(false), missedCheck = useRef(''), missedOpening = useRef(''), generation = useRef(0), accessList = useRef<HTMLUListElement>(null), lastUsage = useRef<UsageSnapshot | null>(null), missing = useRef('');
  const profileRequest = useRef(0);
  useEffect(() => onCustomerProfileCleared(() => { ++profileRequest.current; if (live.current) { setMemberEmail(null); setUnconfirmedEmail(null); } }), []);
  // The screen this page was opened for, and the one it showed first.
  const openedFor = useRef({ tab: initialTab, shown: tab });
  const previousInitialTab = useRef(initialTab), previousBundle = useRef(selectedBundle?.id ?? requestedBundleId ?? null);
  const purchaseSiteLocked = agentMode || !!order || checkoutPending || !!savedPurchase;
  const purchaseContext = usePurchaseContext({ owner, sessionLoading: loading || (!!unanswered && !owner), active: !purchaseSiteLocked && onlineCheckout, publicContext: publicPurchaseContext, attempt: catalogueAttempt, invalid: invalidateAccount });
  const purchaseSiteId = purchaseSiteLocked
    ? savedPurchase?.siteId ?? agentQuote?.siteId ?? (order || checkoutPending ? siteId : '')
    : purchaseContext.selection?.status === 'ready' ? purchaseContext.selection.site.id : '';
  const methodsKey = capabilities.paymentCheckout && purchaseSiteId && bundleId ? `${purchaseSiteId}:${bundleId}:${agentMode}:${methodsAttempt}` : '';
  const answered = methodsKey && methodsAnswer?.key === methodsKey ? methodsAnswer : null, methodsLoading = !!methodsKey && !answered;
  const deviceWallet = useDeviceWallet(answered?.wallets);
  const methods = answered?.methods ?? [], methodsUnavailable = answered?.unavailable ?? '', methodsFailed = answered?.failed === true;
  function selectTab(next: CustomerTab, bundle = selection) { setTab(next); onNavigate?.(next, bundle); }
  // The page around this one remembers the choice too, so coming back here keeps it.
  function chooseBundle(id: string) { setBundleId(id); onNavigate?.(tab, id); }
  function buyData() { if (onBuyData) onBuyData(); else selectTab(capabilities.staffSales && capabilities.receiptPairing ? 'receipt' : 'purchase'); }
  useEffect(() => {
    const incoming = () => {
      const next = readAgentCheckout(), saved = purchaseDetails.current;
      if (next && (saved || orderRecord.current || referencePending) && (!('intent' in next) || !sameAgentCheckout(next.intent, saved?.agentCheckout))) {
        clearAgentCheckout();
        setMessage('Your earlier purchase is still saved. Finish or cancel it first.');
        return;
      }
      setAgentEntry(next);
      if (next) { setTab('purchase'); onNavigate?.('purchase'); }
    };
    addEventListener(agentCheckoutChanged, incoming);
    return () => removeEventListener(agentCheckoutChanged, incoming);
  }, [referencePending, onNavigate]);
  useEffect(() => {
    if (loading || !owner || !agentEntry || !('intent' in agentEntry) || checkoutPending || order) return;
    if (agentEntry.ownerId === owner) return;
    try { bindAgentCheckout(agentEntry.intent, owner); }
    catch { clearAgentCheckout(); setAgentEntry({ error: 'agent_checkout_owner_changed' }); }
  }, [loading, owner, agentEntry, checkoutPending, order?.id]);
  useEffect(() => {
    if (!agentIntent || loading || checkoutPending || order || referencePending) { setAgentPreview(null); setAgentPreviewLoading(false); return; }
    const controller = new AbortController(), revision = generation.current;
    setAgentPreview(null); setAgentPreviewLoading(true); setAgentPreviewError('');
    api<AgentCheckoutPreview>('/api/agent-checkouts/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(agentIntent), signal: controller.signal }).then(result => {
      if (!validAgentPreview(result, agentIntent)) throw Error('invalid_agent_preview');
      if (!controller.signal.aborted && isCurrent(revision)) {
        setAgentPreview({ ...result, openUntil: endsIn(agentOfferLifetimeMs) }); setBundleId(result.checkout.quote.bundleId); setSiteId(result.checkout.quote.siteId);
        restoredMethod.current = 'STRIPE_CARD'; setMethodCode('STRIPE_CARD');
      }
    }).catch(error => { if (!controller.signal.aborted && isCurrent(revision)) setAgentPreviewError(customerMessage(error, 'Your agent’s offer could not be loaded. Try again.')); })
      .finally(() => { if (!controller.signal.aborted && isCurrent(revision)) setAgentPreviewLoading(false); });
    return () => controller.abort();
  }, [agentIntent?.id, agentIntent?.code, loading, checkoutPending, order?.id, referencePending, agentPreviewAttempt, owner]);
  function adoptPurchase(details: PurchaseDetails) {
    if (details.agentCheckout && (!validAgentCheckout(details.agentCheckout) || !validAgentQuote(details.agentQuote) || details.agentQuote.bundleId !== details.bundleId || details.agentQuote.siteId !== details.siteId || details.methodCode !== 'STRIPE_CARD')) throw new ApiError(409, 'agent_checkout_source_mismatch');
    purchaseDetails.current = details; setSavedPurchase(details);
    const incoming = readAgentCheckout();
    if (incoming && (!('intent' in incoming) || !sameAgentCheckout(incoming.intent, details.agentCheckout))) clearAgentCheckout();
  }
  function verifyOrderSource(value: Order, details: PurchaseDetails) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.id) || (orderRecord.current && value.id !== orderRecord.current.id) || !matchingAgentSource(value.agentCheckout, details.agentCheckout, details.siteId)
      || (details.agentCheckout && (!details.agentQuote || value.bundle_id !== details.bundleId || value.price_minor !== details.agentQuote.priceMinor || value.currency !== details.agentQuote.currency))) throw new ApiError(409, 'agent_checkout_source_mismatch');
  }
  function clearAgentPurchase() {
    purchaseDetails.current = null; setSavedPurchase(null); clearAgentCheckout(); setAgentEntry(null); setAgentPreview(null);
  }

  useEffect(() => {
    if (previousInitialTab.current !== initialTab) { previousInitialTab.current = initialTab; setTab(initialTab); heading.current?.focus({ preventScroll: true }); }
  }, [initialTab]);
  useEffect(() => {
    const nextBundleId = selectedBundle?.id ?? requestedBundleId;
    if (!nextBundleId || previousBundle.current === nextBundleId) return;
    previousBundle.current = nextBundleId;
    if (nextBundleId === selection) return;
    if (ecocashManual?.state === 'to_check') leaveEcoCashOrder();
    else if ((order || checkoutPending) && initialTab !== 'receipt') { selectTab('purchase'); setMessage('Your earlier checkout is still saved. Finish or cancel it first.'); return; }
    if (agentEntry && initialTab !== 'receipt') { selectTab('purchase'); setMessage('This bundle comes from your agent. Remove the agent link to choose another one.'); return; }
    // Explicit checkout/receipt routes own the screen; a changed ID only updates selection.
    setBundleId(nextBundleId);
  }, [selectedBundle?.id, requestedBundleId]);
  useEffect(() => {
    // Keep the selected section visible in the horizontally scrolling list on phones.
    requestAnimationFrame(() => document.querySelectorAll<HTMLElement>('.pf-segmented').forEach(list => {
      const selected = list.querySelector<HTMLElement>('.selected');
      if (selected && list.scrollWidth > list.clientWidth) list.scrollLeft = selected.offsetLeft - list.offsetLeft - (list.clientWidth - selected.offsetWidth) / 2;
    }));
  }, [tab]);
  // A message belongs to the screen it was shown on. A message set together with a
  // tab change (for example "Voucher redeemed" on Usage) moves with it; moving to
  // another screen afterwards clears it, so it never explains an unrelated page.
  // On a phone the button that failed or cancelled can sit a screen below this message, so bring it into view.
  const feedback = useRef<HTMLParagraphElement>(null), bringMessage = useRef(false);
  useEffect(() => {
    if (!message || !feedback.current || message !== problem && !bringMessage.current) return;
    bringMessage.current = false;
    const { top, bottom } = feedback.current.getBoundingClientRect();
    if (top < 100 || bottom > (window.visualViewport?.height ?? window.innerHeight) - 100) feedback.current.scrollIntoView({ block: 'center' });
  }, [message, problem]);
  // A payment is confirmed while its customer waits further down the page, so the success comes to them.
  const bringSuccess = useRef(false), paidOrder = useRef(''), paidSign = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!bringSuccess.current) return;
    const sign = message && message === success ? feedback.current : paidSign.current;
    if (!sign) return;
    bringSuccess.current = false;
    sign.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    sign.focus({ preventScroll: true });
  });
  const messageTab = useRef<CustomerTab>(tab);
  useEffect(() => { messageTab.current = tab; }, [message]);
  useEffect(() => { if (messageTab.current !== tab) { messageTab.current = tab; setMessage(''); } }, [tab]);
  const isCurrent = (revision: number) => live.current && generation.current === revision;
  /** Drops everything that belongs to the customer who was here. */
  function clearCustomer() {
    orderRecord.current = null; clearAgentPurchase();
    ++generation.current; ownerRef.current = null; guestHere.current = false; lastUsage.current = null; missing.current = ''; movedText.current = '';
    if (live.current) { setUpgradeRequired(false); setOwner(null); setGuestSession(false); setMemberEmail(null); setUnconfirmedEmail(null); setAccess([]); setBundleListUnavailable(false); setNextOffset(null); setReceipt(null); setPaidNow(false); setPaidFound(null); setPaidWaiting(false); askForPaid(); setAdding(false); setReopened(false); setOpenedAt(null); setFirstUsed(''); setPaidCode(''); setVoucherCode(''); setPairing(null); setPairingState(''); setReferencePending(false); setCodeBundleId(''); setSavedCashReference(false); setOrder(null); setPayment(null); setRedirectUrl(''); setStripePayment(null); setPayerMsisdn(''); setEcocashPayment(null); setEcocashManual(null); setPendingEcoCash(null); setCheckoutPending(false); setInvoiceDelivery({ channel: 'download' }); setRecoveryReminder(false); setBusy(false); setLoading(false); setUnanswered(''); }
  }
  /** That guest has an account now. What was here opens with its sign-in. */
  function wentIntoAccount({ bundle, online } = { bundle: false, online: false }) {
    movedText.current = inAccount(bundle, online); setMemberSignInRequired(true); setMessage(shown => shown === guestEndedText ? '' : shown);
  }
  /** Only the sign-in service knows whether the guest ended because an account was made. */
  async function askWhere(held: typeof atHand.current) {
    const revision = generation.current; setAskingWhere(true);
    const error: unknown = await inspectBrowserSession().then(() => null, reason => reason);
    if (!live.current) return;
    if (isCurrent(revision) && !ownerRef.current && error instanceof ApiError && error.code === 'onesa_sign_in_required') wentIntoAccount(held);
    setAskingWhere(false);
  }
  function invalidateAccount(expectedOwner?: string, reason?: unknown) {
    // Signing out ends every check still under way. Only the confirmed sign-out clears this screen and leaves it.
    if (signingOut.current) return;
    if (expectedOwner && ownerRef.current !== expectedOwner) return;
    const guest = guestHere.current, held = atHand.current;
    onSessionStatus('signed-out');
    clearCustomer(); clearSessionSecrets();
    if (guest) {
      noteGuest(true); if (!live.current) return;
      if (reason instanceof ApiError && reason.code === 'onesa_sign_in_required') return wentIntoAccount(held);
      showProblem(guestEndedText); void askWhere(held);
    }
    else if (live.current) setMessage('You are signed out. Sign in to see your bundles.');
  }
  /** A good answer is here, so what went wrong while the page opened is over. */
  function openingAnswered() {
    if (!missedOpening.current) return;
    const shown = missedOpening.current; missedOpening.current = ''; setMessage(current => current === shown ? '' : current);
  }
  function mergeUsage(snapshot: UsageSnapshot) {
    if (snapshot.customerId !== ownerRef.current || !live.current) return;
    const revision = generation.current, before = missing.current; lastUsage.current = snapshot; confirmedAt.current = performance.now(); setAdding(false);
    openingAnswered();
    setAccess(previous => previous.map(item => withUsage(item, snapshot)));
    // A list read under way brings the new bundle itself; the next balance looks again.
    if (loading || readingList.current) return;
    // The balance counts a bundle that the list does not show, for example one added on another device. Read the list once for it.
    missing.current = unlisted(access.map(item => withUsage(item, snapshot)), snapshot);
    if (missing.current && missing.current !== before) void loadAccess(snapshot.customerId, revision).catch(() => { if (isCurrent(revision)) setBundleListUnavailable(true); });
  }
  const usage = useLiveUsage(owner, ['access', 'wifi'].includes(tab) && !leaving && !upgradeRequired, visibleIds.length ? visibleIds : access.slice(0, 100).map(item => item.id), mergeUsage, invalidateAccount, upgradeRequired);
  useConfirmedHotspot(usage.snapshot, usage.fresh);
  const [thisPhone, notThisPhone] = useThisPhone(usage.snapshot, openedAt);
  atHand.current = { bundle: access.some(item => unfinished(item, now)), online: usage.fresh && usage.snapshot?.session?.connected === true && thisPhone === 'yes' };
  // Changes when a session starts, is confirmed, counts its first data or ends, not when one router report is late.
  const connectionKey = usage.snapshot ? `${usage.snapshot.session?.grantId ?? 'none'}:${usage.snapshot.session?.state ?? ''}:${(usage.snapshot.session?.chargedBytes ?? '0') !== '0'}` : null;
  useEffect(() => { if (usage.upgradeRequired) setUpgradeRequired(true); }, [usage.upgradeRequired]);
  function remember(session: CustomerSession, profile: number) {
    ownerRef.current = session.customerId; guestHere.current = session.guest === true; confirmedAt.current = performance.now();
    if (live.current) {
      onSessionStatus(session.guest === true ? 'guest' : 'member');
      setOwner(session.customerId); setGuestSession(session.guest === true); setMemberSignInRequired(false); movedText.current = '';
      if (profile === profileRequest.current) {
        setMemberEmail(session.guest === false ? session.email ?? null : null);
        setUnconfirmedEmail(session.guest === false ? session.unconfirmedEmail ?? null : null);
      }
    }
  }
  async function identity(create = false) {
    const revision = generation.current;
    const profile = ++profileRequest.current;
    const creating = create && !ownerRef.current;
    try {
      const session = creating ? await ensureCustomerSession() : await readCustomerSession();
      const id = session.customerId;
      if (!isCurrent(revision)) throw new ApiError(401, 'session_changed');
      if (ownerRef.current && ownerRef.current !== id) throw new ApiError(401, 'session_changed');
      remember(session, profile); return id;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'onesa_sign_in_required' && isCurrent(revision)) setMemberSignInRequired(true);
      if (error instanceof ApiError && error.status === 401 && isCurrent(revision) && (!creating || ownerRef.current)) invalidateAccount(undefined, error);
      if (creating && error instanceof ApiError && error.status === 401 && error.code !== 'onesa_sign_in_required') throw new ApiError(400, 'cookie_not_kept');
      throw error;
    }
  }
  async function loadAccess(id: string, revision: number, more = false, quick = true) {
    if (!isCurrent(revision)) return;
    ++readingList.current;
    try { await readAccess(id, revision, more, quick); } finally { --readingList.current; }
  }
  async function readAccess(id: string, revision: number, more: boolean, quick: boolean) {
    const result = await readPatiently(() => api<{ customerId: string; entitlements: Entitlement[]; hasMore: boolean; nextOffset: number | null }>(`/api/access${more && nextOffset !== null ? `?offset=${nextOffset}` : ''}`), () => !quick || !isCurrent(revision));
    if (isCurrent(revision) && result.customerId !== id) { invalidateAccount(id); throw new ApiError(401, 'session_changed'); }
    if (isCurrent(revision) && ownerRef.current === id) { openingAnswered(); setBundleListUnavailable(false); setAccess(previous => {
      // Rows from "Show more" stay when the first page is read again.
      const read = new Set(result.entitlements.map(item => item.id)), others = previous.filter(item => !read.has(item.id));
      return (more ? [...others, ...result.entitlements] : [...result.entitlements, ...others]).map(item => withUsage(item, lastUsage.current?.customerId === id ? lastUsage.current : null));
    }); if (more || access.length <= result.entitlements.length) setNextOffset(result.hasMore ? result.nextOffset : null); }
  }
  async function refreshAccess(more = false) {
    const revision = generation.current, id = await identity();
    await loadAccess(id, revision, more);
  }
  /**
   * Finds out who is here, then opens the page for them. While that has no answer it is asked again by itself,
   * and the page opens late: what the customer has done on it meanwhile stays.
   */
  async function openAccount(quick = true): Promise<void> {
    const revision = generation.current, known = ownerRef.current;
    let id: string;
    try {
      const { session, profile } = await readPatiently(async () => { const profile = ++profileRequest.current; return { session: await inspectBrowserSession(), profile }; }, () => !quick || !isCurrent(revision));
      if (!isCurrent(revision)) return;
      if (ownerRef.current && ownerRef.current !== session.customerId) throw new ApiError(401, 'session_changed');
      if (!ownerRef.current) setLoading(true);
      id = session.customerId; remember(session, profile); setUnanswered('');
    } catch (error) {
      if (!isCurrent(revision)) return;
      setLoading(false);
      const status = error instanceof ApiError ? error.status : 0;
      // An account was started on this screen while this answer was on its way, so it is about the time before.
      if (status === 401 && !known && ownerRef.current) return;
      setUnanswered([401, 426].includes(status) ? '' : status && status < 500 ? customerMessage(error) : openingUnanswered);
      if (status === 426) showProblem(customerMessage(error));
      if (status !== 401) throw error;
      if (ownerRef.current) invalidateAccount(undefined, error); else onSessionStatus('signed-out');
      if ((error as ApiError).code === 'onesa_sign_in_required') { if (!movedText.current && ((error as ApiError).guest || guestWasHere())) wentIntoAccount(); else setMemberSignInRequired(true); }
      // The guest's session ended while another page was open here. Buying and redeeming start afresh and need no word about it.
      else if ((error as ApiError).code === 'not_authenticated' && guestWasHere() && ['access', 'wifi', 'history'].includes(messageTab.current)) showProblem(guestEndedText);
      return;
    }
    await restoreAccount(id, revision);
  }
  /** Brings back what this tab had saved for the customer, then reads their bundles. Runs once, after the first answer about who is here. */
  async function restoreAccount(id: string, revision: number) {
    const moved = messageTab.current !== openedFor.current.shown, on = moved ? messageTab.current : openedFor.current.tab, picked = previousBundle.current;
    let codeProblem = '';
    try {
      if (openedFor.current.tab === 'recovery') {
        try {
          setSavedCheckout(Boolean(sessionStorage.getItem(`pamofi.operation:customer:${id}:purchase-details`)));
          const code = sessionStorage.getItem(`pamofi.operation:customer:${id}:receipt-pairing`);
          setSavedCashReference(Boolean(code)); if (code) setCodeBundleId((JSON.parse(JSON.parse(code).payload) as CashPairingDetails).bundleId);
        } catch { /* Saved purchases remain available from their usual screens. */ }
        return;
      }
      try { const saved = purchaseDetails.current ? null : sessionStorage.getItem(`pamofi.operation:customer:${id}:purchase-details`); if (saved) { setCheckoutPending(true); const draft = JSON.parse(JSON.parse(saved).payload) as PurchaseDetails; adoptPurchase(draft); setInvoiceDelivery(draft.invoiceDelivery ?? { channel: 'download' }); restoredMethod.current = draft.methodCode; if (!picked || on !== 'receipt') setBundleId(draft.bundleId); setSiteId(draft.siteId); setMethodCode(draft.methodCode); setCheckoutPending(true);
        // A deliberately opened screen (History, Voucher, Wi-Fi, cash receipt) stays open;
        // its saved-checkout banner leads back. Only the default entry resumes checkout.
        if (!moved && (on === 'access' || on === 'purchase')) selectTab('purchase', draft.bundleId);
        setMessage('Your earlier checkout is still saved. Finish or cancel it first.'); void restoreSavedOrder(id, revision, draft.bundleId).catch(error => { if (isCurrent(revision)) showProblem(customerMessage(error, 'Your checkout is still saved, but could not be loaded. Check it again before you pay.')); }); } } catch { /* Storage is required and checked before a new checkout request. */ }
      if (on === 'receipt' && picked) adoptOpenCode(id, picked);
      let savedReference: string | null = null, draft: CashPairingDetails | null = null;
      try { savedReference = sessionStorage.getItem(`pamofi.operation:customer:${id}:receipt-pairing`); if (savedReference) draft = JSON.parse(JSON.parse(savedReference).payload) as CashPairingDetails; } catch { /* The page opens without it. */ }
      // A code that the customer has asked for or cancelled here meanwhile is settled already.
      if (draft && agentPurchaseAvailable && !pairingRevision.current) {
        if (draft.bundleId && (draft.siteId === undefined || draft.siteId)) {
          setReferencePending(true); setCodeBundleId(draft.bundleId);
          if (!picked) setBundleId(draft.bundleId);
          if (draft.siteId || agentCashPairingAvailable) await readPatiently(() => createReference(id, draft!, revision), () => !isCurrent(revision)).catch(error => {
            if (error instanceof ApiError && error.status === 401) throw error;
            // The bundles are still read, so that no page calls them missing.
            if (isCurrent(revision) && (!picked || picked === draft.bundleId || !codeNeverIssued(error))) showProblem(codeProblem = cashRefusal(error) ?? customerMessage(error));
          });
          else setMessage('Your cash request is saved. Try again later.');
        } else {
          finishReference(id);
        }
      }
      let paidId: string | null = null;
      try { paidId = sessionStorage.getItem(`pamofi.operation:customer:${id}:paid-receipt`); } catch { /* History still has the paid invoice. */ }
      if ((!savedReference || !agentPurchaseAvailable) && paidId && invoiceIdPattern.test(paidId)) {
        try {
          const result = await api<{ receipt?: Receipt }>(`/api/receipt-pairings/${paidId}`);
          if (result.receipt && isCurrent(revision)) { await identity(); if (isCurrent(revision)) setReceipt(shown => shown ?? result.receipt!); }
        } catch (error) { if (error instanceof ApiError && (error.status === 426 || error.code === 'upgrade_required')) throw error; /* Invoice history can recover a paid receipt independently. */ }
      }
      void findPendingEcoCash(id, revision).catch(() => { /* The order list is read again on the next visit. */ });
      await loadAccess(id, revision);
    } catch (error) {
      if (!isCurrent(revision)) return;
      if (error instanceof ApiError && error.status === 401) {
        if (ownerRef.current) invalidateAccount(undefined, error);
        if (error.code === 'onesa_sign_in_required') setMemberSignInRequired(true);
        return;
      }
      setBundleListUnavailable(true);
      if (!codeProblem) showProblem(missedOpening.current = error instanceof ApiError && error.status < 500 ? customerMessage(error) : openingUnanswered);
    } finally { if (isCurrent(revision)) setLoading(false); }
  }
  useEffect(() => {
    live.current = true; heading.current?.focus({ preventScroll: true });
    void openAccount().catch(() => { /* Asked again by itself. */ });
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => { live.current = false; ++generation.current; ++profileRequest.current; clearInterval(timer); };
  }, []);
  const askWhoIsHere = useKeepAsking(!!unanswered, openAccount);
  // Somebody tapped Connect and the line went before this page knew who they are. They wait for it, so it is asked sooner.
  useEffect(() => {
    if (!connect || !unanswered) return;
    const timer = setInterval(askWhoIsHere, 4_000);
    return () => clearInterval(timer);
  }, [connect, unanswered]);
  const askForBundles = useKeepAsking(bundleListUnavailable && !!owner && !upgradeRequired, async quick => {
    if (!owner || readingList.current) return;
    try { await loadAccess(owner, generation.current, false, quick); }
    catch (error) { if (error instanceof ApiError && error.status === 401) invalidateAccount(owner); throw error; }
  });
  useEffect(() => {
    if (!showPurchaseOptions) { setCatalogueLoading(true); return; }
    const controller = new AbortController();
    const current = () => live.current && !controller.signal.aborted;
    setCatalogueLoading(true); setCatalogueError(false); setLoadedCatalogue(null); setPublicPurchaseContext(null);
    const locations = onlineCheckout ? apiRead<{ sites: Site[]; purchaseContext?: unknown }>('/api/sites', controller.signal) : null;
    const catalogue = apiRead<{ products: Product[] }>('/api/bundles', controller.signal);
    Promise.all([locations, catalogue]).then(([locationResult, catalogueResult]) => {
      if (locationResult && (!Array.isArray(locationResult.sites) || !locationResult.sites.every(site => site && typeof site.id === 'string' && typeof site.name === 'string'))) throw Error('invalid_purchase_options');
      if (!Array.isArray(catalogueResult.products) || !catalogueResult.products.every(validProduct)) throw Error('invalid_purchase_options');
      if (current()) {
        const context = locationResult?.purchaseContext;
        setPublicPurchaseContext(validPurchaseContext(context) ? context : null);
        setProducts(catalogueResult.products);
        setLoadedCatalogue(onlineCheckout ? 'online' : 'cash');
        setBundleId(value => value || catalogueResult.products[0]?.id || '');
      }
    }).catch(() => { if (current()) setCatalogueError(true); }).finally(() => { if (current()) setCatalogueLoading(false); });
    return () => controller.abort();
  }, [catalogueAttempt, onlineCheckout, showPurchaseOptions]);
  const accessIds = access.map(item => item.id).join(',');
  useEffect(() => {
    if (!['access', 'history'].includes(tab) || !accessList.current || typeof IntersectionObserver === 'undefined') { setVisibleIds([]); return; }
    const visible = new Set<string>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) { const id = (entry.target as HTMLElement).dataset.entitlementId!; if (entry.isIntersecting) visible.add(id); else visible.delete(id); }
      setVisibleIds([...visible].slice(0, 100));
    }, { rootMargin: '120px' });
    accessList.current.querySelectorAll('[data-entitlement-id]').forEach(element => observer.observe(element));
    return () => observer.disconnect();
  }, [accessIds, tab]);
  useEffect(() => {
    setMethodCode(''); setCardWallet(null);
    if (!methodsKey) { setMethodsAnswer(null); return; }
    const controller = new AbortController();
    apiRead<PaymentMethods>(`/api/payments/methods?siteId=${encodeURIComponent(purchaseSiteId)}&bundleId=${encodeURIComponent(bundleId)}`, controller.signal).then(withEcoCashManual).then(result => {
      if (typeof result?.enabled !== 'boolean' || !Array.isArray(result.methods) || !result.methods.every(item => item && typeof item.code === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(item.code) && typeof item.name === 'string' && item.name.trim().length > 0 && typeof item.currency === 'string' && /^[A-Z]{3}$/.test(item.currency) && Number.isSafeInteger(item.minMinor) && item.minMinor >= 0 && Number.isSafeInteger(item.maxMinor) && item.maxMinor >= item.minMinor)) throw Error('invalid_payment_methods');
      if (controller.signal.aborted) return;
      const offered = result.enabled ? result.methods.filter(item => !agentMode || item.code === 'STRIPE_CARD') : [];
      setMethodsAnswer({ key: methodsKey, methods: offered, wallets: result.cardWallets, unavailable: paymentUnavailableMessage(result), failed: false });
      setMethodCode(result.enabled ? restoredMethod.current || offered[0]?.code || '' : '');
    }).catch(() => { if (!controller.signal.aborted) setMethodsAnswer({ key: methodsKey, methods: [], unavailable: '', failed: true }); });
    return () => controller.abort();
  }, [methodsKey]);
  const cardSelected = tab === 'purchase' && (savedPurchase?.methodCode ?? methodCode) === 'STRIPE_CARD';
  useEffect(() => { if (cardSelected) prepareStripeForm(); }, [cardSelected]);
  useEffect(() => {
    // A tap that asks for a code or cancels one works on the same code, so this waits for it.
    if (busy || upgradeRequired || !pairing || pairingState !== 'pending' || polling.current || document.hidden) return;
    polling.current = true; const revision = generation.current, referenceVersion = pairingRevision.current;
    const stillPending = () => isCurrent(revision) && pairingRevision.current === referenceVersion;
    void (async () => {
      try {
        const id = await identity();
        const result = await api<{ status: string; receipt?: Receipt }>(`/api/receipt-pairings/${pairing.id}`);
        if (!stillPending()) return;
        if (missedCheck.current) { const shown = missedCheck.current; missedCheck.current = ''; setMessage(current => current === shown ? '' : current); }
        setPairingState(result.status);
        if (result.receipt) {
          setReceipt(result.receipt);
          try { sessionStorage.setItem(`pamofi.operation:customer:${id}:paid-receipt`, pairing.id); } catch { /* Keep the verified receipt available on screen. */ }
          setMessage('Payment received. Redeem your voucher below to get online.'); setPaidNow(true);
        }
        if (['ready', 'expired', 'cancelled'].includes(result.status)) {
          setReferencePending(false);
          try { finishReference(id); } catch { /* The server already settled this reference. */ }
        }
      }
      catch (error) {
        if (!stillPending()) return;
        const dropped = !(error instanceof ApiError) || error.status >= 500;
        missedCheck.current = dropped && !hasEnded(pairing.openUntil) ? codeCheckMissed : customerMessage(error);
        showProblem(missedCheck.current);
      }
      finally { polling.current = false; }
    })();
  }, [now, pairing, pairingState, upgradeRequired, busy]);
  // The agent has just confirmed this customer's cash. The voucher is bound to this
  // account and its time starts later, so add it now. The receipt and its button
  // stay on screen if that fails.
  useEffect(() => {
    if (!paidNow || !receipt || busy) return;
    setPaidNow(false);
    if (receiptVoucherAvailable(receipt, Date.now())) void redeem(undefined, receipt.voucher.code);
  }, [paidNow, receipt, busy]);
  function receiptVoucherAvailable(value: Receipt, at: number) {
    return !!value.voucher.code && ['valid', 'issued'].includes(value.voucher.state) && Date.parse(value.sale.startBy) >= at;
  }
  async function viewPaidReceipt(saleId: string, pairingId: string) {
    if (busy) return;
    const revision = generation.current;
    setBusy(true); setMessage('');
    try {
      await identity();
      const result = await api<{status: string; receipt?: Receipt}>(`/api/receipt-pairings/${pairingId}`);
      if (!isCurrent(revision)) return;
      if (result.status !== 'ready' || result.receipt?.sale.id !== saleId) throw Error('receipt_unavailable');
      await identity();
      if (isCurrent(revision)) { setReceipt(result.receipt); selectTab('receipt'); }
    } catch (error) { if (isCurrent(revision)) showProblem(customerMessage(error, 'The receipt could not be loaded. Open it again from History.')); }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  /** Starts the connection without another tap where that is safe; otherwise the screen says what is left to do. */
  function connectHere(added: boolean) {
    if (capabilities.networkAccess) setConnect({ nas: hotspotNow(), added });
  }
  /** Shows the connection and starts it there. */
  function connectNow(added: boolean) { selectTab(readyTab); connectHere(added); }
  // The pop-up about a used-up bundle leads here to go on with the next one.
  useEffect(() => { if (startConnect) { onStartConnect?.(); askForPaid(true); connectHere(true); } }, [startConnect]);
  async function redeem(event?: React.FormEvent, receiptCode?: string, paid?: { saleId: string; pairingId: string; found?: boolean }, scanned?: string) {
    event?.preventDefault();
    if (busy || !capabilities.vouchers) return;
    // Reject typing errors before creating a guest account or spending a redemption attempt.
    if (event && !voucherCharacters.test(normalizeVoucherCode(voucherCode))) {
      showFailure(voucherFormatMessage);
      return;
    }
    let revision = generation.current; setBusy(true); if (!paid?.found) setMessage('');
    // A code from a card or a receipt may have been redeemed before, on this same phone in a window that is gone.
    // It then opens the guest who holds the bundle. An account never changes this way.
    const entered = !paid && !receiptCode, guest = !owner || guestSession, typed = scanned ?? voucherCode;
    // Opening that guest ends the empty one here. When the answer was lost, the same code opens it from a new one.
    const guestGone = (error: unknown) => entered && !!owner && guest && error instanceof ApiError && error.status === 401 && error.code !== 'onesa_sign_in_required';
    const startAgain = () => { clearCustomer(); clearSessionSecrets(); revision = generation.current; setBusy(true); setMessage(''); setVoucherCode(typed); return identity(true); };
    try {
      // Opening this screen has just confirmed the account; asking again only makes a slow phone wait.
      const known = !paid && performance.now() - confirmedAt.current < confirmedForMs ? ownerRef.current : null;
      let id = known ?? await identity(!paid).catch(error => { if (!guestGone(error)) throw error; return startAgain(); });
      if (paid) {
        const result = await api<{ status: string; receipt?: Receipt }>(`/api/receipt-pairings/${paid.pairingId}`);
        if (!isCurrent(revision)) return;
        // Redeemed already, perhaps by a try whose answer was lost: the service confirms that below and adds nothing twice.
        const added = !paid.found && result.receipt?.voucher.state === 'redeemed';
        if (result.status !== 'ready' || result.receipt?.sale.id !== paid.saleId || !added && !receiptVoucherAvailable(result.receipt, Date.now())) {
          if (!paid.found) showFailure('This voucher is not available. Refresh your invoices.');
          return;
        }
        await identity(); // Confirm the same customer before submitting the private code.
        receiptCode = result.receipt.voucher.code;
      }
      const code = normalizeVoucherCode(receiptCode ?? scanned ?? voucherCode);
      const send = () => api<{ entitlementId: string; replayed: boolean; customerId?: string; firstUsedAt?: string | null }>('/api/vouchers/redeem', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entered ? { code, reopen: true } : { code }) });
      const result = await send().catch(async error => {
        if (guestGone(error) && isCurrent(revision)) { id = await startAgain(); return send(); }
        // The account confirmed a moment ago is signed out after all: this clears it, as the check before would have.
        if (known && error instanceof ApiError && error.status === 401) await identity();
        throw error;
      });
      if (!result.entitlementId) throw Error('invalid_redemption');
      if (isCurrent(revision)) setAdded(result.entitlementId);
      const other = entered && guest && isCurrent(revision) ? await readPatiently(() => customerAfterVoucher(id, result.customerId), () => !isCurrent(revision))
        // Only a code that was used before can have opened another guest. A new bundle is with the customer who is here.
        .catch(error => { if (result.replayed) throw error; return null; }) : null;
      if (other) {
        if (!isCurrent(revision)) return;
        clearCustomer(); revision = generation.current; remember(other, ++profileRequest.current);
        if (result.replayed) { setReopened(true); setOpenedAt(Date.now()); setFirstUsed(dayOf(result.firstUsedAt)); } else { noteVoucherRedeemed(); setRecoveryReminder(true); showSuccess(voucherRedeemed); }
        connectNow(false);
        try { await loadAccess(other.customerId, revision); }
        catch { if (isCurrent(revision)) setBundleListUnavailable(true); }
        return;
      }
      noteVoucherRedeemed();
      // That code is sold and used. Buying the same bundle again needs a new one.
      if (paid) forgetOpenCashCode(paid.pairingId);
      if (!isCurrent(revision)) return;
      if (receipt?.voucher.code && code === normalizeVoucherCode(receipt.voucher.code)) {
        try { sessionStorage.removeItem(`pamofi.operation:customer:${id}:paid-receipt`); } catch { /* Redemption has already succeeded. */ }
        setReceipt(null);
        if (pairingState === 'ready') { setPairing(null); setPairingState(''); }
      }
      const watching = ['wifi', 'access'].includes(messageTab.current);
      setRecoveryReminder(true); setAdding(true);
      if (!entered) setPaidCode(result.entitlementId);
      if (paid?.found) {
        // Nobody tapped anything, so a customer who has moved on stays there and keeps what they typed.
        setPaidWaiting(false); showSuccess(paidBundleReady);
        if (watching) connectNow(!result.replayed);
      } else { setVoucherCode(''); if (result.replayed) { setRepeated(result.entitlementId); setMessage(guestHere.current ? addedHere : addedToAccount); } else showSuccess(receiptCode && !paid ? paymentAdded : voucherRedeemed); connectNow(!result.replayed); }
      // Both answers name their account. The connection screen reads the balance itself as it opens.
      if (watching || paid?.found) void usage.refresh();
      try { await loadAccess(id, revision); }
      catch { if (isCurrent(revision)) setBundleListUnavailable(true); }
    } catch (error) { if (!isCurrent(revision)) return; if (paid?.found) setPaidWaiting(true); else (refused(error) ? showFailure : showProblem)(customerMessage(severalPhones && error instanceof ApiError && error.code === 'voucher_needs_help' && !error.newerCode ? new ApiError(error.status, 'voucher_needs_account') : error, 'PasoFi did not answer. Try the same code again; it only counts once.')); }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  const savedCashRequest = (id: string) => sessionStorage.getItem(`pamofi.operation:customer:${id}:receipt-pairing`);
  /** What to do when no agent can sell this bundle. Null when a code was refused for another reason. */
  function cashRefusal(error: unknown) {
    if (!cashClosed(error) && (!codeNeverIssued(error) || (error as ApiError).code === 'cash_selection_required')) return null;
    if (ownerRef.current && savedCashRequest(ownerRef.current)) return 'Agents cannot sell this bundle right now. Do not pay cash. Try again later.';
    return `Agents cannot sell this bundle right now. Do not pay cash. Try another bundle${capabilities.paymentCheckout && product && !belowOnlineMinimum(product) ? ', or pay online' : ''}.`;
  }
  /** The code for this bundle was asked for in a tab that is closed now. It is shown again, not replaced. */
  function adoptOpenCode(id: string, bundle: string) {
    try {
      const open = savedCashRequest(id) ? null : openCashCode(id, bundle);
      if (open) keepMutation(`customer:${id}`, 'receipt-pairing', open.key, JSON.parse(open.payload));
    } catch { /* Then a new code is asked for. */ }
  }
  /** Ends the saved request, and the note that tells the other tabs about its code. */
  function finishReference(id: string) {
    const saved = savedCashRequest(id);
    finishMutation(`customer:${id}`, 'receipt-pairing');
    if (saved) forgetCashCode((JSON.parse(saved) as { key: string }).key);
  }
  /** Says whether the code can still be used, or null when this answer no longer counts. */
  async function createReference(id: string, payload: CashPairingDetails, revision: number): Promise<'waiting' | 'closed' | null> {
    setCodeBundleId(payload.bundleId);
    const firstTry = !savedCashRequest(id);
    const key = mutationIntent(`customer:${id}`, 'receipt-pairing', payload);
    // A slow answer can arrive after the customer has cancelled this code or asked for another.
    const wanted = () => isSavedMutation(`customer:${id}`, 'receipt-pairing', key);
    const result = await api<{ pairing: Pairing }>('/api/receipt-pairings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(payload) }).catch(error => {
      if (!wanted()) return null;
      if (codeNeverIssued(error) || (firstTry && cashClosed(error))) {
        finishMutation(`customer:${id}`, 'receipt-pairing'); forgetOpenCashCode(key);
        if (isCurrent(revision)) { setReferencePending(false); setSavedCashReference(false); }
      }
      throw error;
    });
    if (!result || !wanted() || !isCurrent(revision)) return null;
    ++pairingRevision.current;
    setPairing({ ...result.pairing, openUntil: endsIn(pairingLifetimeMs) });
    setSavedCashReference(false);
    // A committed receipt must still be fetched even after its reference expires.
    const terminal = ['cancelled', 'expired'].includes(result.pairing.status ?? '');
    setPairingState(terminal ? result.pairing.status! : 'pending');
    setReferencePending(!terminal);
    if (terminal) finishReference(id); else noteOpenCashCode({ customerId: id, bundleId: payload.bundleId, pairingId: result.pairing.id, key, payload: JSON.stringify(payload) });
    return terminal ? 'closed' : 'waiting';
  }
  /** Gives up an unpaid code for another bundle. False when an agent has already been paid for it. */
  async function releaseCode(id: string, saved: string, revision: number) {
    const { key, payload } = JSON.parse(saved) as { key: string; payload: string };
    try {
      const open = pairingState === 'pending' ? pairing : null;
      const current = open ?? (await api<{ pairing: Pairing }>('/api/receipt-pairings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: payload })).pairing;
      try { await api(`/api/receipt-pairings/${current.id}/cancel`, { method: 'POST' }); }
      catch (error) {
        if (!(error instanceof ApiError) || (error.code !== 'pairing_already_paid' && error.status !== 404)) throw error;
        if (error.code === 'pairing_already_paid') {
          if (isCurrent(revision)) { if (!open) { setPairing({ ...current, openUntil: endsIn(pairingLifetimeMs) }); setPairingState('pending'); } setMessage('The agent has just been paid for your earlier code. That bundle is being added now.'); setNow(Date.now()); }
          return false;
        }
      }
    } catch (error) { if (!codeNeverIssued(error)) throw error; }
    if (!isCurrent(revision)) return false;
    ++pairingRevision.current; finishReference(id); setPairing(null); setPairingState(''); setReferencePending(false);
    return true;
  }
  async function pair() {
    if (busy || (!savedPairing && (!agentCashPairingAvailable || catalogueLoading || catalogueError || !bundleId))) return;
    const revision = generation.current; setBusy(true); setMessage(''); setReceipt(null);
    // From here on this tap settles the earlier code; a regular check still under way no longer counts.
    ++pairingRevision.current;
    try {
      const id = await identity(!savedPairing);
      if (!savedPairing && selection) adoptOpenCode(id, selection);
      let saved = savedCashRequest(id);
      // The code always belongs to the bundle on screen.
      if (saved && selection && (JSON.parse(JSON.parse(saved).payload) as CashPairingDetails).bundleId !== selection) {
        if (!await releaseCode(id, saved, revision)) return;
        saved = null;
      } else if (!saved && savedPairing) {
        setReferencePending(false); setSavedCashReference(false);
        showProblem('Your saved cash reference is unavailable.');
        return;
      }
      const payload = saved ? JSON.parse(JSON.parse(saved).payload) as CashPairingDetails : { bundleId: selection };
      if (!agentCashPairingAvailable && !payload.siteId) {
        setMessage('Your cash request is saved. Try again later.');
        return;
      }
      // A closed code, with its own price, must not stand in for the one being fetched.
      if (pairingState !== 'pending') { setPairing(null); setPairingState(''); }
      setBundleId(payload.bundleId); setReferencePending(true);
      const answer = await createReference(id, payload, revision);
      // An earlier request can bring back a code that has closed. The tap asks for one that works.
      if (answer === 'closed' && saved && agentCashPairingAvailable) {
        setPairing(null); setPairingState(''); setReferencePending(true);
        await createReference(id, { bundleId: payload.bundleId }, revision);
      }
    } catch (error) { if (isCurrent(revision)) { const text = cashRefusal(error) ?? (error instanceof ApiError && error.status >= 500 ? codeUnanswered : customerMessage(error, codeUnanswered)); if (!ownerRef.current) { --pairingRevision.current; missedOpening.current = text; } showProblem(text); } }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  async function cancelReference() {
    if (busy || !pairing) return; const revision = generation.current; setBusy(true); setMessage('');
    try {
      const id = await identity();
      await api(`/api/receipt-pairings/${pairing.id}/cancel`, { method: 'POST' });
      if (isCurrent(revision)) { ++pairingRevision.current; finishReference(id); setReferencePending(false); setPairingState('cancelled'); bringMessage.current = true; setMessage('Your code was cancelled.'); }
    } catch (error) { if (isCurrent(revision)) { showProblem(customerMessage(error)); setNow(Date.now()); } }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  async function restoreSavedOrder(id: string, revision: number, originalBundle: string) {
    // Read-only lookup. Never create an order or replay a provider payment merely
    // because a page was restored, the catalogue changed, or checkout was paused.
    const lookup = ++savedOrderLookup.current, orderKey = `pamofi.operation:customer:${id}:order:${originalBundle}`, detailsKey = `pamofi.operation:customer:${id}:purchase-details`;
    const raw = sessionStorage.getItem(orderKey), details = sessionStorage.getItem(detailsKey);
    const sameIntent = () => {
      if (!isCurrent(revision) || ownerRef.current !== id || lookup !== savedOrderLookup.current) return false;
      try { return sessionStorage.getItem(orderKey) === raw && sessionStorage.getItem(detailsKey) === details; } catch { return false; }
    };
    try {
      if (!raw || !details) throw Error('saved_order_reference_missing');
      const saved = JSON.parse(raw) as { key: string; payload: string };
      const payload = JSON.parse(saved.payload) as { bundleId: string; mode: string; agentCheckout?: AgentCheckoutIntent };
      const purchase = JSON.parse(JSON.parse(details).payload) as PurchaseDetails;
      if (!sameAgentCheckout(payload.agentCheckout, purchase.agentCheckout)) throw new ApiError(409, 'agent_checkout_source_mismatch');
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(saved.key) || payload.bundleId !== originalBundle || payload.mode !== 'checkout') throw Error('invalid_saved_order');
      const result = await api<{ customerId: string; lookupKey?: string; orders: (Order & { purchase_mode?: string })[] }>(`/api/orders?requestKey=${encodeURIComponent(saved.key)}`);
      // A slower lookup cannot replace a resolved or newer purchase, or overwrite
      // a more recent recovery result from this same customer session.
      if (!sameIntent()) return;
      // The echo distinguishes exact lookup support from an older backend that
      // ignores the query and returns an unrelated recent-order list.
      if (result.customerId !== id || result.lookupKey !== saved.key || !Array.isArray(result.orders) || result.orders.length !== 1) throw Error('saved_order_not_confirmed');
      const found = result.orders[0];
      if (!/^[0-9a-f-]{36}$/i.test(found.id) || found.bundle_id !== originalBundle || found.purchase_mode !== 'checkout'
        || !Number.isSafeInteger(found.price_minor) || found.price_minor < 1 || !/^[A-Z]{3}$/.test(found.currency) || !Number.isFinite(Date.parse(found.quote_expires_at))) throw Error('invalid_saved_order');
      verifyOrderSource(found, purchase); adoptPurchase(purchase); orderRecord.current = found;
      const sent = sentCardPayment(id, found.id);
      setOrder(found); watchPayment(found.id, sent?.kind ?? 'restored', sent?.at); setMessage(sent || purchase.methodCode === 'ECOCASH_MANUAL' ? '' : 'Your saved checkout is open again. PasoFi is checking whether it was paid.');
    } catch (error) { if (sameIntent()) throw error; }
  }
  async function restoreOrder() {
    if (busy || !checkoutPending) return;
    const revision = generation.current; setBusy(true); setMessage('');
    try { const id = await identity(); await restoreSavedOrder(id, revision, savedPurchase?.bundleId ?? bundleId); }
    catch (error) { if (isCurrent(revision)) showProblem(customerMessage(error, 'The saved order could not be checked. Try again; do not pay a second time.')); }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  // True when a card attempt ended without reaching Stripe and this order can
  // still be paid. Its request key is dropped then, so a retry starts a new attempt;
  // an attempt that is still saved keeps its own result.
  function cardPaymentNotStarted(value: PaymentStatus) {
    if (!ownerRef.current || value.safeToRequote === true || value.fulfillmentState !== 'unconfirmed' || !value.attempts.length
      || !value.attempts.every(attempt => attempt.state === 'failed' && !attempt.failureCode) || purchaseDetails.current?.methodCode !== 'STRIPE_CARD') return false;
    const saved = (operation: string) => sessionStorage.getItem(`pamofi.operation:customer:${ownerRef.current}:${operation}`) !== null;
    try { return saved(`order:${value.order.bundle_id}`) && !saved(`checkout:${value.order.id}`); } catch { return false; }
  }
  async function checkPayment(orderId = order?.id) {
    if (!orderId) return; const revision = generation.current; await identity();
    const read = ++paymentReads.current.sent;
    const result = await api<PaymentStatus>(`/api/orders/${orderId}/status`);
    // A slow earlier read must not replace what a later one already showed.
    if (isCurrent(revision) && read > paymentReads.current.applied) {
      const original = orderRecord.current;
      // The checkout was cancelled or replaced while this read was on its way.
      if (original?.id !== orderId) return;
      if (result.order.id !== original.id || result.order.id !== orderId || result.order.bundle_id !== original.bundle_id || result.order.price_minor !== original.price_minor || result.order.currency !== original.currency
        || !sameAgentSource(result.order.agentCheckout, original.agentCheckout)) throw new ApiError(409, 'agent_checkout_source_mismatch');
      paymentReads.current.applied = read; setFailedReads(0); orderRecord.current = result.order; setOrder(result.order);
      if (cardPaymentNotStarted(result)) { forgetSentPayment(); setPayment(null); setPaymentWatch(null); showProblem(paymentNotStartedMessage); return; }
      setPayment(result); applyEcoCashManual(result.ecocashManual);
      const paid = result.fulfillmentState === 'fulfilled' && !!result.entitlementId;
      if (paid) setRecoveryReminder(true);
      const settled = paymentIsSettled(result);
      if (settled && ownerRef.current) { clearAgentPurchase(); finishMutation(`customer:${ownerRef.current}`, `order:${result.order.bundle_id}`); finishMutation(`customer:${ownerRef.current}`, `checkout:${result.order.id}`); finishMutation(`customer:${ownerRef.current}`, 'purchase-details'); forgetSentPayment(); setCheckoutPending(false); setRedirectUrl(''); setStripePayment(null); setEcocashPayment(null); }
      if (paid && paidOrder.current !== orderId) { paidOrder.current = orderId; paymentArrived(result.simulation, paymentWatch?.kind !== 'restored'); }
      if (result.entitlementId || result.fulfillmentState === 'reversed' || result.fulfillmentState === 'pending_review') { setRedirectUrl(''); setStripePayment(null); setEcocashPayment(null); try { await refreshAccess(); await usage.refresh(); } catch (error) {
        if (isCurrent(revision)) setBundleListUnavailable(true);
        // The bundle is there. A list that could not be read says so itself and is read again.
        if (!paid || error instanceof ApiError && [401, 426].includes(error.status)) throw error;
      } }
    }
  }
  /** A payment made here has arrived: the success is shown, and the phone connects as after a cash sale or a voucher. */
  function paymentArrived(simulation: boolean, added: boolean) {
    // Somebody who has moved on to another screen meanwhile stays there.
    if (!['purchase', 'wifi', 'access'].includes(messageTab.current)) return;
    // What was said about the open checkout is over.
    setMessage(''); bringSuccess.current = capabilities.networkAccess || messageTab.current === 'purchase';
    if (!capabilities.networkAccess) return;
    setAdding(true); showSuccess(simulation ? paymentAdded.replace('Payment', 'Simulated payment') : paymentAdded);
    connectNow(added);
  }
  useEffect(() => {
    if (!awaitingPayment || !paymentWatch || busy || upgradeRequired || watching.current || document.hidden || !navigator.onLine) return;
    const at = Date.now(), interval = !codeSent && at - paymentWatch.since < paymentWatchFastMs && failedReads < paymentReadsBeforeNotice ? 0 : paymentWatchSlowMs;
    if (at - lastWatched.current < interval) return;
    watching.current = true; lastWatched.current = at;
    const revision = generation.current;
    // One failed read changes nothing. Repeated failures are shown, and a reply
    // that no later read can change stops the automatic checks.
    void checkPayment(paymentWatch.orderId).catch(error => {
      if (!isCurrent(revision) || orderRecord.current?.id !== paymentWatch.orderId) return;
      setFailedReads(count => count + 1);
      if (error instanceof ApiError && [409, 426].includes(error.status)) { setPaymentWatch(null); showProblem(customerMessage(error)); }
    }).finally(() => { watching.current = false; });
  }, [now, awaitingPayment, paymentWatch, busy, upgradeRequired]);
  useEffect(() => {
    // Time spent hidden or offline must not use up the automatic checks: a
    // customer who comes back is checked again straight away.
    const resume = () => {
      // Another tab may have changed the account meanwhile, so the next voucher asks again.
      if (document.hidden) confirmedAt.current = -Infinity;
      if (document.hidden || !navigator.onLine) return;
      lastWatched.current = 0; setNow(Date.now()); setPaymentWatch(watch => watch && { ...watch, since: Date.now() });
    };
    document.addEventListener('visibilitychange', resume); window.addEventListener('online', resume);
    return () => { document.removeEventListener('visibilitychange', resume); window.removeEventListener('online', resume); };
  }, []);
  function applyEcoCashManual(value: unknown) {
    const next = validEcoCashManual(value) ? value : null;
    setEcocashManual(next);
    // Nothing can change before a code is sent, so there is nothing to look for yet.
    if (next?.state === 'awaiting_code') setPaymentWatch(null);
  }
  function forgetSavedCheckout(value: Order) {
    if (ownerRef.current) for (const operation of [`order:${value.bundle_id}`, `checkout:${value.id}`, 'purchase-details']) finishMutation(`customer:${ownerRef.current}`, operation);
    clearAgentPurchase(); setCheckoutPending(false);
  }
  // A code can wait until morning. Its order steps aside so another bundle can be bought meanwhile.
  function leaveEcoCashOrder() {
    if (!order || ecocashManual?.state !== 'to_check') return;
    setPendingEcoCash({ ...order, ecocash_manual_state: 'to_check' }); forgetSavedCheckout(order);
    orderRecord.current = null; restoredMethod.current = ''; setOrder(null); setPayment(null); setPaymentWatch(null); setEcocashManual(null); setMessage('');
  }
  async function submitApprovalCode(code: string) {
    if (busy || !order) return '';
    const revision = generation.current, orderId = order.id; setBusy(true); setMessage('');
    try {
      await identity();
      const result = await api<{ ecocashManual: unknown }>(`/api/orders/${orderId}/ecocash-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      if (!isCurrent(revision) || orderRecord.current?.id !== orderId) return '';
      // A status read from before this answer must not bring the form back.
      paymentReads.current.applied = ++paymentReads.current.sent;
      applyEcoCashManual(result.ecocashManual); watchPayment(orderId, 'submitted'); setRecoveryReminder(true);
      // The order list finds this order from now on; nothing has to be started again.
      forgetSavedCheckout(order);
      return '';
    } catch (error) {
      if (!isCurrent(revision)) return '';
      if (error instanceof ApiError && ['ecocash_payment_closed', 'ecocash_code_being_checked'].includes(error.code)) void checkPayment(orderId).catch(() => { /* The message below already says what to do. */ });
      return customerMessage(error, 'Your code was not sent. Check your connection and send it again; you will not pay twice.');
    } finally { if (isCurrent(revision)) setBusy(false); }
  }
  // Leaving the page to pay can close it, and with it this tab's saved checkout.
  async function findPendingEcoCash(id: string, revision: number) {
    if (!capabilities.ecocashManualReview || purchaseDetails.current || orderRecord.current) return;
    const result = await api<{ customerId: string; orders: PendingOrder[] }>('/api/orders');
    if (isCurrent(revision) && result.customerId === id && Array.isArray(result.orders) && !purchaseDetails.current && !orderRecord.current) setPendingEcoCash(pendingEcoCashOrder(result.orders, Date.now()));
  }
  function openPendingEcoCash() {
    if (!pendingEcoCash || busy || order || checkoutPending) return;
    orderRecord.current = pendingEcoCash; setOrder(pendingEcoCash); setBundleId(pendingEcoCash.bundle_id); setPendingEcoCash(null); setPayment(null);
    watchPayment(pendingEcoCash.id, 'restored'); selectTab('purchase', pendingEcoCash.bundle_id); setMessage('');
  }
  async function expireUnusedQuote() {
    if (busy || !order) return;
    const revision = generation.current; setBusy(true); setMessage('');
    try {
      const id = await identity();
      const result = await api<{ orderId: string; state: string; safeToRequote: boolean; replayed: boolean }>(`/api/orders/${order.id}/expire-unused`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (result.orderId !== order.id || result.state !== 'expired_unused' || result.safeToRequote !== true) throw Error('unverified_quote_expiry');
      if (!isCurrent(revision) || ownerRef.current !== id) return;
      finishMutation(`customer:${id}`, `order:${order.bundle_id}`); finishMutation(`customer:${id}`, `checkout:${order.id}`); finishMutation(`customer:${id}`, 'purchase-details');
      if (isCurrent(revision)) { orderRecord.current = null; clearAgentPurchase(); setCheckoutPending(false); setOrder(null); setPayment(null); setRedirectUrl(''); setStripePayment(null); restoredMethod.current = ''; setEcocashManual(null); bringMessage.current = true; setMessage(ecocashManual ? 'Your order was cancelled. If you already sent the money, choose the same bundle again and enter your approval code.' : 'Your unpaid checkout was cancelled. Nothing was charged.'); }
    } catch (error) {
      if (!isCurrent(revision)) return;
      showProblem(customerMessage(error, 'PasoFi did not answer. Cancel again, or check the payment status.'));
      if (!(error instanceof ApiError) || error.status !== 409) return;
      // The payment may have gone through although this page was told otherwise, so the service is asked what became of it.
      if (error.code === 'payment_in_progress' && !ecocashManual) { setStripePayment(null); cardPaymentSent(order.id, 'submitted'); }
      await checkPayment(order.id).catch(() => { /* The message above stays. */ });
    }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  async function checkout(event: React.FormEvent) {
    event.preventDefault();
    if (!canSubmitCheckout) return;
    if (!order && !checkoutPending && capabilities.invoices) {
      const error = invoiceDeliveryError(invoiceDelivery);
      if (error) { showProblem(error); return; }
      if ((invoiceDelivery.channel === 'email' && !capabilities.invoiceEmail) || (invoiceDelivery.channel === 'sms' && !capabilities.invoiceSms)) { showProblem('Choose another way to get your invoice.'); return; }
    }
    if (!order && !checkoutPending && methodCode === 'ECOCASH' && !ecocashNumber(payerMsisdn)) { showProblem('Enter the EcoCash number that will approve this payment, for example 077 123 4567.'); return; }
    const revision = generation.current; setBusy(true); setMessage(''); setRedirectUrl(''); setStripePayment(null); setEcocashPayment(null);
    try {
      // Without Stripe's form a new order would dead-end, so check it can load first.
      if ((savedPurchase?.methodCode ?? methodCode) === 'STRIPE_CARD') {
        const slow = setTimeout(() => { if (isCurrent(revision)) setMessage('Opening the secure card form…'); }, 700);
        const reachable = await stripeFormReachable().finally(() => clearTimeout(slow));
        if (!isCurrent(revision)) return;
        if (!reachable) { showProblem(cardFormUnavailableMessage(checkoutPending)); return; }
        setMessage('');
      }
      const id = await identity(true), purchaseOwner = `customer:${id}`;
      // Restore the complete original request, including an omitted legacy invoice
      // choice. Current capabilities must never change an unresolved retry body.
      const savedDetails = sessionStorage.getItem(`pamofi.operation:${purchaseOwner}:purchase-details`);
      if (!savedDetails && agentMode) {
        if (!agentIntent || !agentQuote || !agentReady || hasEnded(agentPreview!.openUntil) || methodCode !== 'STRIPE_CARD' || siteId !== agentQuote.siteId || bundleId !== agentQuote.bundleId) throw new ApiError(409, 'agent_checkout_unavailable');
        try { bindAgentCheckout(agentIntent, id); } catch { throw new ApiError(409, 'agent_checkout_owner_changed'); }
      }
      const details: PurchaseDetails = savedDetails ? JSON.parse(JSON.parse(savedDetails).payload) : { bundleId, siteId: purchaseSiteId, methodCode, ...(agentIntent && agentQuote ? { agentCheckout: agentIntent, agentQuote } : {}), ...(methodCode === 'ECOCASH' ? { payerMsisdn: payerMsisdn.replace(/[\s-]/g, '') } : {}), ...(capabilities.invoices ? { invoiceDelivery: invoiceDeliveryPayload(invoiceDelivery) } : {}) };
      adoptPurchase(details);
      mutationIntent(purchaseOwner, 'purchase-details', details); setCheckoutPending(true); restoredMethod.current = details.methodCode;
      const savedOrder = sessionStorage.getItem(`pamofi.operation:${purchaseOwner}:order:${details.bundleId}`);
      const payload = savedOrder ? JSON.parse(JSON.parse(savedOrder).payload) : { bundleId: details.bundleId, mode: 'checkout', ...(details.agentCheckout ? { agentCheckout: details.agentCheckout } : {}), ...(details.invoiceDelivery ? { invoiceDelivery: details.invoiceDelivery } : {}) };
      if (!sameAgentCheckout(payload.agentCheckout, details.agentCheckout)) throw new ApiError(409, 'agent_checkout_source_mismatch');
      const key = mutationIntent(purchaseOwner, `order:${details.bundleId}`, payload);
      const created = await api<{ order: Order }>('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(payload) }).catch(error => {
        // The server answers these only when it holds no order for this request, so
        // keeping the request would leave nothing to continue, check or cancel.
        if (!(error instanceof ApiError) || ![404, 409].includes(error.status) || !orderRefusals.includes(error.code)) throw error;
        finishMutation(purchaseOwner, `order:${details.bundleId}`); finishMutation(purchaseOwner, 'purchase-details');
        if (isCurrent(revision)) {
          clearAgentPurchase(); setCheckoutPending(false); restoredMethod.current = ''; setCatalogueAttempt(value => value + 1);
          showProblem(['bundle_unavailable', 'site_or_bundle_unavailable'].includes(error.code) ? 'This bundle is no longer on sale. Nothing was charged. Choose another bundle.' : `${customerMessage(error)} Nothing was charged.`);
        }
        return null;
      });
      if (!created || !isCurrent(revision)) return;
      verifyOrderSource(created.order, details); orderRecord.current = created.order; setOrder(created.order);
      if (!shownPrice || created.order.price_minor !== shownPrice.priceMinor || created.order.currency !== shownPrice.currency) {
        const price = money(created.order.price_minor, created.order.currency);
        setMessage(shownPrice ? `The price of this bundle is now ${price}. Nothing has been charged. Continue to pay the new price, or cancel this checkout.` : `This checkout is for ${price}. Continue to pay that price, or cancel it.`);
        return;
      }
      const checkoutPayload = { siteId: details.siteId, methodCode: details.methodCode, ...(details.payerMsisdn ? { payerMsisdn: details.payerMsisdn } : {}) }, checkoutKey = mutationIntent(purchaseOwner, `checkout:${created.order.id}`, checkoutPayload);
      const result = await api<{ attemptId: string; state: string; failureCode?: string | null; redirectUrl: string | null; simulation: boolean; stripe?: StripePayment | null; ecocash?: EcoCashPayment | null; ecocashManual?: unknown }>(`/api/orders/${created.order.id}/checkout`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': checkoutKey }, body: JSON.stringify(checkoutPayload) });
      if (result.redirectUrl) {
        const url = new URL(result.redirectUrl);
        if (url.protocol !== 'https:' || url.username || url.password) throw Error('invalid_checkout_url');
        if (isCurrent(revision)) setRedirectUrl(url.href);
      }
      if (isCurrent(revision)) {
        setStripePayment(result.stripe??null); setEcocashPayment(result.ecocash ?? null); applyEcoCashManual(result.ecocashManual);
        // A card form still has to be completed here; every other path is decided elsewhere.
        if (!result.stripe && !result.simulation && result.state !== 'failed') watchPayment(created.order.id, 'submitted'); else setPaymentWatch(null);
        if (validEcoCashManual(result.ecocashManual)) {
          setPayment(null); setMessage('');
          if (result.ecocashManual.state === 'awaiting_code') setPaymentWatch(null); else watchPayment(created.order.id, 'submitted');
        } else if (result.state === 'failed' && result.failureCode === 'amount_too_small' && !result.stripe && !result.ecocash && !result.redirectUrl) {
          // Only the authoritative status can show that every attempt was
          // rejected before a payment existed and release the saved checkout.
          await checkPayment(created.order.id);
        } else if (result.state === 'failed' && !result.failureCode && details.methodCode === 'STRIPE_CARD' && !result.stripe && !result.redirectUrl) {
          finishMutation(purchaseOwner, `checkout:${created.order.id}`); forgetSentPayment();
          setPayment(null); showProblem(paymentNotStartedMessage);
        } else if (result.ecocash && result.state === 'failed') {
          showProblem('EcoCash declined this payment.');
          await checkPayment(created.order.id);
        } else {
          setMessage(result.ecocash?.awaitingApproval === true ? `Approve the EcoCash prompt on the phone ending ${result.ecocash.payerHint}. Enter your PIN only on your phone.` : result.ecocash ? 'PasoFi is checking your EcoCash payment. Do not pay again.' : result.stripe ? 'Complete your payment below.' : result.simulation ? 'Test checkout. No real payment.' : 'PasoFi is checking your payment. Do not pay again.');
        }
      }
    } catch (error) { if (isCurrent(revision)) showProblem(customerMessage(error, 'PasoFi did not answer. Continue the saved checkout; you will not be charged twice.')); }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  async function check() { if (busy) return; const revision = generation.current; setBusy(true); setMessage(''); try { await checkPayment(); } catch (error) { if (isCurrent(revision)) showProblem(customerMessage(error)); } finally { if (isCurrent(revision)) setBusy(false); } }
  async function mock(outcome: 'success' | 'failed') {
    if (busy || !order || capabilities.paymentMode !== 'mock') return; const revision = generation.current; setBusy(true); setMessage('');
    try { await identity(); await api(`/api/orders/${order.id}/mock-payment`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ outcome }) }); await checkPayment(); }
    catch (error) { if (isCurrent(revision)) showProblem(customerMessage(error)); }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  async function logout() {
    if (busy) return; const revision = generation.current, profile = ++profileRequest.current; setMemberEmail(null); setUnconfirmedEmail(null); setBusy(true); setLeaving(true); signingOut.current = true;
    try {
      // Ending this browser's customer session also ends a staff sign-in here.
      const staff = await signOutStaffIfSignedIn();
      const result = await signOutCustomer();
      signingOut.current = false;
      if (isCurrent(revision)) { invalidateAccount(); close(); if (!followOnesaLogout(result)) followOnesaLogout(staff); }
    } catch (error) {
      if (isCurrent(revision) && error instanceof StaffRequestOpenError) {
        showProblem(error.message);
        if (profileRequest.current === profile) { setMemberEmail(memberEmail); setUnconfirmedEmail(unconfirmedEmail); }
      } else if (isCurrent(revision)) showProblem(customerMessage(error));
    }
    finally { signingOut.current = false; if (isCurrent(revision)) { setBusy(false); setLeaving(false); } }
  }
  /** A record on this page has loaded, so the bundle list that is still missing is read now as well. */
  function serviceAnswers() { openingAnswered(); askForBundles(); }
  async function reloadBundles(more = false) {
    if (busy) return; const revision = generation.current; setBusy(true);
    try { await refreshAccess(more); await usage.refresh(); }
    catch (error) {
      if (!isCurrent(revision)) return;
      if (more || error instanceof ApiError && error.status < 500) showProblem(customerMessage(error));
      else { setBundleListUnavailable(true); showProblem(missedOpening.current = openingUnanswered); }
    }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  const paymentVerified = payment?.fulfillmentState === 'fulfilled' && !!payment.entitlementId;
  const paymentFailed = payment?.fulfillmentState === 'unconfirmed' && payment.attempts.length > 0 && payment.attempts.every(attempt => ['failed', 'reversed'].includes(attempt.state));
  const paymentBelowMinimum = paymentFailed && payment.attempts.every(attempt => attempt.state === 'failed' && attempt.failureCode === 'amount_too_small');
  // A card is only sent from its form, so a reopened card order is not a payment
  // yet. Every other method sends its request as soon as checkout is prepared.
  const paymentSent = watchKind === 'submitted' || (watchKind === 'restored' && !!payment?.attempts.length && !!savedPurchase && !['STRIPE_CARD', 'ECOCASH_MANUAL'].includes(savedPurchase.methodCode));
  const confirming = awaitingPayment && !!paymentWatch && (watchKind === 'submitted' || watchKind === 'uncertain') && now - paymentWatch.sentAt < sentDecidesMs[watchKind]
    // Here the customer still has to approve the payment somewhere else, and may not want to any more.
    && !redirectUrl && ecocashPayment?.awaitingApproval !== true;
  const paymentText = awaitingPayment && failedReads >= paymentReadsBeforeNotice ? 'PasoFi can’t check this payment right now. If you have paid, do not pay again.'
    : paymentSent && awaitingPayment ? 'Confirming your payment. Do not pay again.'
    : watchKind === 'uncertain' && confirming ? 'We could not tell whether this payment went through. Wait for the answer before you try again.'
    : watchKind === 'restored' && awaitingPayment ? payment ? 'We have not received a payment for this order. If you have just paid, wait here.' : 'Checking whether this order was paid.'
    : payment || watchKind ? 'We have not received this payment yet.' : '';
  const paymentLabel = payment?.safeToRequote === true ? 'Checkout closed' : paymentVerified ? 'Ready to connect' : payment?.fulfillmentState === 'reversed' ? 'Payment reversed' : payment?.fulfillmentState === 'pending_review' ? 'Being reviewed' : paymentBelowMinimum ? 'Payment not started' : paymentFailed ? 'Payment failed' : paymentSent ? 'Confirming payment' : watchKind === 'uncertain' && confirming || (watchKind === 'restored' && awaitingPayment && !payment) ? 'Checking payment' : 'Not paid yet';
  const paymentSettled = !!payment && paymentIsSettled(payment);
  const showContinue = !checkoutBlockedBy(payment) && !confirming;
  // A final result clears the saved idempotency keys. A retry would start a new
  // order without a fresh review. Keep an unresolved review read-only as well.
  const checkoutBlocked = !!payment && (paymentSettled || payment.fulfillmentState !== 'unconfirmed');
  const product: Product | undefined = agentQuote && tab !== 'receipt' ? { id: agentQuote.bundleId, price_minor: agentQuote.priceMinor, currency: agentQuote.currency, validity_seconds: agentQuote.validitySeconds, phones: agentQuote.phones, ...(agentQuote.allowanceType === 'time_only' ? { allowance_type: 'time_only', byte_limit: null } : { allowance_type: 'metered', byte_limit: agentQuote.byteLimit }) } : products.find(item => item.id === bundleId);
  const running = access.some(item => item.activated_at && unfinished(item, now));
  // A bundle that was added while another one runs starts after that one, whatever the phone does.
  const startsLater = access.some(item => item.id !== added && item.id !== payment?.entitlementId && item.activated_at && unfinished(item, now));
  const whenItStarts = (text: string) => startsLater ? text.replace('Its time starts when you first connect.', 'It starts when your present bundle ends.').replace('Your bundle’s time starts when you first connect.', 'Your new bundle starts when your present bundle ends.') : text;
  const bundleStart = phoneCount(product) && running ? 'Starts when your present bundle ends.' : !phoneCount(product) && product && isTimeOnly(product) ? `Starts ${access.some(item => unfinished(item, now)) ? 'after your other bundle' : bundleListUnavailable ? 'after any bundle you already have' : 'when you first connect'}, then runs without a break.` : 'Your bundle’s time starts when you first connect.';
  const catalogueLoaded = loadedCatalogue === (onlineCheckout ? 'online' : 'cash');
  // The pay button names this price. A new order at any other price stops for the
  // customer to see it before a payment is prepared.
  const shownPrice = order ? { priceMinor: order.price_minor, currency: order.currency } : product ? { priceMinor: product.price_minor, currency: product.currency } : null;
  const method = methods.find(item => item.code === methodCode);
  const minimumApplies = capabilities.paymentMode === 'production' && !capabilities.ecocashManual && !order && !checkoutPending;
  const belowOnlineMinimum = (item: Product) => minimumApplies && item.currency === 'USD' && item.price_minor < 100;
  const belowMinimum = product && belowOnlineMinimum(product);
  // Saved checkout replay uses the original method. Its offer may have left the catalogue.
  const methodEligible = !!savedPurchase || ((!agentMode || methodCode === 'STRIPE_CARD') && !!product && !belowOnlineMinimum(product) && !!method && product.currency === method.currency && product.price_minor >= method.minMinor && product.price_minor <= method.maxMinor);
  const canSubmitCheckout = !busy && !loading && !checkoutBlocked && capabilities.paymentCheckout
    && (!!order || checkoutPending || (!catalogueLoading && !catalogueError && !!purchaseSiteId && (!agentMode || agentReady)))
    && methodEligible && !!bundleId && !!(savedPurchase?.methodCode ?? methodCode) && !belowMinimum;
  function accessState(item: Entitlement, history = false) { if (item.revoked_at) return 'Reversed · unavailable'; if (!isTimeOnly(item) && BigInt(item.consumed_bytes) >= BigInt(item.byte_limit)) return 'Data used up'; if (!item.activated_at) return Date.parse(item.start_by) <= now ? 'Start deadline passed' : 'Ready · time starts when you connect'; return Date.parse(item.activated_at) + item.validity_seconds * 1000 <= now ? 'Validity ended' : history ? 'In use' : 'In use'; }
  // While a code is waiting for the agent, or its receipt is open, that is the whole screen.
  const pairingOpen = !replacingCode && !!pairing && pairingState === 'pending' && !hasEnded(pairing.openUntil);
  const titles: Record<CustomerTab, string> = { access: 'Your usage', wifi: 'Connect to Wi-Fi', history: 'History', voucher: capabilities.vouchers ? 'Redeem a voucher' : 'Vouchers paused', receipt: agentPurchaseAvailable ? 'Buy with an agent' : 'Private receipts', purchase: 'Checkout', recovery: 'Your account' };
  const subtitle = tab === 'voucher' && !capabilities.vouchers ? 'Keep your code to redeem when service resumes.' : '';
  // Main navigation owns the destinations. Only two places need a local switch,
  // and each fits on a phone without scrolling: History, and the two ways to pay
  // when both are offered.
  // Usage lives in History, next to the purchases it belongs to, and shows usage only.
  // Connecting has its own screen, opened from Home and right after buying or redeeming.
  const historyArea = tab === 'history' || tab === 'access';
  const flow = tab === 'voucher' || tab === 'receipt' || tab === 'purchase';
  const sectionLinks: { tab: CustomerTab; label: string }[] = historyArea
    ? [{ tab: 'history', label: 'Purchases' }, { tab: 'access', label: 'Usage' }]
    : (tab === 'receipt' || tab === 'purchase') && agentPurchaseAvailable && capabilities.paymentCheckout
      ? [{ tab: 'receipt', label: 'Cash with an agent' }, { tab: 'purchase', label: 'Online payment' }] : [];
  // Until the account check has an answer, nothing here speaks for or against a sign-in.
  const unknown = !!unanswered && !owner, checking = loading || unknown;
  // Signed out, both History sections show the same sign-in card, so the switch steps aside.
  const hideSwitch = historyArea && !checking && !owner;
  const sectionNavigation = sectionLinks.length > 0 && !hideSwitch && <nav className="pf-segmented" aria-label={historyArea ? 'History sections' : 'Payment options'}>{sectionLinks.map(link => <button key={link.tab} aria-current={tab === link.tab ? 'page' : undefined} className={tab === link.tab ? 'selected' : ''} onClick={() => selectTab(link.tab)}>{link.label}</button>)}</nav>;
  // At the hotspot a voucher is reached from its first page, and a purchase from the bundles as everywhere else.
  const toBundles = !!onBuyData && (!hotspotPortal || tab !== 'voucher'), back = toBundles ? onBuyData : close;
  const signedOutHere = !checking && !owner && !memberSignInRequired, noAccount = !owner || guestSession;
  // "Sign up or sign in" on the router page opens Connect to Wi-Fi. A guest with nothing left to connect must find both there.
  // The last known balance decides, so a slow check never takes the two away again;
  // while a voucher is being added it is known to be out of date.
  const balance = usage.snapshot?.customerId === owner ? usage.snapshot : null;
  const serverNow = balance ? Date.parse(balance.asOf) : now;
  const usable = !!balance && (balance.contractVersion === 2 ? balance.hasUsableAllowance === true : balance.totals.remainingBytes !== '0');
  const noBundleLeft = !!owner && !busy && !adding && !!balance && !balance.session && !balance.hold.active && !usable;
  // A cash code and its receipt are kept in this tab only. When it closed before the
  // agent confirmed the money, or adding the bundle failed, the server still lists the paid
  // voucher, so it is added now instead of asking the customer to buy again. Both requests
  // can be repeated safely, and both also work while new cash sales are paused.
  const mayBePaid = noBundleLeft && !!capabilities.invoices && capabilities.vouchers
    // A receipt that has just arrived is added at once.
    && !paidNow, lookForPaid = mayBePaid && !loading && (tab === 'wifi' || tab === 'access');
  const nextPaidLook = useRef(0), [paidFound, setPaidFound] = useState<{ saleId: string; pairingId: string } | null>(null), [paidWaiting, setPaidWaiting] = useState(false);
  // Until the first answer, nobody is told that there is nothing left.
  const paidExpected = useRef(0), [paidAsked, setPaidAsked] = useState(false), paidUnknown = mayBePaid && !paidAsked || !!paidFound;
  useEffect(() => {
    if (!lookForPaid || document.hidden || !hasEnded(nextPaidLook.current)) return;
    nextPaidLook.current = endsIn(60_000);
    const revision = generation.current;
    void api<{ invoices: { saleId?: string; pairingId?: string }[] }>('/api/customer/invoices?limit=100').then(({ invoices }) => {
      // The code that is open on this page reports its own payment. Another one may be paid for already.
      const paid = invoices.find(invoice => invoice.saleId && invoice.pairingId && !(pairingState === 'pending' && invoice.pairingId === pairing?.id));
      if (!isCurrent(revision)) return;
      if (paid) setPaidFound({ saleId: paid.saleId!, pairingId: paid.pairingId! });
      else if (usage.fresh) setPaidWaiting(false); // Neither owed nor added any more, for example after a refund.
      setPaidAsked(true);
    }).catch(() => {
      if (!isCurrent(revision)) return;
      // No answer says nothing against a bundle that is known to be ready.
      if (hasEnded(paidExpected.current)) setPaidAsked(true); else nextPaidLook.current = endsIn(paidAgainMs);
    });
  }, [lookForPaid, paidAsked, now]);
  /** The next look does not wait for its minute. `expected`: the customer goes on with a bundle that PasoFi has just called ready. */
  function askForPaid(expected = false) {
    nextPaidLook.current = 0; paidExpected.current = expected ? endsIn(automaticReconnectWaitMs) : 0; setPaidAsked(false);
  }
  useEffect(() => {
    if (!paidFound || !lookForPaid) return;
    setPaidFound(null); void redeem(undefined, undefined, { ...paidFound, found: true });
  }, [paidFound, lookForPaid]);
  // Only the answer was lost: the balance shows that the bundle has arrived.
  useEffect(() => {
    if (paidWaiting && usable && !busy) { setPaidWaiting(false); setRecoveryReminder(true); showSuccess(paidBundleReady); }
  }, [paidWaiting, usable, busy]);
  // The last bundle was never started in its 30 days. Usage says so once, in place of "No active bundle".
  const lastBundle = access.reduce<Entitlement | null>((last, item) => item.revoked_at || last && Date.parse(last.start_by) >= Date.parse(item.start_by) ? last : item, null);
  const neverStarted = balance && nextOffset === null && !usable && !balance.session && !adding && lastBundle && !lastBundle.activated_at && Date.parse(lastBundle.start_by) <= Date.parse(balance.asOf) ? lastBundle : null;
  // Only this customer's own purchases can tell a bundle bought here from a voucher that came from somewhere else.
  const [overdue, setOverdue] = useState<{ id: string; kind: 'voucher' | 'bundle' } | null>(null), asksWhatEnded = tab === 'access' && !!neverStarted && overdue?.id !== neverStarted.id;
  useEffect(() => {
    if (!asksWhatEnded || !neverStarted) return;
    const controller = new AbortController(), { id, purchased_at } = neverStarted;
    void (capabilities.invoices ? apiRead<{ invoices: { paidAt?: string | null }[] }>('/api/customer/invoices?limit=100', controller.signal) : Promise.reject(Error('unknown')))
      .then(({ invoices }) => invoices.some(({ paidAt }) => !!paidAt && !!purchased_at && Math.abs(Date.parse(paidAt) - Date.parse(purchased_at)) < 60_000) ? 'bundle' as const : 'voucher' as const)
      .catch(() => 'bundle' as const).then(kind => { if (!controller.signal.aborted) setOverdue({ id, kind }); });
    return () => controller.abort();
  }, [asksWhatEnded, neverStarted?.id]);
  // The code's bundle may be used up by now. Then the pop-up says so, and nothing here may promise more.
  useEffect(() => {
    if (!reopened || !balance) return;
    setReopened(false); if (usable || balance.session) { setRecoveryReminder(true); showSuccess(bundleBack); }
  }, [reopened, balance, usable]);
  // While a paid bundle is on its way, nothing here offers another one or another account.
  const nothingLeft = tab === 'wifi' && noBundleLeft && !paidWaiting && !paidUnknown;
  // The same voucher once more, and its bundle is over: that is the answer, and neither a sign-in nor "already added" helps.
  const again = nothingLeft && (message === addedHere || message === addedToAccount) ? access.find(item => item.id === repeated && !item.revoked_at) : undefined;
  const ended = again?.activated_at ? messageFor(new ApiError(410, 'voucher_used_up')) : again && Date.parse(again.start_by) <= Date.parse(balance!.asOf) ? messageFor(new ApiError(410, 'voucher_expired')) : '';
  const guestNothingLeft = nothingLeft && guestSession && !ended;
  // Where a bundle that is ready takes the customer next.
  const readyTab: CustomerTab = capabilities.networkAccess ? 'wifi' : 'access';
  // An order carries only its bundle ID; name it by the published terms when the catalogue has them.
  const orderTerms = (bundleId: string) => { const item = products.find(bundle => bundle.id === bundleId); return item ? bundleTerms(item, item.validity_seconds) : planName(bundleId); };
  const ecocashStep = ecocashManual && !['cancelled', 'reversed'].includes(ecocashManual.state) && !checkoutBlocked && !paymentVerified ? ecocashManual : null;
  const ecocashLabel = ecocashStep?.state === 'to_check' ? 'Being checked' : ecocashStep?.state === 'not_found' ? 'Payment not found' : ecocashStep?.state === 'confirmed' ? 'Payment received' : 'Not paid yet';
  // Only a guest's window gets lost. An account is opened by signing in, and a code never opens it.
  const returnCode = owner && guestSession && capabilities.vouchers ? returnCodeOf(access, serverNow) : null, openedPhones = sharedPhones(balance);
  // A bundle paid by card or EcoCash has no code, so a guest brings it to the other phones with an account.
  const onlyByAccount = !!owner && guestSession && !returnCode && access.some(item => unfinished(item, serverNow) && (phoneCount(item) ?? 1) > 1);
  // Somebody with a code keeps the bundle with it. Only a code that is not enough by itself leaves the reminder, and never beside it.
  const keepReminder = (recoveryReminder || onlyByAccount) && owner && guestSession && !ended && !returnCode?.alone && <OnesaCustomerSignIn keep={readyTab === 'wifi' ? '/#wifi' : '/#usage'} otherPhones={onlyByAccount} guest />;
  const orderCard = order && <div className={`payment-status customer-payment-status ${paymentVerified ? 'is-confirmed' : payment?.fulfillmentState === 'reversed' || paymentFailed ? 'is-reversed' : ''}`}>
    <span className="customer-status-tag">{ecocashStep ? ecocashLabel : paymentLabel}</span>
    <h4>{orderTerms(order.bundle_id)} · {money(order.price_minor, order.currency)}</h4>
    <small>Order {order.id.slice(0, 8)}{order.agentCheckout ? ` · Agent checkout · ${order.agentCheckout.siteName}` : ''}</small>
    {paymentVerified ? <>
      <SuccessMark />
      <p role="status" ref={paidSign} tabIndex={-1}>{whenItStarts(`${payment.simulation ? 'Simulated payment' : 'Payment'} received. Your bundle’s time starts when you first connect.`)}</p>
      <button className="primary" onClick={() => connectNow(false)}>{capabilities.networkAccess ? 'Connect to Wi-Fi' : 'View my bundle'}<CustomerGlyph name="arrow" /></button>
      {keepReminder}
    </> : ecocashStep ? <EcoCashPay payment={ecocashStep} busy={busy} submit={submitApprovalCode} copy={text => navigator.clipboard.writeText(text)} support={<WhatsAppLink label="Chat on WhatsApp" />} />
      : payment ? <p role="status">{payment.safeToRequote === true ? 'This checkout is closed. Nothing was charged.' : payment.fulfillmentState === 'reversed' ? 'This payment was reversed, so its bundle can no longer be used.' : payment.fulfillmentState === 'pending_review' ? 'This payment is being reviewed. Do not pay again; ask an agent for help if you need to get online now.' : paymentBelowMinimum ? 'This bundle costs too little to pay by card. Nothing was charged. Choose a larger one or pay cash with an agent.' : paymentFailed ? 'This payment did not go through.' : paymentText}</p>
      : paymentText ? <p role="status">{paymentText}</p> : null}
    {!checkoutBlocked && ecocashStep?.state !== 'awaiting_code' && <button className="secondary" disabled={busy} onClick={check}>Check payment now</button>}
    {payment?.fulfillmentState === 'pending_review' && <button className="secondary" disabled={busy} onClick={check}>Check payment now</button>}
    {capabilities.paymentMode === 'mock' && !checkoutBlocked && <div className="purchase-actions"><button className="secondary" disabled={busy} onClick={() => mock('success')}>Simulate successful payment</button><button className="secondary" disabled={busy} onClick={() => mock('failed')}>Simulate failed payment</button></div>}
    {owner && capabilities.invoices && paymentVerified && <InvoiceDownload scope="customer" ownerKey={owner} verify={identity} orderId={order.id} disabled={busy} />}
    {ecocashStep?.state === 'to_check' && <button className="text-button" disabled={busy} onClick={leaveEcoCashOrder}>Buy another bundle</button>}
    {!checkoutBlocked && (ecocashStep ? ['awaiting_code', 'not_found'].includes(ecocashStep.state) && <div className="quote-expiry"><p>{ecocashStep.state === 'awaiting_code' ? 'Cancel only if you have not sent the money.' : 'Cancel only if you never sent the money.'}</p><button className="secondary" disabled={busy} onClick={expireUnusedQuote}>Cancel this order</button></div>
      : !confirming && <div className="quote-expiry"><p>This price is held until {localDate(order.quote_expires_at)}.</p><button className="secondary" disabled={busy} onClick={expireUnusedQuote}>Cancel this unpaid checkout</button></div>)}
    {paymentSettled && <button className="secondary" disabled={busy} onClick={() => { orderRecord.current = null; clearAgentPurchase(); setOrder(null); setPayment(null); setPaymentWatch(null); setRedirectUrl(''); setStripePayment(null); setEcocashManual(null); restoredMethod.current = ''; setInvoiceDelivery({ channel: 'download' }); setMessage(''); }}>Buy another bundle</button>}
  </div>;
  // The balance above tells everything about one bundle that is not over. A list repeats it only under History.
  const onlyBundle = balance && access.length === 1 && nextOffset === null && !bundleListUnavailable && unfinished(access[0], serverNow) && bundlesIn(balance) === 1 ? access[0] : undefined;
  const bundleList = (history = false) => upgradeRequired || (!history && access.length === 0 && !bundleListUnavailable) ? null : <section className="workspace-card customer-bundles-panel">
    <div className="workspace-section-head"><div><h3>{history ? 'Bundle history' : 'Your bundles'}</h3></div>{owner && (history || bundleListUnavailable) && <button className="text-button" disabled={busy} onClick={() => reloadBundles()}>Refresh bundles</button>}</div>
    {bundleListUnavailable && <p className="notice" role="status">Your bundle list could not be refreshed.</p>}
    {access.length === 0 ? !bundleListUnavailable && <div className="customer-empty-state"><span className="customer-empty-icon"><CustomerGlyph name="history" /></span><h4>No bundle activity yet.</h4></div> : <ul className="access-list customer-bundle-list" ref={accessList}>{access.map(item => <li key={item.id} data-entitlement-id={item.id}>
      <div className="customer-bundle-row"><span className="customer-record-icon"><CustomerGlyph name="wifi" /></span><div><strong>{bundleTerms(item, item.validity_seconds)}</strong><span>{accessState(item, history)}</span></div></div>
      <small>{dataAmount(item.consumed_bytes)} used · {item.activated_at ? `Activated ${localDate(item.activated_at)}` : `Start by ${localDate(item.start_by)}`}</small>
    </li>)}</ul>}
    {nextOffset !== null && <button className="secondary" disabled={busy} onClick={() => reloadBundles(true)}>Show more bundles</button>}
  </section>;
  const codeOnConnect = returnCode && (returnCode.shared || !!paidCode && access.some(item => item.id === paidCode && item.returnCode));
  // Connect to Wi-Fi shows no balance card, so the connection panel carries the balance state and the way to buy.
  const returnCodeLine = returnCode && <ReturnCode key={returnCode.code} code={returnCode.code} alone={returnCode.alone} copy={text => navigator.clipboard.writeText(text)} />;
  // The bundle may be online on another phone. Then "Your bundle is back" is not the first thing to know. It waits until this phone has it, also while the Wi-Fi moves.
  // Only then is it a success with a tick.
  const onlineHere = balance?.session?.connected === true && thisPhone === 'yes', endsElsewhere = !!balance?.session && !onlineHere && (balance.session.connected || balance.session.disconnectRequested);
  if (message !== bundleBack || onlineHere) backWaits.current = false; else if (endsElsewhere) backWaits.current = true;
  const notOnlineHere = tab === 'wifi' && backWaits.current, good = message === success && (message !== bundleBack || onlineHere);
  const firstUsedLine = firstUsed && message === bundleBack && <p className="customer-first-used">{openedPhones && `This bundle works on ${phonesAtOnce(openedPhones.allowed)}. `}First used on {firstUsed}. Not you? Please <a href="tel:+263715092221">call PasoFi</a>.</p>;
  const connectionPanel = owner && !upgradeRequired && <NetworkAccess customerId={owner} capabilities={capabilities} usage={usage.snapshot} fresh={usage.fresh} unverified={usage.unconfirmed || usage.status === 'offline'} lineLost={usage.lineLost} refreshing={usage.refreshing} refresh={usage.refresh} bundleComing={busy || adding || paidUnknown} onUpgradeRequired={() => setUpgradeRequired(true)} onBuyData={buyData} reconnect={reconnect} onReconnectHandled={onReconnectHandled} connect={connect} onConnectHandled={() => setConnect(null)} endGuest={endGuest} thisPhone={thisPhone} onNotThisPhone={notThisPhone} onOnline={() => setMessage(shown => shown === success && shown !== bundleBack && !startsLater ? '' : shown)} back={message === bundleBack || !!message && startsLater && good} />;
  // Home and Account say it. The hotspot's own site opens here, so only there it is said on this page as well.
  const confirmLine = hotspotPortal && owner && unconfirmedEmail && <ConfirmEmail short key={unconfirmedEmail} email={unconfirmedEmail} />;
  // In the iPhone's Wi-Fi sign-in window a Safari purchase is invisible: the window
  // keeps its own cookies. Send the customer to Safari, where the bundle is, with a
  // link that carries only the hotspot id and runs Reconnect there.
  // One refused voucher code opens an empty session in the window, and the bundle is still in Safari.
  const iphoneSheet = !checking && !memberSignInRequired && tab === 'wifi' && (!owner || guestNothingLeft) && iphoneSignInWindow();
  const neverHadBundle = iphoneSheet && access.length === 0;
  // A window that has never had a bundle, perhaps because the phone closed the one that did.
  const emptyWindow = !checking && !memberSignInRequired && !bundleListUnavailable && access.length === 0 && (!owner || guestNothingLeft);
  const safariReconnect = iphoneSheet ? reconnectLink(location.origin, reconnect?.nas ?? readHotspotHint()?.nas ?? null, reconnect?.via ?? null) : '';
  async function copySafariLink() {
    try { await navigator.clipboard.writeText(safariReconnect); setSafariLink('copied'); }
    catch { setSafariLink('manual'); }
  }
  // Purchases are under History and vouchers on Home, so Account does not repeat them.
  const accountLinks = <nav className="customer-account-links" aria-label="More from your account"><ul>
      <li><a href="#help"><CustomerGlyph name="help" /><span>Help</span><CustomerGlyph name="arrow" /></a></li>
      <li><a href="#terms"><CustomerGlyph name="document" /><span>Service terms</span><CustomerGlyph name="arrow" /></a></li>
      <li><a href="#privacy"><CustomerGlyph name="shield" /><span>Privacy</span><CustomerGlyph name="arrow" /></a></li>
    </ul></nav>;
  // A payment made on this very page is followed here and connects by itself, so the card stays out of its way.
  const showReady = !!readyBundle && !!owner && !upgradeRequired && (tab === 'receipt' ? readyBundle.redeemed || !pairing && !receipt : tab === 'purchase' && !paymentSent && !paymentVerified);
  const feedbackLine = message && <p ref={feedback} tabIndex={-1} key={message === failure.text ? `failed-${failure.times}` : good ? message : 'message'} className={message === failure.text ? 'feedback feedback-failed' : message === problem || ended ? 'feedback feedback-problem' : good ? 'feedback feedback-success' : 'feedback'} role="status">{message === failure.text ? <FailureMark /> : good && <SuccessMark />}{ended || whenItStarts(message)}</p>;
  return <section className="workspace customer-workspace" aria-labelledby="customer-heading" aria-busy={busy || loading} data-screen={tab}>
    {upgradeRequired && <AllowanceUpgrade owner={owner} verify={identity} invalid={invalidateAccount} recover={() => selectTab('recovery')} invoices={owner && capabilities.invoices ? <section className="workspace-card"><h3>Your paid invoices</h3><InvoiceHistory key={owner} scope="customer" ownerKey={owner} verify={identity} /></section> : null} />}
    {flow && <button className="pf-back" onClick={back} aria-label={toBundles ? 'Back to bundles' : 'Back'}><CustomerGlyph name="back" /><span>{toBundles ? 'Bundles' : 'Back'}</span></button>}
    <div className="purchase-head customer-page-heading"><div><h2 id="customer-heading" tabIndex={-1} ref={heading}>{titles[tab]}</h2>{subtitle && <p>{subtitle}</p>}</div></div>
    {showReady && <ReadyBundle bundle={readyBundle} connect={() => { askForPaid(true); connectNow(true); }} />}
    {sectionNavigation}
    {(loading || askingWhere) && <div className="customer-loading" role="status"><span className="customer-loading-dot" />Checking your account…</div>}
    {unknown && !loading && <p className="feedback feedback-problem" role="status">{unanswered}</p>}
    {/* Above the sign-in, which is not for everyone who reads it. */}
    {message === guestEndedText && !askingWhere && feedbackLine}
    {!checking && !owner && memberSignInRequired && !askingWhere && movedText.current && <p className="notice" role="status">{movedText.current}</p>}
    {/* Account offers it also while nobody knows who is here: it is the place to sign in, and asks before anything is given up. */}
    {!loading && (!unknown || tab === 'recovery') && ((tab === 'recovery' && guestSession) || guestNothingLeft || (!owner && (memberSignInRequired || tab === 'recovery' || tab === 'access' || tab === 'wifi' || tab === 'history'))) && <OnesaCustomerSignIn prominent reserve account guest={guestSession} sharesCode={returnCode?.shared} connecting={tab === 'wifi'} otherwise={tab === 'recovery' && accountLinks} />}
    {/* Agents look for their sign-in where everyone signs in. */}
    {(!loading || staffEntryDue) && tab === 'recovery' && (!owner || guestSession) && onStaff && <StaffEntry open={onStaff} />}
    {tab === 'wifi' && emptyWindow && capabilities.vouchers && <section className="workspace-card customer-voucher-back">
      <p>Have a code?</p>
      <button className="secondary" onClick={() => selectTab('voucher')}>Enter voucher code</button>
    </section>}
    {iphoneSheet && <aside className="notice customer-captive-notice customer-safari-reconnect" aria-label="Reconnect from Safari">
      <strong>Bought or redeemed in Safari? Reconnect there.</strong>
      <ol>
        <li>Tap <b>Copy link for Safari</b>.</li>
        <li>Tap <b>Cancel</b>, then <b>Use Without Internet</b>.</li>
        <li>Open Safari, touch and hold the address bar, then tap <b>Paste and Go</b>. PasoFi connects this phone.</li>
      </ol>
      <button className="primary" onClick={() => void copySafariLink()}>Copy link for Safari</button>
      {safariLink === 'copied' && <p role="status">Link copied.</p>}
      {safariLink === 'manual' && <label>Copy this link<input readOnly autoComplete="off" value={safariReconnect} onFocus={event => event.target.select()} /></label>}
    </aside>}
    {capabilities.demo && <p className="notice customer-demo-notice">Demonstration. Nothing here is really paid, sent or connected.</p>}
    {paidWaiting && <p className="feedback feedback-problem" role="status">{paidBundleWaiting}</p>}
    {message !== guestEndedText && !(notOnlineHere && message === bundleBack) && feedbackLine}
    {!notOnlineHere && firstUsedLine}
    {!loading && !owner && memberSignInRequired && !askingWhere && <p className="notice customer-session-notice">
      {!movedText.current && 'You are signed out. '}<button className="text-button" disabled={busy} onClick={logout}>Continue without signing in</button>
    </p>}
    {showPurchaseOptions && <>
      {catalogueLoading && <p role="status">Loading purchase options…</p>}
      {catalogueError && <div className="notice"><p role="alert">Purchase options could not be loaded.</p><button className="secondary" disabled={busy || catalogueLoading} onClick={() => { if (message === problem) setMessage(''); setProblem(''); setCatalogueAttempt(value => value + 1); askWhoIsHere(); }}>Retry purchase options</button></div>}
      {catalogueLoaded && !products.length && <div className="notice"><p role="status">No bundles are available to buy yet.</p><button className="secondary" disabled={busy} onClick={() => { setCatalogueAttempt(value => value + 1); askWhoIsHere(); }}>Refresh purchase options</button></div>}
    </>}
    {catalogueLoaded && bundleId && !product && showPurchaseOptions && <p className="notice" role="status">{checkoutPending || order ? 'This bundle is no longer sold. Check your saved purchase before you pay again.' : 'This bundle is no longer sold. Choose another one.'}</p>}
    {(checkoutPending || ecocashStep) && tab !== 'purchase' && <button className="customer-pending-checkout" onClick={() => selectTab('purchase')}><CustomerGlyph name="receipt" /><span><strong>{ecocashStep ? pendingEcoCashText(ecocashStep.state).title : 'Your checkout is saved'}</strong><small>{ecocashStep ? pendingEcoCashText(ecocashStep.state).detail : 'Finish or cancel it first.'}</small></span><CustomerGlyph name="arrow" /></button>}
    {(referencePending || pairingOpen) && !flow && !upgradeRequired && <button className="customer-pending-checkout" onClick={() => { const bundle = codeBundleId || selection; setBundleId(bundle); selectTab('receipt', bundle); }}><CustomerGlyph name="receipt" /><span><strong>Your cash purchase is waiting</strong><small>Show your code to the agent, or cancel it.</small></span><CustomerGlyph name="arrow" /></button>}
    {pendingEcoCash && !order && !checkoutPending && !upgradeRequired && <button className="customer-pending-checkout" disabled={busy} onClick={openPendingEcoCash}><CustomerGlyph name="receipt" /><span><strong>{pendingEcoCashText(pendingEcoCash.ecocash_manual_state).title}</strong><small>{pendingEcoCashText(pendingEcoCash.ecocash_manual_state).detail}</small></span><CustomerGlyph name="arrow" /></button>}

    {tab === 'access' && owner && <>
      <LiveUsage usage={usage} only={onlyBundle && !isTimeOnly(onlyBundle) ? onlyBundle : undefined} neverStarted={neverStarted && overdue?.id === neverStarted.id ? messageFor(new ApiError(410, overdue.kind === 'voucher' ? 'voucher_expired' : 'bundle_expired')) : ''}>
        <PhonesOnBundle usage={usage} connect={capabilities.networkAccess ? () => connectNow(false) : undefined} endGuest={endGuest} />
      </LiveUsage>
      {returnCodeLine}
      {(readyTab === 'access' || onlyByAccount) && !returnCode && keepReminder}
      {!onlyBundle && bundleList()}
      {!guestSession && <CustomerActivity connection={connectionKey} owner={owner} verify={identity} invalid={invalidateAccount} onLoaded={serviceAnswers} onUpgradeRequired={() => setUpgradeRequired(true)} />}
    </>}
    {tab === 'access' && !checking && (!owner || balance && !usable && !balance.session && access.length === 0) && <ThisPhonesBundle />}

    {/* Right after signing up there is nothing to connect with, and the line would sit below the screen. */}
    {tab === 'wifi' && <>
      {nothingLeft && confirmLine}
      {/* "You have no data left. Buy a bundle" would be wrong for someone whose bundle is in Safari. */}
      {owner && !neverHadBundle && !paidWaiting && <div className="customer-detail-grid">{connectionPanel}</div>}
      {notOnlineHere && firstUsedLine}
      {codeOnConnect ? returnCodeLine : keepReminder}
      {!nothingLeft && confirmLine}
      {(signedOutHere || neverHadBundle) && <button className="text-button customer-browse-link" onClick={buyData}>Browse bundles<CustomerGlyph name="arrow" /></button>}
    </>}

    {/* History mounts while the account check runs so its requests start early, but stays
        hidden until that check ends: the status line above is then replaced, not pushed away. */}
    {tab === 'history' && <div className="customer-history-body" hidden={loading}><CustomerActivity gate owner={owner} verify={identity} invalid={invalidateAccount} onLoaded={serviceAnswers} onUpgradeRequired={() => setUpgradeRequired(true)}>
      {owner && capabilities.invoices && <InvoiceHistory key={owner} scope="customer" ownerKey={owner} verify={identity} redeeming={busy} onViewReceipt={capabilities.cashReceiptRecovery ? viewPaidReceipt : undefined} onRedeem={capabilities.vouchers ? (saleId, pairingId) => { void redeem(undefined, undefined, {saleId, pairingId}); } : undefined} />}
      {receipt && <section className="customer-history-record"><div><h3>{receipt.sale.simulation ? 'Latest demo receipt' : 'Latest agent receipt'}</h3><strong>{money(receipt.sale.priceMinor, receipt.sale.currency)} · {bundleTerms(receipt.sale, receipt.sale.validitySeconds)}</strong><small>{receipt.sale.siteName} · {cashDescription(receipt.sale.payment, receipt.sale.simulation)}</small></div><div className="customer-history-record-actions"><button className="secondary" onClick={() => selectTab('receipt')}>View private receipt</button>{owner && capabilities.invoices && <InvoiceDownload scope="customer" ownerKey={owner} verify={identity} saleId={receipt.sale.id} disabled={busy} />}</div></section>}
      {order && <section className="customer-history-record"><div><h3>Recent checkout <span className="customer-status-tag">{paymentLabel}</span></h3><strong>{money(order.price_minor, order.currency)} · {orderTerms(order.bundle_id)}</strong><small>Order {order.id.slice(0, 8)}</small></div><div className="customer-history-record-actions"><button className="secondary" onClick={() => selectTab('purchase')}>View checkout status</button>{owner && capabilities.invoices && paymentVerified && <InvoiceDownload scope="customer" ownerKey={owner} verify={identity} orderId={order.id} disabled={busy} />}</div></section>}
      {(owner || access.length > 0) && bundleList(true)}
    </CustomerActivity>{owner && guestSession && <OnesaCustomerSignIn prominent reserve account besidePurchases guest sharesCode={returnCode?.shared === true} />}</div>}

    {tab === 'voucher' && !upgradeRequired && <section className="workspace-card customer-voucher-card">
      {!capabilities.vouchers ? <div className="customer-voucher-paused"><p className="notice" role="status">Voucher redemption is currently paused.</p><button className="secondary" onClick={buyData}>Browse bundles</button></div>
        : <VoucherForm code={voucherCode} onCode={code => { setVoucherCode(code); if (message === voucherFormatMessage) setMessage(''); }} invalid={message === voucherFormatMessage} busy={busy} camera={windowMayFilm()}
          blocked={captiveBrowser() ? undefined : 'The camera is blocked. Allow the camera for this website in your browser, then scan again. Or enter the code.'}
          onSubmit={redeem} onScanned={code => { setVoucherCode(code); void redeem(undefined, undefined, undefined, code); }} onProblem={text => text ? showProblem(text) : setMessage('')} />}
      {capabilities.vouchers && !checking && (!owner || guestSession) && !memberSignInRequired && <div className="customer-voucher-account">{(!returnCode?.shared || accountKnown()) && <span>Have an account? Sign in first.</span>}<OnesaCustomerSignIn compact reserve guest={guestSession} sharesCode={returnCode?.shared === true} /></div>}
      <div className="customer-private-note"><CustomerGlyph name="shield" /><span>Keep your code private.{owner && !guestSession ? '' : ' It opens your bundle on any phone.'}</span></div>
    </section>}
    {tab === 'voucher' && !upgradeRequired && capabilities.vouchers && !loading && !memberSignInRequired && owner && <p className="customer-signin-alt"><button type="button" className="text-button" onClick={() => selectTab('access')}>View my bundles</button></p>}

    {tab === 'receipt' && !upgradeRequired && <div className={agentPurchaseAvailable ? 'customer-checkout-layout' : undefined}><section className="workspace-card customer-agent-checkout">
      {!agentCashPairingAvailable && !savedPairing ? <div className="notice"><p role="status">{agentPurchaseAvailable ? 'Codes for agents are temporarily unavailable. Ask a PasoFi agent.' : 'Cash purchases are currently paused.'}</p><button className="secondary" onClick={() => selectTab('history')}>View purchase history</button></div> : <>{!pairingOpen && <><fieldset className="form-grid" disabled={busy || savedPairing || catalogueLoading || catalogueError}><label>Cash bundle<select value={bundleId} onChange={event => chooseBundle(event.target.value)}><option value="">Choose a bundle</option>{products.map(item => <option key={item.id} value={item.id}>{isTimeOnly(item) ? 'Unlimited' : allowanceDataLabel(item)} · {bundleDuration(item.validity_seconds)} · {money(item.price_minor, item.currency)}</option>)}</select></label></fieldset><button className="primary" disabled={busy || (!savedPairing && (!agentCashPairingAvailable || catalogueLoading || catalogueError || !product)) || pairingOpen} onClick={pair}>{savedPairing && !pairing ? 'Get my code again' : 'Get a code for the agent'}<CustomerGlyph name="arrow" /></button>{product && <p>{phoneCount(product) && <span className="customer-cash-phones">{phonesAtOnce(phoneCount(product)!)}. </span>}{bundleStart}</p>}</>}{pairing && codeBundleId === selection && pairingState !== 'cancelled' && <div className="pairing-card">{pairingOpen && <span>SHOW THIS TO YOUR AGENT</span>}{pairingOpen && <div className="pairing-qr"><QRCodeSVG value={cashCodeUrl(pairing.code)} size={192} level="M" marginSize={2} title="QR code for your agent" /></div>}{pairingOpen && <strong>{pairing.code}</strong>}<small>{pairingState === 'pending' && !hasEnded(pairing.openUntil) ? 'Waiting for the agent · works for 5 minutes' : pairingState === 'ready' ? 'Receipt ready' : 'Code expired · get a new code'}</small>{pairing.quote && <p>{money(pairing.quote.priceMinor, pairing.quote.currency)}<br />{allowanceDataLabel(pairing.quote)} · {bundleDuration(pairing.quote.validitySeconds)}{phonesAfter(pairing.quote)}</p>}{referencePending && <button className="secondary" disabled={busy} onClick={cancelReference}>Cancel this code</button>}</div>}</>}
      {receipt && <div className="private-receipt"><div className="customer-receipt-heading"><CustomerGlyph name="receipt" /><h4>{receipt.sale.simulation ? 'Demo receipt' : 'Your receipt'}</h4></div><p>{receipt.sale.siteName} · {money(receipt.sale.priceMinor, receipt.sale.currency)}</p><p>{allowanceDataLabel(receipt.sale)} · {bundleDuration(receipt.sale.validitySeconds)}{phonesAfter(receipt.sale)} · Start by {localDate(receipt.sale.startBy)}</p><p className="cash-evidence">{cashDescription(receipt.sale.payment, receipt.sale.simulation)}</p>{!receipt.voucher.code && <p className="notice">{receipt.voucher.state === 'refunded' ? 'The agent recorded a cash refund for this sale.' : 'This voucher is withdrawn. The agent still has to return your cash.'}</p>}{receipt.voucher.state === 'redeemed' && <p className="notice">You have already redeemed this voucher.</p>}{receipt.voucher.code && receipt.voucher.state !== 'redeemed' && Date.parse(receipt.sale.startBy) < now && <p className="notice">This voucher has expired.</p>}<label>Private voucher<input readOnly value={receipt.voucher.code} autoComplete="off" /></label><button className="primary" disabled={busy || !capabilities.vouchers || !receiptVoucherAvailable(receipt, now)} onClick={() => redeem(undefined, receipt.voucher.code)}>Redeem this receipt's voucher</button><small>Receipt reference: {receipt.sale.id}</small>{owner && capabilities.invoices && <InvoiceDownload scope="customer" ownerKey={owner} verify={identity} saleId={receipt.sale.id} disabled={busy} />}</div>}
    </section>{agentPurchaseAvailable && !pairingOpen && !receipt && product && <aside className="workspace-card customer-order-summary has-bundle"><span className="customer-record-icon"><CustomerGlyph name="wifi" /></span><h3>{isTimeOnly(product) ? 'Unlimited bundle' : 'Data bundle'}</h3><strong className="customer-summary-data">{isTimeOnly(product) ? 'Unlimited data' : <>{allowanceDataLabel(product).slice(0, -3)}<small>GB</small></>}</strong><p>{bundleDuration(product.validity_seconds)}{phonesAfter(product)}</p><div className="customer-summary-price"><span>Cash price</span><strong>{money(product.price_minor, product.currency)}</strong></div></aside>}</div>}

    {tab === 'purchase' && !upgradeRequired && <section className="workspace-card customer-payment-card">
      {agentEntry && !order && !checkoutPending && <div className="notice customer-agent-offer" role="status">
        <h4>Agent checkout</h4>
        {'error' in agentEntry ? <p>{messageFor(new ApiError(400, agentEntry.error))}</p> : agentPreviewLoading ? <p>Checking your agent’s offer…</p> : agentPreviewError ? <p>{agentPreviewError}</p> : agentPreview ? <>
          <p><strong>{agentPreview.checkout.quote.siteName}</strong></p>
          <p>{money(agentPreview.checkout.quote.priceMinor, agentPreview.checkout.quote.currency)} · {allowanceDataLabel(agentPreview.checkout.quote)} · {bundleDuration(agentPreview.checkout.quote.validitySeconds)}{phonesAfter(agentPreview.checkout.quote)}</p>
          <p>{agentPreview.checkout.simulation ? 'Simulation offer. No real payment is taken. ' : ''}This offer is open for 15 minutes.</p>
          {!agentReady && <p>{agentPreview.checkout.status === 'claimed' ? 'This offer is already in use. Continue where you started it.' : agentPreview.checkout.status === 'expired' || hasEnded(agentPreview.openUntil) ? 'This offer has expired. Ask your agent for a new link.' : 'This offer is not available. Ask your agent.'}</p>}
        </> : null}
        <div className="purchase-actions">{'intent' in agentEntry && <button type="button" className="secondary" disabled={busy || agentPreviewLoading} onClick={() => setAgentPreviewAttempt(value => value + 1)}>Retry offer check</button>}
        <button type="button" className="text-button" disabled={busy} onClick={() => { clearAgentCheckout(); setAgentEntry(null); setAgentPreview(null); }}>Remove agent link</button></div>
      </div>}

      {!agentMode && capabilities.staffSales && !(agentPurchaseAvailable && capabilities.paymentCheckout) && <div className="cash-path"><span className="customer-record-icon"><CustomerGlyph name="receipt" /></span><h3>Buy from a PasoFi agent</h3>{capabilities.receiptPairing && <button className="primary" onClick={() => selectTab('receipt')}>Get a code for the agent</button>}</div>}
      {!stripePayment && orderCard}{!order && capabilities.paymentMode === 'mock' && <h3>Optional online payment simulation</h3>}
      {!capabilities.paymentCheckout ? <p className="notice">You cannot pay online here yet. Do not send EcoCash money.</p> : <>
        {stripePayment && owner && order && <StripeCheckout key={order.id} payment={stripePayment} wallet={cardWallet} owner={owner} amount={money(order.price_minor,order.currency)} disabled={busy || confirming} verify={identity} onReady={setCardReady} onBusy={value=>{if(ownerRef.current===owner)setBusy(value);}} onSubmitted={async()=>{if(ownerRef.current!==owner)return;setStripePayment(null);cardPaymentSent(order.id,'submitted');setMessage('');await checkPayment();}} onUncertain={()=>{if(ownerRef.current===owner)cardPaymentSent(order.id,'uncertain');}}/> }
        <form className="form-grid" onSubmit={checkout}><fieldset hidden={!!order} disabled={busy || !!order || checkoutPending || catalogueLoading || catalogueError}><PurchaseContextNotice show={!purchaseSiteLocked && !purchaseSiteId && catalogueLoaded} loading={purchaseContext.loading || catalogueLoading} retry={() => setCatalogueAttempt(value => value + 1)} /><label>Bundle<select required disabled={agentMode} value={product && belowOnlineMinimum(product) ? '' : bundleId} onChange={event => { setBundleId(event.target.value); onNavigate?.('purchase', event.target.value); }}><option value="">Choose a bundle</option>{agentQuote && !products.some(item => item.id === agentQuote.bundleId) && <option value={agentQuote.bundleId}>{bundleTerms(agentQuote, agentQuote.validitySeconds)}</option>}{products.map(item => <option key={item.id} value={item.id} disabled={belowOnlineMinimum(item)}>{bundleTerms(item, item.validity_seconds)} · {money(item.price_minor, item.currency)}{belowOnlineMinimum(item) ? agentPurchaseAvailable ? ' · cash only' : ' · not online' : ''}</option>)}</select></label>
          {belowMinimum && <p className="notice" role="status" id="minimum-notice">
            This bundle costs {money(product.price_minor, product.currency)}. Online payments start at {money(100, 'USD')}. Choose another bundle{agentPurchaseAvailable ? <> or <button type="button" className="text-button" onClick={() => selectTab('receipt', product.id)}>pay cash with an agent</button></> : ''}.
          </p>}
          {product && !belowMinimum && <div className="summary-tile"><strong>{money(product.price_minor, product.currency)}</strong><span>{allowanceDataLabel(product)} · {bundleDuration(product.validity_seconds)}{phonesAfter(product) || (checking || noAccount ? '' : ' · Works on all your devices, one at a time')}</span>{(isTimeOnly(product) || phoneCount(product) && running) && <p>{bundleStart}</p>}</div>}
          <PaymentChoices methods={methods} wallet={deviceWallet} value={methodCode} chosen={cardWallet} loading={methodsLoading} disabled={methodsLoading || methodsFailed || !methods.length} describedBy={belowMinimum ? 'minimum-notice' : methodsFailed || (!methodsLoading && purchaseSiteId && bundleId && !methods.length) ? 'payment-method-status' : undefined} ecocashSoon={!agentMode && !capabilities.ecocashManual && !capabilities.ecocashManualReview && !capabilities.ecocashCheckout} onChoose={(code, wallet) => { setMethodCode(code); setCardWallet(wallet); }} />{methodsFailed && <div id="payment-method-status" className="notice" role="status"><p>Payment methods could not be loaded.</p><button type="button" className="secondary" onClick={() => setMethodsAttempt(value => value + 1)}>Retry payment methods</button></div>}{!belowMinimum && !methodsLoading && !methodsFailed && purchaseSiteId && bundleId && methods.length === 0 && <p id="payment-method-status" className="notice" role="status">{methodsUnavailable || 'No online payment method is currently available for this bundle.'} Choose another bundle{agentPurchaseAvailable ? ' or pay cash with an agent' : ''}.</p>}
          {methodCode === 'ECOCASH' && <><label>EcoCash number<input type="tel" inputMode="tel" autoComplete="tel" required maxLength={16} value={payerMsisdn} onChange={event => setPayerMsisdn(event.target.value)} aria-describedby="ecocash-pin-note" placeholder="077 123 4567" /></label><small id="ecocash-pin-note">PasoFi never asks for your EcoCash PIN.</small></>}
          {capabilities.invoices && <InvoiceDeliveryFields value={invoiceDelivery} onChange={value => { setInvoiceDelivery(value); }} disabled={busy || !!order || checkoutPending} emailEnabled={capabilities.invoiceEmail} smsEnabled={capabilities.invoiceSms} showUnavailableSms={false} />}
        </fieldset>{showContinue && !cardReady && !ecocashManual && <button className={stripePayment || paymentSent || watchKind === 'uncertain' ? 'secondary' : 'primary'} disabled={!canSubmitCheckout}>{order || checkoutPending ? 'Continue saved checkout' : shownPrice ? `Continue to pay ${money(shownPrice.priceMinor, shownPrice.currency)}` : 'Continue to payment'}</button>}</form>
        {redirectUrl && <a className="primary button-link" href={redirectUrl} target="_blank" rel="noopener noreferrer">Continue to payment provider ↗</a>}
        {ecocashPayment?.awaitingApproval === true && order && <div className="notice customer-ecocash-approval" role="status"><h4>Approve on your phone</h4><p>EcoCash sent a payment prompt to the number ending {ecocashPayment.payerHint}. Do not pay a second time.</p></div>}
        {!!stripePayment && orderCard}
      </>}
      {checkoutPending && !order && <div className="notice customer-saved-order"><h4>You have an unfinished checkout</h4><button className="secondary" disabled={busy} onClick={restoreOrder}>Check saved checkout status</button></div>}
    </section>}

    {/* Only for a signed-in customer. Everyone else sees how to sign in, and finds the rest in the menus. */}
    {tab === 'recovery' && !loading && owner && !guestSession && <>
        {/* Standard account order: who you are, then shortcuts, then sign out, then the recovery key and the destructive action set apart. */}
        <section className="customer-profile-card" aria-labelledby="customer-profile-heading">
          <span className="customer-profile-avatar"><CustomerGlyph name="user" /></span>
          <div className="customer-profile-identity">
            <h3 id="customer-profile-heading">{memberEmail ? <span className="customer-profile-email">{memberEmail}</span> : 'Your PasoFi account'}</h3>
            <p>Signed in</p>
          </div>
        </section>
        {unconfirmedEmail && <ConfirmEmail key={unconfirmedEmail} email={unconfirmedEmail} />}
        {(savedCheckout || savedCashReference) && <div className="purchase-actions">
          {savedCheckout && <button className="text-button" onClick={() => selectTab('purchase')}>Resume checkout</button>}
          {savedCashReference && <button className="text-button" onClick={() => selectTab('receipt', codeBundleId || selection)}>Resume cash purchase</button>}
        </div>}
        {accountLinks}
        <button className="secondary customer-account-signout" disabled={busy} onClick={logout}>Sign out</button>
        <AccountSafety verifySession={identity} onAccountDeleted={result => {
          invalidateAccount();
          if (onAccountDeleted) onAccountDeleted(result); else { close(); followOnesaLogout(result); }
        }} />
    </>}
    {/* Shown once a guest has a bundle, never before: buying and redeeming stay free of account notices.
        The phone's Wi-Fi sign-in window can drop its cookies when it closes. */}
    {flow && !(tab === 'purchase' && order && paymentVerified) && keepReminder}
    {flow && <PolicyNotice/>}
  </section>;
}
