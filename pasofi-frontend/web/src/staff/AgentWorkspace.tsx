import { allowanceDataLabel, type CamelAllowanceTerms } from '../business';
import { cashCodeScanned, normalizeCashCode, takeCashCode, validCashCode } from '../cash-code';
import { planName } from '../planName';
import CashRefunds, { type RefundSale } from './CashRefunds';
import CashShifts, { type Shift } from './CashShifts';
import AgentDigitalSales from './AgentDigitalSales';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import DeliveryStatus from './DeliveryStatus';
import { InvoiceDeliveryFields, InvoiceDownload } from '../InvoiceActions';
import { type InvoiceDelivery, defaultInvoiceDelivery, invoiceDeliveryError, invoiceDeliveryPayload } from '../invoice-delivery';
import { type Capabilities, type Product, type Site, type Staff, type CashEvidence, cashDescription, finishMutation, localDate, messageFor, money, mutationIntent, bundleDuration } from '../business';
import { sellingSiteId } from './selling-site';
import { useStaffTab, verifyStaff } from './staff-session';
import PrinterCenter from './PrinterCenter';
import ReceiptPrintControls from './ReceiptPrintControls';
import VoucherShare from './VoucherShare';
import CardScanner, { type ScanKind } from './CardScanner';
import { formatVoucherCode, normalizePrintedVoucher, voucherCharacters } from '../printed-voucher';
import { clearThermalReceipt, printThermalReceipt } from './ThermalReceipt';
import { cashReceiptPaid, listPrinters, nativeReceiptRoute, printEligible, printJobFeedback, printMessage, queuePrint } from './receipt-printing';

// One pool per agent, usable at whichever site the agent records for the sale.
type Stock = { agentId: string; bundleId: string; quantity: number };
export type Sale = { id: string; agentId: string; siteId: string; siteName: string; bundleId: string; priceMinor: number; commissionMinor: number; commissionBps: number; currency: string; validitySeconds: number; soldAt: string; startBy: string; delivery: string; simulation: boolean; payment?: CashEvidence } & CamelAllowanceTerms;
type SalePayload = { siteId: string; bundleId: string; delivery: 'receipt' | 'sms' | 'both' | 'paper' | 'card'; pairingCode?: string; phone?: string; cardCode?: string; invoiceDelivery?: InvoiceDelivery; payment?: { method: 'cash'; confirmed: true; amountMinor: number; currency: string } };
type VoucherCard = { serial: string; state: 'printed' | 'sold' | 'void'; bundleId: string; priceMinor: number; currency: string; validitySeconds: number; published: boolean } & CamelAllowanceTerms;
// A customer's code works for five minutes, counted here from its lookup.
const cashReferenceLifetimeMs = 5 * 60_000;
type CashReference = { code: string; status: string; expiresAt: string; openUntil: number; quote: { bundleId: string; siteId: string; siteName: string; priceMinor: number; currency: string; validitySeconds: number } & CamelAllowanceTerms };
export type Receipt = { sale: Sale; voucher: { id: string; code: string; state: string } };
const pairedDelivery = (delivery: string) => delivery === 'receipt' || delivery === 'both';
const smsDelivery = (delivery: string) => delivery === 'sms' || delivery === 'both';
const normalizedPhone = (value: string) => value.replace(/[\s()-]/g, '').replace(/^\+/, '').replace(/^0(?=7[0-9]{8}$)/, '263');
function invalidDelivery(payload: SalePayload): string | null {
  if (payload.delivery === 'paper' && (payload.pairingCode !== undefined || payload.phone !== undefined)) return 'A paper receipt does not use a pairing code or phone number.';
  if (payload.delivery === 'card' && (payload.pairingCode !== undefined || payload.phone !== undefined || !voucherCharacters.test(normalizePrintedVoucher(payload.cardCode ?? '')))) return 'Scan the card or enter the 16-character code printed on it.';
  if (pairedDelivery(payload.delivery) && !validCashCode(payload.pairingCode ?? '')) return 'Enter the complete 10-character pairing code from the customer’s device. Spaces and hyphens are accepted.';
  if (smsDelivery(payload.delivery) && !/^263[0-9]{9}$/.test(normalizedPhone(payload.phone ?? ''))) return 'Enter a valid Zimbabwe number, for example +263 77 123 4567 or 077 123 4567.';
  return null;
}
const agentTabLabels = {
  sell: 'Sell',
  digital: 'Payment links',
  shifts: 'Cash shifts',
  refunds: 'Refunds',
  sales: 'Recent sales',
  printer: 'Printer',
} as const;
type AgentTab = keyof typeof agentTabLabels;
const agentTabs = Object.keys(agentTabLabels) as AgentTab[];
// Open the section that holds an unresolved request, so it is settled first.
function savedRequestTab(staffId: string): AgentTab {
  const saved = (operation: string) => { try { return sessionStorage.getItem(`pamofi.operation:staff:${staffId}:${operation}`) !== null; } catch { return false; } };
  return saved('sale') ? 'sell' : saved('cash-shift') ? 'shifts' : saved('cash-refund') ? 'refunds' : saved('agent-checkout') ? 'digital' : 'sell';
}
const agentTabPurpose: Record<AgentTab, string> = {
  sell: 'Choose the site you are at, take the exact cash, then give the voucher or activate a printed card.',
  digital: 'Customers pay by card or wallet on their own phone. Create their payment link here.',
  shifts: 'Open a cash shift before you take cash, then count and close it at the end of the day.',
  refunds: 'Ask an administrator to approve a refund for an unused voucher.',
  sales: 'Your recent sales, with private receipts and delivery status.',
  printer: 'Set up and test the receipt printer at your site.',
};
// These pages show this workspace's own inventory and sales; their Refresh reloads them.
const agentLoadedPages = new Set<AgentTab>(['sell', 'digital', 'sales']);

export default function AgentWorkspace({ staff, capabilities }: { staff: Staff; capabilities: Capabilities | null }) {
  const [sites, setSites] = useState<Site[]>([]), [products, setProducts] = useState<Product[]>([]), [stock, setStock] = useState<Stock[]>([]);
  const [sales, setSales] = useState<Sale[]>([]), [nextOffset, setNextOffset] = useState<number | null>(null);
  const [selectedSiteId, setSiteId] = useState(''), [bundleId, setBundleId] = useState('');
  const [delivery, setDelivery] = useState<SalePayload['delivery']>(() => capabilities?.paperCashReceipts ? 'paper' : 'receipt'), [pairingCode, setPairingCode] = useState(''), [phone, setPhone] = useState('');
  const [confirmed, setConfirmed] = useState(false), [busy, setBusy] = useState(false), [loaded, setLoaded] = useState(false), [message, setMessage] = useState('');
  const [receipt, setReceipt] = useState<Receipt | null>(null), [pending, setPending] = useState(false);
  const [cashReference, setCashReference] = useState<CashReference | null>(null);
  const [cardCode, setCardCode] = useState(''), [card, setCard] = useState<(VoucherCard & { code: string }) | null>(null), [scanning, setScanning] = useState<ScanKind | null>(null);
  // A customer's scanned code, held until the selling site is known.
  const [scannedCode, setScannedCode] = useState('');
  const [tab, showTab] = useStaffTab(staff.staffId, agentTabs, () => savedRequestTab(staff.staffId), () => { hideReceipt(); setPrintNotice(''); setMessage(''); setMenuOpen(false); });
  const [menuOpen, setMenuOpen] = useState(false);
  // Null until the first read, so Sell never claims a shift is missing without checking.
  const [openShifts, setOpenShifts] = useState<Shift[] | null>(null), [salesVersion, setSalesVersion] = useState(0);
  const [shiftRequest, setShiftRequest] = useState(0), [refundSale, setRefundSale] = useState<RefundSale | null>(null);
  const deliveryChosen = useRef(false), scanButton = useRef<HTMLButtonElement>(null), cashTick = useRef<HTMLInputElement>(null);
  const [printVersion, setPrintVersion] = useState(0);
  const [printNotice, setPrintNotice] = useState('');
  const [autoPrinter, setAutoPrinter] = useState<{ siteId: string; printerId: string } | null>(null);
  const [printOnConfirmation, setPrintOnConfirmation] = useState(false);
  const receiptRequest = useRef(0);
  const receiptHeading = useRef<HTMLHeadingElement>(null);
  const receiptId = receipt?.sale.id;
  useEffect(() => { if (receiptId) receiptHeading.current?.focus(); }, [receiptId]);
  const printChanged = () => setPrintVersion(value => value + 1);
  function freshInvoiceDelivery(): InvoiceDelivery { return delivery === 'paper' || delivery === 'card' ? { channel: 'download' } : defaultInvoiceDelivery(capabilities); }
  const [invoiceDelivery, setInvoiceDelivery] = useState<InvoiceDelivery>(freshInvoiceDelivery);
  const [deliverySale, setDeliverySale] = useState<Sale | null>(null);
  const invoiceChoiceExplicit = useRef(false);
  const smsAvailable = capabilities?.deliverySms === true;
  // Without SMS, a paired customer keeps the private receipt; anyone else gets a walk-in voucher.
  const withoutSms = (value: SalePayload['delivery']): SalePayload['delivery'] => value !== 'both' && capabilities?.paperCashReceipts ? 'paper' : 'receipt';
  useEffect(() => {
    if (pending || smsAvailable || !smsDelivery(delivery)) return;
    setDelivery(withoutSms(delivery));
    setPhone('');
    setConfirmed(false);
  }, [delivery, pending, smsAvailable]);
  // Most cash customers walk in without the app, so start with the voucher that needs no pairing code.
  useEffect(() => {
    if (!loaded || pending || deliveryChosen.current || !capabilities?.paperCashReceipts || delivery !== 'receipt') return;
    setDelivery('paper'); setConfirmed(false);
  }, [loaded, pending, delivery, capabilities?.paperCashReceipts]);
  useEffect(() => {
    if (loaded && !busy && !pending && !invoiceChoiceExplicit.current) setInvoiceDelivery(freshInvoiceDelivery());
  }, [loaded, busy, pending, delivery, capabilities?.invoices, capabilities?.invoiceEmail, capabilities?.invoiceSms]);
  const live = useRef(false), savedPayload = useRef<SalePayload | null>(null), owner = `staff:${staff.staffId}`;
  const siteAllowsCash = (site: Site) => capabilities?.demo === true || site.cashSalesApproved === true;
  const openShiftSites = (openShifts ?? []).map(shift => shift.siteId);
  const siteId = pending && savedPayload.current ? savedPayload.current.siteId
    : sellingSiteId(sites, selectedSiteId, capabilities?.staffSales ? siteAllowsCash : undefined, openShiftSites);
  // The default site can change when shifts load. The cash tick and any looked-up reference belong to one site.
  useEffect(() => { if (!savedPayload.current) { setConfirmed(false); setCashReference(null); } }, [siteId]);
  // One site choice for selling, payment links and shifts.
  function chooseSite(value: string) { setSiteId(value); setConfirmed(false); setCashReference(null); }
  const siteCashApproved = sites.some(site => site.id === siteId && site.enabled !== false && siteAllowsCash(site));
  useEffect(() => {
    if (!capabilities?.receiptPrinting || !loaded || delivery !== 'paper' || !siteCashApproved || pending) {
      setAutoPrinter(null);
      return;
    }
    const controller = new AbortController();
    void listPrinters(siteId, controller.signal).then(configured => {
      const printer = configured.find(item => item.enabled && item.isDefault && item.autoPrint);
      if (!controller.signal.aborted) setAutoPrinter(printer ? { siteId, printerId: printer.id } : null);
    }).catch(() => { if (!controller.signal.aborted) setAutoPrinter(null); });
    return () => controller.abort();
  }, [capabilities?.receiptPrinting, delivery, loaded, pending, printVersion, siteCashApproved, siteId]);
  useEffect(() => setPrintOnConfirmation(false), [siteId, bundleId, delivery, autoPrinter?.printerId]);
  const digitalOwner = useRef('');
  digitalOwner.current = staff.staffId + ':' + staff.version;
  function refreshDigitalInventory() {
    const expected = digitalOwner.current;
    void api<{ inventory: Stock[] }>('/api/staff/inventory').then(result => {
      if (live.current && digitalOwner.current === expected) setStock(result.inventory);
    }).catch(() => { /* The existing refresh action can retry an unavailable inventory read. */ });
  }
  async function verify() { try { await verifyStaff(staff); } catch (error) { if (error instanceof ApiError && [401, 403].includes(error.status)) { setLoaded(false); setSales([]); setStock([]); hideReceipt(); setDeliverySale(null); setPairingCode(''); setCashReference(null); setPhone(''); invoiceChoiceExplicit.current = false; setInvoiceDelivery(freshInvoiceDelivery()); } throw error; } }
  async function load() {
    setBusy(true); setMessage('');
    try {
      await verify();
      const [locations, catalogue, inventory, history] = await Promise.all([
        api<{ sites: Site[] }>('/api/staff/sites'), api<{ products: Product[] }>('/api/bundles'),
        api<{ inventory: Stock[] }>('/api/staff/inventory'), api<{ sales: Sale[]; hasMore: boolean; nextOffset: number | null }>('/api/staff/sales'),
      ]);
      if (!live.current) return;
      setSites(locations.sites); setProducts(catalogue.products); setStock(inventory.inventory); setSales(history.sales); setNextOffset(history.hasMore ? history.nextOffset : null); setLoaded(true);
      setBundleId(value => value || catalogue.products[0]?.id || '');
      const saved = sessionStorage.getItem(`pamofi.operation:${owner}:sale`);
      if (saved) {
        const draft = JSON.parse(JSON.parse(saved).payload) as SalePayload;
        savedPayload.current = draft; deliveryChosen.current = true;
        setSiteId(draft.siteId); setBundleId(draft.bundleId); setDelivery(draft.delivery); setPairingCode(draft.pairingCode ?? ''); setPhone(draft.phone ?? ''); setCardCode(draft.cardCode ? formatVoucherCode(draft.cardCode) : ''); invoiceChoiceExplicit.current = true; setInvoiceDelivery(draft.invoiceDelivery ?? { channel: 'download' }); setPending(true);
        setMessage('A sale request is awaiting confirmation. Its original details have been restored; safely retry that request before starting another sale.');
      }
    } catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  useEffect(() => { live.current = true; invoiceChoiceExplicit.current = false; setInvoiceDelivery(freshInvoiceDelivery()); void load(); return () => { live.current = false; ++receiptRequest.current; queueMicrotask(clearThermalReceipt); }; }, [staff.staffId, staff.version]);
  const product = products.find(item => item.id === bundleId), available = stock.find(item => item.bundleId === bundleId)?.quantity ?? 0;
  async function lookupReference(raw = pairingCode) {
    if (busy || pending || !capabilities?.staffSales) return;
    const code = normalizeCashCode(raw);
    if (!validCashCode(code) || !siteId) { setMessage('Choose the sale site and enter the complete customer reference.'); return; }
    if (!siteCashApproved) return;
    setBusy(true); setConfirmed(false); setCashReference(null); setMessage('');
    try {
      await verify();
      const result = await api<Omit<CashReference, 'code' | 'openUntil'>>('/api/staff/cash-references/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, siteId }) });
      if (!live.current) return;
      if (result.status !== 'pending' || !result.quote) { setMessage('This reference is no longer awaiting payment. Ask the customer to check its receipt or create a new reference.'); return; }
      if (result.quote.siteId !== siteId) { setMessage('The reference could not be verified for this selling location. Refresh and try again.'); return; }
      // The server decides whether a code is open; this phone's clock may be wrong.
      setCashReference({ ...result, code, openUntil: performance.now() + cashReferenceLifetimeMs }); setBundleId(result.quote.bundleId);
      setMessage(`Code checked: ${allowanceDataLabel(result.quote)} · ${bundleDuration(result.quote.validitySeconds)}. Take exactly ${money(result.quote.priceMinor, result.quote.currency)} in cash, then tick the box and confirm.`);
      cashTick.current?.scrollIntoView({ block: 'center' });
    } catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  function startCashSale(code: string) {
    if (pending) { setMessage('Finish the saved sale first, then scan the customer’s code again.'); return; }
    openTab('sell'); chooseDelivery('receipt');
    // The customer already has the receipt on their own screen; nothing more to ask them for.
    invoiceChoiceExplicit.current = true; setInvoiceDelivery({ channel: 'download' });
    setPairingCode(code); setScannedCode(code); setMessage('');
  }
  const cashSale = useRef(startCashSale);
  cashSale.current = startCashSale;
  // A code opened with the phone's own camera waits here through sign-in.
  useEffect(() => {
    if (!loaded || !capabilities?.staffSales) return;
    const take = () => { const code = takeCashCode(); if (code) cashSale.current(code); };
    take(); window.addEventListener(cashCodeScanned, take);
    return () => window.removeEventListener(cashCodeScanned, take);
  }, [loaded, capabilities?.staffSales]);
  // With several sites, the default is only certain once the agent's open shifts are known.
  useEffect(() => {
    if (!scannedCode || busy || pending || !siteCashApproved || (sites.length > 1 && !selectedSiteId && !openShifts)) return;
    setScannedCode(''); void lookupReference(scannedCode);
  }, [scannedCode, busy, pending, siteId, siteCashApproved, selectedSiteId, openShifts, sites.length]);
  async function lookupCard(raw = cardCode) {
    if (busy || pending || !capabilities?.voucherCards) return;
    const code = normalizePrintedVoucher(raw);
    setConfirmed(false); setCard(null);
    if (!voucherCharacters.test(code)) { setMessage('Scan the card or enter the 16-character code printed on it.'); return; }
    setBusy(true); setMessage('');
    try {
      await verify();
      const result = await api<VoucherCard>('/api/staff/voucher-cards/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      if (!live.current) return;
      if (result.state === 'sold') { setMessage(`Card ${result.serial} is already activated. Don’t take payment for it again.`); return; }
      if (result.state === 'void') { setMessage(`Card ${result.serial} was cancelled. Don’t sell it; use another card.`); return; }
      if (!result.published || !products.some(item => item.id === result.bundleId)) { setMessage(`Card ${result.serial} is for a bundle that is no longer on sale. Use another card and ask an administrator to cancel this one.`); return; }
      setCard({ ...result, code }); setBundleId(result.bundleId);
      setMessage(`Card ${result.serial} is ready. Take exactly ${money(result.priceMinor, result.currency)} in cash, then confirm below to activate it.`);
    } catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  const cardReady = !!card && card.state === 'printed' && card.code === normalizePrintedVoucher(cardCode) && card.bundleId === bundleId;
  const deliveryAvailable = pending || (delivery === 'card' ? capabilities?.voucherCards === true : delivery === 'paper' ? capabilities?.paperCashReceipts === true : !smsDelivery(delivery) || smsAvailable);
  const saleAvailable = (!!capabilities?.staffSales && siteCashApproved && deliveryAvailable) || (pending && !!capabilities?.cashReceiptRecovery);
  async function sell(event: React.FormEvent) {
    event.preventDefault(); if (busy || !confirmed || !saleAvailable || (!pending && !product)) return;
    if (!pending && delivery === 'card' && !cardReady) { setConfirmed(false); setMessage('Scan the card and check its bundle before receiving payment.'); return; }
    if (!pending && pairedDelivery(delivery) && (!cashReference || cashReference.code !== normalizeCashCode(pairingCode) || cashReference.quote.siteId !== siteId || cashReference.quote.bundleId !== bundleId || cashReference.openUntil <= performance.now())) { setConfirmed(false); setMessage('Look up the current cash reference before receiving payment.'); return; }
    if (!pending && capabilities?.invoices) {
      const error = invoiceDeliveryError(invoiceDelivery);
      if (error) { setMessage(error); setConfirmed(false); return; }
      if ((invoiceDelivery.channel === 'email' && !capabilities.invoiceEmail) || (invoiceDelivery.channel === 'sms' && !capabilities.invoiceSms)) { setMessage('That invoice delivery method is unavailable. Choose Download PDF or another available method.'); setConfirmed(false); return; }
    }
    // A legacy pending body must replay byte-for-byte, without inventing a new cash attestation.
    const payload: SalePayload = pending && savedPayload.current ? savedPayload.current : { siteId, bundleId, delivery, ...(pairedDelivery(delivery) ? { pairingCode: normalizeCashCode(pairingCode) } : {}), ...(smsDelivery(delivery) ? { phone: normalizedPhone(phone) } : {}), ...(delivery === 'card' ? { cardCode: normalizePrintedVoucher(cardCode) } : {}), ...(capabilities?.invoices ? { invoiceDelivery: invoiceDeliveryPayload(invoiceDelivery) } : {}), payment: { method: 'cash', confirmed: true, amountMinor: product!.price_minor, currency: product!.currency } };
    const invalid = invalidDelivery(payload);
    // Validate new input before saving an immutable retry request. An old saved
    // request is still sent unchanged and needs an authoritative rejection.
    if (!pending && invalid) { setMessage(invalid); setConfirmed(false); return; }
    const selectedPrint = !pending && printOnConfirmation && autoPrinter?.siteId === siteId ? autoPrinter.printerId : null;
    setPrintOnConfirmation(false);
    setBusy(true); setMessage(''); hideReceipt(); setPrintNotice('');
    let firstTry = false;
    try {
      await verify();
      // A new idempotency key has no earlier request that could still be finishing.
      firstTry = sessionStorage.getItem(`pamofi.operation:${owner}:sale`) === null;
      const key = mutationIntent(owner, 'sale', payload); savedPayload.current = payload; setPending(true);
      const result = await api<{ sale: Sale; replayed: boolean; card?: { serial: string } | null }>('/api/staff/sales', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(payload) });
      finishMutation(owner, 'sale');
      if (!live.current) return;
      savedPayload.current = null; setPending(false); setConfirmed(false); setPairingCode(''); setCashReference(null); setPhone(''); setCardCode(''); setCard(null); invoiceChoiceExplicit.current = false; setInvoiceDelivery(freshInvoiceDelivery()); setSales(previous => [result.sale, ...previous.filter(item => item.id !== result.sale.id)]);
      // The next customer may walk in without a code, so go back to the usual delivery.
      if (payload.delivery === 'receipt') deliveryChosen.current = false;
      setSalesVersion(value => value + 1);
      setMessage(`${result.sale.simulation ? 'Demo sale' : 'Sale'} confirmed: ${money(result.sale.priceMinor, result.sale.currency)}. ${result.replayed ? 'The original receipt was recovered; stock was not debited twice.' : result.sale.delivery === 'card' ? `Card ${result.card?.serial ?? ''} is now active. Hand it to the customer: they scan its QR code or enter the code under Redeem voucher.` : result.sale.delivery === 'paper' ? 'Use the private receipt to show, copy, share or print the voucher.' : 'The voucher is issued. A delivery request does not mean an SMS has arrived.'}`);
      if (result.sale.delivery === 'paper') {
        const request = ++receiptRequest.current;
        void loadReceipt(result.sale, request).catch(() => {
          if (live.current && receiptRequest.current === request) setPrintNotice('Sale confirmed. Open its private receipt in Recent sales to load the voucher.');
        });
        if (selectedPrint && !result.replayed && printEligible(result.sale)) void autoQueue(result.sale, selectedPrint, request);
      }
      try { const refreshed = await api<{ inventory: Stock[] }>('/api/staff/inventory'); if (live.current) setStock(refreshed.inventory); } catch { if (live.current) setMessage('Sale confirmed. The latest inventory could not be loaded; refresh before starting another sale.'); }
    } catch (error) {
      // Only these domain rejections run after the same-key replay lock and roll back.
      // Gateway/availability errors can race another committed request and stay pending.
      const invalidSavedRequest = error instanceof ApiError && error.status === 400 && error.code === 'invalid_sale' && !!invalid;
      // Site acceptance and the SMS switch are fixed service settings checked
      // before any sale is written, so an earlier try met the same refusal.
      // SMS availability is live: only a first try is certainly not recorded.
      const smsUnavailable = error instanceof ApiError && error.status === 503 && error.code === 'sms_delivery_unavailable';
      const rolledBack = invalidSavedRequest || (smsUnavailable && firstTry) || (error instanceof ApiError && error.status === 409 && ['cash_sale_site_unavailable', 'cash_site_not_accepted', 'time_only_unavailable', 'time_only_site_unavailable', 'sms_delivery_disabled', 'out_of_stock', 'bundle_unavailable', 'pairing_unavailable', 'pairing_terms_mismatch', 'shift_required', 'pairing_required', 'invalid_phone', 'cash_confirmation_required', 'cash_amount_mismatch', 'card_not_found', 'card_already_sold', 'card_void', 'card_other_agent', 'card_bundle_mismatch'].includes(error.code));
      if (rolledBack) { finishMutation(owner, 'sale'); savedPayload.current = null; }
      if (live.current) {
        if (rolledBack) {
          setPending(false); setConfirmed(false); setCashReference(null); setCard(null);
          if (error instanceof ApiError && error.code === 'shift_required') setSalesVersion(value => value + 1);
          const smsRefused = smsUnavailable || (error instanceof ApiError && error.code === 'sms_delivery_disabled');
          if (smsDelivery(payload.delivery) && (!smsAvailable || smsRefused)) {
            setDelivery(withoutSms(payload.delivery)); setPhone('');
            if (payload.delivery !== 'both') setPairingCode('');
          }
          setMessage(`${invalidSavedRequest ? invalid : messageFor(error)} This request did not record a sale or debit inventory. Review the details before trying again.`);
        } else if (smsUnavailable) setMessage('SMS delivery isn’t working right now. An earlier try of this sale may still be finishing, so it stays saved. Retry it in a minute to check; don’t take cash again.');
        else setMessage(messageFor(error, 'The sale response could not be verified. Retry the saved request to check the same sale; do not collect payment again.'));
      }
    }
    finally { if (live.current) setBusy(false); }
  }
  function hideReceipt() { ++receiptRequest.current; setReceipt(null); }
  function openTab(value: AgentTab) { if (value === tab) setMenuOpen(false); else showTab(value); }
  function openShift() { setShiftRequest(value => value + 1); if (siteId) setSiteId(siteId); openTab('shifts'); }
  function requestRefund(sale: Sale) {
    setRefundSale(previous => ({ request: (previous?.request ?? 0) + 1, saleId: sale.id, summary: `${planName(sale.bundleId)} · ${money(sale.priceMinor, sale.currency)} · ${sale.siteName} · ${localDate(sale.soldAt)}` }));
    openTab('refunds');
  }
  function scan(kind: ScanKind) { setMessage(''); setScanning(kind); }
  function scanCard() { chooseDelivery('card'); scan('card'); }
  function scanned(kind: ScanKind, code: string) {
    setScanning(null);
    if (kind === 'cash') { startCashSale(code); return; }
    if (!capabilities?.voucherCards) { setMessage('Voucher cards aren’t enabled here. Scan the QR code on the customer’s screen.'); return; }
    if (delivery !== 'card') chooseDelivery('card');
    setCardCode(formatVoucherCode(code)); void lookupCard(code);
  }
  function chooseDelivery(next: SalePayload['delivery']) {
    deliveryChosen.current = true;
    setDelivery(next); setCard(null); setConfirmed(false); setCashReference(null);
    if (next === 'paper' || next === 'card') { invoiceChoiceExplicit.current = true; setInvoiceDelivery({ channel: 'download' }); }
  }
  const wasScanning = useRef(false);
  useEffect(() => {
    if (scanning) wasScanning.current = true;
    else if (wasScanning.current && !busy) { wasScanning.current = false; scanButton.current?.focus({ preventScroll: true }); }
  }, [scanning, busy]);
  async function loadReceipt(sale: Sale, request: number) {
    const result = await api<{ receipt: Receipt }>(`/api/staff/sales/${sale.id}/receipt`);
    if (result.receipt?.sale.id !== sale.id) throw new Error('receipt_unavailable');
    if (live.current && receiptRequest.current === request) setReceipt(result.receipt);
  }
  async function autoQueue(sale: Sale, printerId: string, request: number) {
    const expected = digitalOwner.current;
    const currentAgent = () => live.current && digitalOwner.current === expected;
    try {
      const printers = await listPrinters(sale.siteId);
      const printer = printers.find(item => item.id === printerId && item.enabled && item.isDefault && item.autoPrint);
      if (!currentAgent()) return;
      if (!printer) {
        if (receiptRequest.current === request) setPrintNotice('The configured printer changed. The voucher is available in the private receipt.');
        return;
      }
      const job = await queuePrint(owner, printer, sale);
      if (currentAgent()) {
        printChanged();
        if (receiptRequest.current === request) setPrintNotice(printJobFeedback(job));
      }
    } catch (error) {
      if (currentAgent() && receiptRequest.current === request) setPrintNotice(printMessage(error));
    }
  }
  async function reveal(sale: Sale) {
    if (busy) return; setBusy(true); setMessage(''); setPrintNotice(''); setReceipt(null);
    const request = ++receiptRequest.current;
    try { await verify(); await loadReceipt(sale, request); }
    catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  async function copyVoucher() {
    if (!receipt?.voucher.code) return;
    try { await navigator.clipboard.writeText(receipt.voucher.code); setPrintNotice('Voucher copied. Give it only to the customer for this sale.'); }
    catch { setPrintNotice('Copy is unavailable. Select the voucher code to copy it manually.'); }
  }
  async function printReceipt() {
    if (!receipt?.voucher.code || !cashReceiptPaid(receipt.sale) || busy) return;
    const request = receiptRequest.current;
    try {
      await verify();
      if (!live.current || request !== receiptRequest.current) return;
      const opened = printThermalReceipt(receipt, { paperWidth: 80, copies: 1, reprint: false });
      setPrintNotice(opened ? 'Printing is unconfirmed. Check the paper before issuing another copy.' : 'Printing is unavailable. Copy the voucher or use the customer receipt.');
    } catch (error) { if (live.current && request === receiptRequest.current) setPrintNotice(printMessage(error)); }
  }
  async function more() {
    if (busy || nextOffset === null) return; setBusy(true);
    try {
      await verify(); const result = await api<{ sales: Sale[]; hasMore: boolean; nextOffset: number | null }>(`/api/staff/sales?offset=${nextOffset}`);
      if (live.current) { setSales(previous => [...new Map([...previous, ...result.sales].map(item => [item.id, item])).values()]); setNextOffset(result.hasMore ? result.nextOffset : null); }
    } catch (error) { if (live.current) setMessage(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  const shareableVoucher = receipt?.sale.delivery === 'paper' && receipt.voucher.state === 'valid'
    && !!receipt.voucher.code && receipt.sale.payment?.method === 'cash'
    && receipt.sale.payment.evidence === 'agent_attestation' && !!receipt.sale.payment.confirmedAt
    && receipt.sale.payment.receivedMinor === receipt.sale.priceMinor && receipt.sale.payment.currency === receipt.sale.currency;
  const tabAvailable = (value: AgentTab) => value === 'digital' ? capabilities?.agentCheckoutRecovery === true || capabilities?.agentDigitalSales === true
    : value === 'printer' ? !!capabilities?.receiptPrinting : true;
  const tabs = agentTabs.filter(tabAvailable);
  const shiftAtSite = openShifts?.find(shift => shift.siteId === siteId && (!product || shift.currency === product.currency));
  const siteName = sites.find(site => site.id === siteId)?.name ?? '';
  // Beside the button on Sell: a warning such as "already activated" must not scroll out of view.
  const sellMessage = loaded && tab === 'sell';
  return <div className="agent-workspace"><div className="admin-layout">
    <button type="button" className="secondary admin-menu-toggle" aria-expanded={menuOpen} aria-controls="agent-nav" onClick={() => setMenuOpen(open => !open)}>
      <span aria-hidden="true">☰</span> Menu · {agentTabLabels[tab]}
    </button>
    <nav id="agent-nav" className={`admin-nav${menuOpen ? ' open' : ''}`} aria-labelledby="agent-nav-title">
      <h3 className="admin-nav-title" id="agent-nav-title">Selling</h3>
      <div className="admin-nav-group"><div className="admin-nav-items">{tabs.map(value => <button key={value} type="button"
        className={tab === value ? 'selected' : ''} aria-current={tab === value ? 'page' : undefined}
        onClick={() => openTab(value)}>{agentTabLabels[value]}</button>)}</div></div>
    </nav>
    <div className="admin-panel">
    <header className="admin-page-head"><div><h3>{agentTabLabels[tab]}</h3><p>{agentTabPurpose[tab]}</p></div>
      {agentLoadedPages.has(tab) && <button className="secondary" disabled={busy} aria-label="Refresh inventory and sales" onClick={load}>Refresh</button>}</header>
    {message && !sellMessage && <p className="feedback" role="status">{message}</p>}{!loaded && !message && <p role="status">Loading sites…</p>}
    {loaded && tab === 'sell' && <div className="workspace-columns"><section className="workspace-card"><h3>{capabilities?.demo ? 'Try a demo sale' : 'Issue a voucher'}</h3>
      {!capabilities?.staffSales && <p className="notice">Voucher sales are not enabled in this environment.</p>}
      {!!capabilities?.staffSales && !pending && !siteCashApproved && <p className="notice">
        {siteId ? 'Cash sales are paused at this location. Choose an approved selling location.' : `${scannedCode ? 'The customer’s code is ready. ' : ''}Choose the location where you’re selling.`}
      </p>}
      {!!capabilities?.staffSales && !pending && siteCashApproved && openShifts && (shiftAtSite
        ? <p className="shift-state">Shift open at {siteName}</p>
        : <div className="notice shift-state"><p>You have no open shift at {siteName}. Open one before you take cash.</p><button type="button" className="secondary" onClick={openShift}>Open a shift</button></div>)}
      {!!capabilities?.staffSales && !pending && siteCashApproved && <div className="card-scan-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => scan('cash')}>Scan customer’s code</button>
        {!!capabilities.voucherCards && delivery !== 'card' && <button type="button" className="secondary" disabled={busy} onClick={scanCard}>Scan a voucher card</button>}
      </div>}
      <form className="form-grid" onSubmit={sell}>
        {/* Agents may sell at any active site; the site chosen here is recorded on the sale. */}
        <label>Sale site<select required disabled={busy || !capabilities?.staffSales || pending} value={siteId} onChange={event => chooseSite(event.target.value)}><option value="">Choose a site</option>{pending && siteId && !sites.some(site => site.id === siteId) && <option value={siteId}>Site from saved request</option>}{sites.map(site => <option key={site.id} value={site.id} disabled={site.enabled === false}>{site.name}{!siteAllowsCash(site) ? ' · Cash sales paused' : ''}</option>)}</select></label>
        <fieldset disabled={busy || !capabilities?.staffSales || (!siteCashApproved && !pending) || pending} onChange={() => { setConfirmed(false); setCashReference(null); }}>
        <label>Bundle<select required disabled={delivery === 'card'} value={bundleId} onChange={event => setBundleId(event.target.value)}><option value="">Choose a bundle</option>{products.map(item => <option key={item.id} value={item.id}>{planName(item.id)} · {money(item.price_minor, item.currency)} · {allowanceDataLabel(item)}</option>)}</select></label>
        {product && <div className="summary-tile"><small>{pending ? 'Selected bundle terms · original receipt decides the sale amount' : 'Exact cash amount to receive'}</small><strong>{money(product.price_minor, product.currency)}</strong><span>{allowanceDataLabel(product)} · {bundleDuration(product.validity_seconds)} · {available} in stock</span></div>}
        <label>Customer delivery<select value={delivery} onChange={event => chooseDelivery(event.target.value as SalePayload['delivery'])}>
          <option value="receipt">Private receipt · paired customer account</option>
          <option value="card" disabled={!capabilities?.voucherCards}>
            Pre-printed card · scan to activate{!capabilities?.voucherCards ? ' · not enabled' : ''}
          </option>
          <option value="paper" disabled={!capabilities?.paperCashReceipts}>
            Walk-in voucher · no customer app needed{!capabilities?.paperCashReceipts ? ' · not enabled' : ''}
          </option>
          {(smsAvailable || (pending && delivery === 'sms')) && <option value="sms">SMS voucher · no paired account</option>}
          {(smsAvailable || (pending && delivery === 'both')) && <option value="both">Paired private receipt and SMS</option>}
        </select></label>
        {delivery === 'card' && <>
          <p className="notice">Scan the card the customer chose. It stays worthless until you confirm the cash below; then its printed code works once.</p>
          <div className="card-scan-actions"><button ref={scanButton} type="button" className="primary" onClick={() => scan('card')}>Scan card</button></div>
          <label>Card code<input autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={32} placeholder="XXXX-XXXX-XXXX-XXXX" value={cardCode} onChange={event => { setCardCode(event.target.value.toUpperCase()); setCard(null); }} /><small>If the camera can’t read it, type the code printed on the card.</small></label>
          <button type="button" className="secondary" onClick={() => void lookupCard()}>Check card</button>
          {cardReady && card && <p className="notice">Ready: card {card.serial} · {planName(card.bundleId)} · {money(card.priceMinor, card.currency)} · {allowanceDataLabel(card)}</p>}
        </>}
        {delivery === 'paper' && <p className="notice">No customer app, pairing code or phone is needed. Open the confirmed private receipt to deliver the voucher. Give the code only to this customer.</p>}
        {pairedDelivery(delivery) && <label>Customer pairing code<input required autoComplete="off" autoCapitalize="characters" maxLength={32} value={pairingCode} onChange={event => setPairingCode(event.target.value.toUpperCase())} /><small>Ask the customer to create this code on their own device. The voucher will be shown only in that paired account.</small></label>}
        {pairedDelivery(delivery) && <><button type="button" className="secondary" onClick={() => void lookupReference()}>Look up cash reference</button>{cashReference && <p className="notice">Verified: {cashReference.quote.siteName} · {planName(cashReference.quote.bundleId)} · {money(cashReference.quote.priceMinor, cashReference.quote.currency)} · expires {localDate(cashReference.expiresAt)}</p>}</>}
        {smsDelivery(delivery) && <label>Customer mobile number<input type="tel" required autoComplete="off" placeholder="+263…" maxLength={20} value={phone} onChange={event => setPhone(event.target.value)} /><small>Use the international format. Delivery depends on the configured provider and verified delivery status. {delivery === 'sms' ? 'Anyone holding an unpaired voucher can redeem it; verify the customer number before issuing.' : 'The voucher stays bound to the paired customer account.'}</small></label>}
      </fieldset>{capabilities?.invoices && <InvoiceDeliveryFields value={invoiceDelivery} onChange={value => { invoiceChoiceExplicit.current = true; setInvoiceDelivery(value); setConfirmed(false); }} disabled={busy || !capabilities.staffSales || (!siteCashApproved && !pending) || pending} emailEnabled={capabilities.invoiceEmail} smsEnabled={capabilities.invoiceSms} />}{pending && <p className="notice">This checks the original sale. Do not collect cash again. The recovered receipt will show its recorded amount and confirmation.</p>}<label className="check-label"><input ref={cashTick} type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={busy} />{pending ? `I will retry this ${capabilities?.demo ? 'simulated sale' : 'saved sale'} without collecting payment again.` : capabilities?.demo ? `I confirm this simulated sale records ${product ? money(product.price_minor, product.currency) : 'the displayed amount'} in cash. No real money was received.` : `I have received ${product ? money(product.price_minor, product.currency) : 'the displayed amount'} in cash from this customer.`}</label>
        {message && <p className="feedback" role="status">{message}</p>}
        {delivery === 'paper' && !pending && autoPrinter?.siteId === siteId
          && <label className="check-label"><input type="checkbox" checked={printOnConfirmation} disabled={busy}
            onChange={event => setPrintOnConfirmation(event.target.checked)} />Queue receipt print after this sale</label>}
        <button className="primary" disabled={busy || !confirmed || !saleAvailable || (!pending && (!product || available < 1 || (pairedDelivery(delivery) && !cashReference) || (delivery === 'card' && !cardReady)))}>{pending ? 'Retry saved sale safely' : capabilities?.demo ? 'Confirm demo sale' : delivery === 'card' ? 'Confirm cash and activate card' : 'Confirm cash and issue voucher'}</button>
      </form>
    </section><section className="workspace-card"><h3>Available inventory</h3>{stock.length === 0 ? <p>No stock is assigned. Ask an administrator to allocate bundles to you.</p> : <><p>Your stock can be sold at any active site. Choose the site you are at for each sale.</p><ul className="inventory-list">{stock.map(item => <li key={item.bundleId}><div><strong>{planName(item.bundleId)}</strong></div><strong>{item.quantity}</strong></li>)}</ul></>}</section></div>}
    {/* These sections stay loaded while hidden, so a half-filled shift, refund or
        payment link form is still there when the agent comes back to it. */}
    {loaded && <div hidden={tab !== 'digital'}><AgentDigitalSales staff={staff} capabilities={capabilities} sites={sites} products={products} stock={stock} onInventoryChanged={refreshDigitalInventory}
      showing={tab === 'digital'} selectedSiteId={selectedSiteId} openShiftSites={openShiftSites} onSite={chooseSite} /></div>}
    <div hidden={tab !== 'shifts'}><CashShifts staff={staff} selling={!!capabilities?.staffSales} active={tab === 'shifts'} salesVersion={salesVersion}
      openRequest={shiftRequest} selectedSiteId={selectedSiteId} onSite={chooseSite} onShifts={setOpenShifts} /></div>
    <div hidden={tab !== 'refunds'}><CashRefunds staff={staff} active={tab === 'refunds'} sale={refundSale} onChanged={() => setSalesVersion(value => value + 1)} /></div>
    {printNotice && <p className="feedback" role="status">{printNotice}</p>}
    {receipt && <section className="private-receipt">
      <div className="workspace-section-head"><h3 ref={receiptHeading} tabIndex={-1}>Private customer receipt</h3><button className="secondary" onClick={() => { hideReceipt(); setPrintNotice(''); }}>Hide receipt</button></div>
      <p>{receipt.sale.siteName} · {localDate(receipt.sale.soldAt)}</p>
      <strong>{planName(receipt.sale.bundleId)} · {money(receipt.sale.priceMinor, receipt.sale.currency)}</strong>
      <p>{allowanceDataLabel(receipt.sale)} · {bundleDuration(receipt.sale.validitySeconds)} · Start by {localDate(receipt.sale.startBy)}</p>
      <p className="cash-evidence">{cashDescription(receipt.sale.payment, receipt.sale.simulation)}</p>
      {receipt.voucher.code && <label>Voucher code<input readOnly value={receipt.voucher.code} autoComplete="off" onFocus={event => event.target.select()} /></label>}
      <div className="purchase-actions">
        {receipt.voucher.code && <button className="secondary" onClick={copyVoucher}>Copy voucher</button>}
        {receipt.voucher.code && cashReceiptPaid(receipt.sale) && (!capabilities?.receiptPrinting || receipt.sale.delivery !== 'paper')
          && <button className="secondary" disabled={busy} onClick={printReceipt}>Print receipt</button>}
        {capabilities?.invoices && <InvoiceDownload scope="staff" ownerKey={`${owner}:${staff.version}`} verify={verify} saleId={receipt.sale.id} disabled={busy} />}
      </div>
      <p>State: {receipt.voucher.state}. Give this only to the customer for this sale.</p>
      <small>Sale reference: {receipt.sale.id}</small>
      {shareableVoucher && <VoucherShare key={`${receipt.sale.id}:${receipt.voucher.id}`} receipt={receipt} />}
      {capabilities?.receiptPrinting && printEligible(receipt.sale) && <ReceiptPrintControls key={receipt.sale.id}
        receipt={receipt} staff={staff} verify={verify} refreshVersion={printVersion} onChanged={printChanged}
        nativeEnabled={nativeReceiptRoute(capabilities)} />}
    </section>}
    {loaded && tab === 'printer' && capabilities?.receiptPrinting && <div className="printer-settings">
      <PrinterCenter staff={staff} sites={sites} preferredSiteId={receipt?.sale.siteId ?? siteId}
        verify={verify} refreshVersion={printVersion} onChanged={printChanged}
        nativeEnabled={nativeReceiptRoute(capabilities)} />
    </div>}
    {loaded && tab === 'sales' && <section className="workspace-card">{sales.length === 0 ? <p>No sales recorded for your account yet.</p> : <div className="table-scroll"><table className="stack-table"><thead><tr><th>Sale</th><th>Site</th><th>Amount</th><th>Commission</th><th>Delivery</th><th>Receipt</th></tr></thead><tbody>{sales.map(sale => <tr key={sale.id}><td data-label="Sale"><strong>{planName(sale.bundleId)}</strong><small>{localDate(sale.soldAt)}{sale.simulation ? ' · Demo' : ''}</small><small>Sale reference: {sale.id}</small></td><td data-label="Site">{sale.siteName}</td><td data-label="Amount">{money(sale.priceMinor, sale.currency)}<small>{cashDescription(sale.payment, sale.simulation)}</small></td><td data-label="Commission">{money(sale.commissionMinor, sale.currency)}</td><td data-label="Delivery">{sale.delivery === 'card' ? 'printed card' : sale.delivery}<button className="secondary" disabled={busy} onClick={() => setDeliverySale(sale)}>Delivery status</button></td><td data-label="Receipt"><button className="secondary" disabled={busy} onClick={() => reveal(sale)}>View private receipt</button>{sale.payment?.method === 'cash' && <button className="secondary" disabled={busy} onClick={() => requestRefund(sale)}>Request refund</button>}{capabilities?.invoices && <InvoiceDownload scope="staff" ownerKey={`${owner}:${staff.version}`} verify={verify} saleId={sale.id} disabled={busy} />}</td></tr>)}</tbody></table></div>}{nextOffset !== null && <button className="secondary" disabled={busy} onClick={more}>Load more sales</button>}</section>}
    {scanning && <CardScanner kind={scanning} onCode={scanned}
      onClose={problem => { setScanning(null); if (problem) setMessage(problem); }} />}
    {deliverySale && <DeliveryStatus key={deliverySale.id} staff={staff} sale={deliverySale} enabled={!!capabilities?.deliverySms} close={() => setDeliverySale(null)} />}
    </div>
  </div></div>;
}
