import { type CamelAllowanceTerms } from '../business';
import { cashCodeScanned, normalizeCashCode, takeCashCode, validCashCode } from '../cash-code';
import CashRefunds, { type RefundSale } from './CashRefunds';
import CashShifts, { type Shift } from './CashShifts';
import AgentDigitalSales from './AgentDigitalSales';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { api, ApiError, readPatiently, unanswered } from '../api';
import { allowanceContractVersion } from '../allowance-contract';
import { useKeepAsking } from '../keep-asking';
import ActionResult from './ActionResult';
import DeliveryStatus from './DeliveryStatus';
import { InvoiceDeliveryFields, InvoiceDownload } from '../InvoiceActions';
import { type InvoiceDelivery, invoiceDeliveryError, invoiceDeliveryPayload } from '../invoice-delivery';
import { type Capabilities, type Product, type Site, type Staff, type CashEvidence, bundleTerms, cashDescription, finishMutation, isSavedMutation, keepMutation, messageFor, money, mutationIntent, refused, staffDate } from '../business';
import { bundleLabel, saleKind, sentBySms as smsDelivery, siteTakesCash, voucherAdvice } from './labels';
import { lastSellingSite, pausedSales, pausedSiteId, rememberSellingSite, rememberSiteNames, sellingSiteId } from './selling-site';
import { isFirstTry, useReturnedForm, useStaffTab, verifyStaff } from './staff-session';
import { type PhoneTerms, phonesAtOnce, termsWithPhones } from './phones';
import PrinterCenter from './PrinterCenter';
import { PhonesOnline } from './OpenedSale';
import ReceiptCode, { codeReadable } from './ReceiptCode';
import ReceiptPrintControls from './ReceiptPrintControls';
import VoucherShare from './VoucherShare';
import CardScanner, { type ScannedKind } from './CardScanner';
import SuccessMark, { FailureMark } from '../SuccessMark';
import CodeEntry, { type VoucherCard, lookUpCard } from './CodeEntry';
import PurchaseField, { checkNumber, searchSales } from './PurchaseField';
import { formatVoucherCode, normalizePrintedVoucher, voucherCharacters } from '../printed-voucher';
import { clearThermalReceipt, printThermalReceipt } from './ThermalReceipt';
import { cashReceiptPaid, listPrinters, nativeReceiptRoute, printEligible, printJobFeedback, printMessage, queuePrint } from './receipt-printing';

// One pool per agent, usable at whichever site the agent records for the sale.
type Stock = { agentId: string; bundleId: string; quantity: number };
export type Sale = { id: string; agentId: string; siteId: string; siteName: string; bundleId: string; priceMinor: number; commissionMinor: number; commissionBps: number; currency: string; validitySeconds: number; soldAt: string; startBy: string; delivery: string; cardSerial?: string; simulation: boolean; payment?: CashEvidence;
  /** With several phones per bundle, in the list of sales: how many are online now. */
  phonesOnline?: number } & PhoneTerms & CamelAllowanceTerms;
type SalePayload = { siteId: string; bundleId: string; delivery: 'receipt' | 'sms' | 'both' | 'paper' | 'card'; pairingCode?: string; phone?: string; cardCode?: string; invoiceDelivery?: InvoiceDelivery; payment?: { method: 'cash'; confirmed: true; amountMinor: number; currency: string } };
// A customer's code works for five minutes, counted here from its lookup.
const cashReferenceLifetimeMs = 5 * 60_000;
type CashReference = { code: string; status: string; expiresAt: string; openUntil: number; quote: { bundleId: string; siteId: string; siteName: string; priceMinor: number; currency: string; validitySeconds: number } & PhoneTerms & CamelAllowanceTerms };
export type Receipt = { sale: Sale; voucher: { id: string; code: string; state: string } };
const pairedDelivery = (delivery: string) => delivery === 'receipt' || delivery === 'both';
// A sale being prepared, kept while the agent signs in again. Never the cash tick.
type UnsentSale = { siteId: string; code: string; bundleId: string };
const normalizedPhone = (value: string) => value.replace(/[\s()-]/g, '').replace(/^\+/, '').replace(/^0(?=7[0-9]{8}$)/, '263');
function invalidDelivery(payload: SalePayload): string | null {
  if (payload.delivery === 'paper' && (payload.pairingCode !== undefined || payload.phone !== undefined)) return 'A new voucher does not need a customer’s code or phone number.';
  if (payload.delivery === 'card' && (payload.pairingCode !== undefined || payload.phone !== undefined || !voucherCharacters.test(normalizePrintedVoucher(payload.cardCode ?? '')))) return 'Scan the card or enter the 16-character code printed on it.';
  if (pairedDelivery(payload.delivery) && !validCashCode(payload.pairingCode ?? '')) return 'Enter all 10 letters and numbers of the customer’s code.';
  if (smsDelivery(payload.delivery) && !/^263[0-9]{9}$/.test(normalizedPhone(payload.phone ?? ''))) return 'Enter a valid Zimbabwe number, for example +263 77 123 4567 or 077 123 4567.';
  return null;
}
const noneLeft = 'You have none of this bundle left.', noneToSell = `${noneLeft} Don’t take cash. Ask an administrator for stock.`;
const outOfStock = (error: unknown) => error instanceof ApiError && error.code === 'out_of_stock';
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
/** A request of this agent that has no answer yet, as it was sent. */
function savedRequest(staffId: string, operation: string) { try { return sessionStorage.getItem(`pamofi.operation:staff:${staffId}:${operation}`); } catch { return null; } }
// Open the section that holds an unresolved request, so it is settled first.
function savedRequestTab(staffId: string): AgentTab {
  const saved = (operation: string) => savedRequest(staffId, operation) !== null;
  return saved('sale') ? 'sell' : saved('cash-shift') ? 'shifts' : saved('cash-refund') ? 'refunds' : saved('agent-checkout') ? 'digital' : 'sell';
}
// These pages show this workspace's own inventory and sales; the Refresh beside their title reloads them.
const agentLoadedPages = new Set<AgentTab>(['sell', 'digital', 'sales']);
/** What is missing, with the way to ask for it again beside it. */
function NotLoaded({ busy, again, children }: { busy: boolean; again: () => void; children: ReactNode }) {
  return <div className="notice shift-state"><p role="status">{children}</p><button type="button" className="secondary" disabled={busy} onClick={again}>Try again</button></div>;
}

export default function AgentWorkspace({ staff, capabilities }: { staff: Staff; capabilities: Capabilities | null }) {
  const [sites, setSites] = useState<Site[]>([]), [products, setProducts] = useState<(Product & PhoneTerms)[]>([]), [stock, setStock] = useState<Stock[]>([]);
  // True after a sale whose new stock could not be read, until it is known again.
  const [stockLost, setStockLost] = useState(false);
  function showStock(inventory: Stock[]) { setStock(inventory); setStockLost(false); }
  const [sales, setSales] = useState<Sale[]>([]), [nextOffset, setNextOffset] = useState<number | null>(null);
  const [selectedSiteId, setSiteId] = useState(''), [bundleId, setBundleId] = useState('');
  const [delivery, setDelivery] = useState<SalePayload['delivery']>(() => capabilities?.paperCashReceipts ? 'paper' : 'receipt'), [pairingCode, setPairingCode] = useState(''), [phone, setPhone] = useState('');
  const [confirmed, setConfirmed] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  // Places, bundles and stock, read for the terms the service speaks by now. Without them nothing is sold, but a code can be scanned.
  const contract = allowanceContractVersion(), [loadedFor, setLoadedFor] = useState(0), loaded = loadedFor === contract, ready = loaded && !!capabilities;
  const [loading, setLoading] = useState(false), [loadProblem, setLoadProblem] = useState(''), [ended, setEnded] = useState(false);
  const [salesRead, setSalesRead] = useState(false), [salesProblem, setSalesProblem] = useState('');
  // The sale that has just gone through, so that its message gets the tick.
  const [saleDone, setSaleDone] = useState(''), [saleFailed, setSaleFailed] = useState('');
  // What went wrong with a scanned or typed code, shown where it was scanned or typed. A card this agent sold already leads to its sale.
  const [codeAnswer, setCodeAnswer] = useState<{ text: string; saleId?: string; failed?: number }>({ text: '' }), codeMessage = codeAnswer.text;
  const setCodeMessage = (text: string) => setCodeAnswer({ text });
  // This card or code certainly cannot be sold. Counted, so that the same answer to a second try is shown again.
  const failures = useRef(0);
  const refuseCode = (text: string, saleId?: string) => setCodeAnswer({ text, saleId, failed: ++failures.current });
  const [receipt, setReceipt] = useState<Receipt | null>(null), [codeAsked, setCodeAsked] = useState(false), [pending, setPending] = useState(() => savedRequest(staff.staffId, 'sale') !== null);
  // Pending covers both: a sale being sent for the first time, and one without an answer that must be checked.
  const [firstTry, setFirstTry] = useState(false), recovering = pending && !firstTry;
  const [cashReference, setCashReference] = useState<CashReference | null>(null);
  // The code being typed: from a printed card, or the shorter one on a customer's screen.
  const [cardCode, setCardCode] = useState(''), [card, setCard] = useState<(VoucherCard & { code: string }) | null>(null), [scanning, setScanning] = useState(false);
  // A scanned or typed code, kept until the page is ready and, for a customer's code, the selling site is known.
  const [scannedCode, setScannedCode] = useState('');
  const [tab, showTab] = useStaffTab(staff.staffId, agentTabs, () => savedRequestTab(staff.staffId), () => { hideReceipt(); setPrintNotice(''); setMessage(''); setMenuOpen(false); setScanning(false); setFoundSales(null); shiftForSale.current = false; }, true);
  const [menuOpen, setMenuOpen] = useState(false), [refreshVersion, setRefreshVersion] = useState(0);
  // Null until the first read, so Sell never claims a shift is missing without checking.
  const [openShifts, setOpenShifts] = useState<Shift[] | null>(null), [shiftsFailed, setShiftsFailed] = useState(false), [salesVersion, setSalesVersion] = useState(0);
  const checkingShift = !openShifts && !shiftsFailed;
  const askShift = () => { if (!openShifts && shiftsFailed) setSalesVersion(value => value + 1); };
  const [shiftRequest, setShiftRequest] = useState(0), [refundSale, setRefundSale] = useState<RefundSale | null>(null), [refundsWaiting, setRefundsWaiting] = useState(0);
  // True while a shift is being opened for the sale on this page.
  const shiftForSale = useRef(false);
  const deliveryChosen = useRef(false), siteSelect = useRef<HTMLSelectElement>(null), cashTick = useRef<HTMLInputElement>(null);
  const [printVersion, setPrintVersion] = useState(0);
  const [printNotice, setPrintNotice] = useState('');
  const [autoPrinter, setAutoPrinter] = useState<{ siteId: string; printerId: string } | null>(null);
  const [printOnConfirmation, setPrintOnConfirmation] = useState(false);
  const receiptRequest = useRef(0);
  const saleResult = useRef<HTMLParagraphElement>(null);
  const receiptHeading = useRef<HTMLHeadingElement>(null);
  const receiptId = receipt?.sale.id;
  useEffect(() => { if (receiptId) receiptHeading.current?.focus(); }, [receiptId]);
  const printChanged = () => setPrintVersion(value => value + 1);
  // Every sale has an invoice to download; sending one is the customer's wish.
  const [invoiceDelivery, setInvoiceDelivery] = useState<InvoiceDelivery>({ channel: 'download' });
  const [deliverySale, setDeliverySale] = useState<Sale | null>(null);
  // Recent sales: an answer stays in the row of the sale it belongs to.
  const [saleProblem, setSaleProblem] = useState<{ id: string; text: string } | null>(null), saleOpener = useRef<HTMLElement | null>(null);
  const [refundedSales, setRefundedSales] = useState<ReadonlySet<string>>(new Set());
  // What the search in Recent sales found; without one the list shows every sale.
  const [foundSales, setFoundSales] = useState<Sale[] | null>(null);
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
  const live = useRef(false), savedPayload = useRef<SalePayload | null>(null), savedKey = useRef(''), owner = `staff:${staff.staffId}`;
  // A late answer from an earlier copy of this page must not clear a newer sale.
  const finishSale = () => { if (isSavedMutation(owner, 'sale', savedKey.current)) finishMutation(owner, 'sale'); };
  const siteAllowsCash = (site: Site) => siteTakesCash(site, capabilities?.demo === true);
  const openShiftSites = (openShifts ?? []).map(shift => shift.siteId);
  const whereabouts = [sites, selectedSiteId, capabilities?.staffSales ? siteAllowsCash : undefined, openShiftSites, lastSellingSite(staff.staffId)] as const;
  const siteId = pending && savedPayload.current ? savedPayload.current.siteId : sellingSiteId(...whereabouts);
  // The default site can change when shifts load. The cash tick and any looked-up reference belong to one site.
  useEffect(() => { if (!savedPayload.current) { setConfirmed(false); setCashReference(null); } }, [siteId]);
  // One site choice for selling, payment links and shifts.
  function chooseSite(value: string) { setSiteId(value); rememberSellingSite(staff.staffId, value); setConfirmed(false); setCashReference(null);
    // A customer's code is checked again for the new place, without another scan.
    if (cashReference) setScannedCode(cashReference.code);
  }
  const siteCashApproved = sites.some(site => site.id === siteId && site.enabled !== false && siteAllowsCash(site));
  const nowhereOpen = ready && !sites.some(site => site.enabled !== false && siteAllowsCash(site));
  // The site this agent sells at takes no new sales any more, so they say where they are now.
  const pausedSite = ready && !pending && !nowhereOpen ? pausedSiteId(...whereabouts) : '';
  // With several sites, the default is only certain once the agent's open shifts are known.
  const shiftDecidesSite = (sites.length > 1 || !!pausedSite) && !selectedSiteId && checkingShift;
  // An agent may scan and fill in a sale first and say where they are afterwards.
  const cashPaused = !siteCashApproved && (!!siteId || nowhereOpen);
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
      if (live.current && digitalOwner.current === expected) showStock(result.inventory);
    }).catch(() => { /* The existing refresh action can retry an unavailable inventory read. */ });
  }
  const unsentSale = (): UnsentSale => ({ siteId: selectedSiteId, code: pending ? '' : cardCode, bundleId: pending || !handDelivery ? '' : bundleId });
  // A check that started with the page must still find a card that was scanned since.
  const unsent = useRef(unsentSale), heldSale = useRef<UnsentSale | null>(null);
  unsent.current = unsentSale;
  const returnedSale = useRef(useReturnedForm<UnsentSale>(staff.staffId, () => heldSale.current ?? unsentSale()));
  async function verify(code = '') { try { await verifyStaff(staff); } catch (error) { if (error instanceof ApiError && [401, 403].includes(error.status)) { heldSale.current ??= { ...unsent.current(), ...(code ? { code, bundleId: '' } : {}) }; setEnded(true); setLoadedFor(0); setSales([]); setSalesRead(false); setStock([]); hideReceipt(); startAgain(); setMessage(messageFor(error)); } throw error; } }
  const loads = useRef(0), madeMeanwhile = useRef<Sale[]>([]);
  /** Reads what a sale needs, all at once. A lost answer is asked for again, and the list of sales never holds the rest up. */
  async function load(quick = true): Promise<unknown> {
    const mine = ++loads.current, current = () => live.current && loads.current === mine;
    const ask = <T,>(read: () => Promise<T>) => quick ? readPatiently(read, () => !current()) : read();
    setBusy(true); setLoading(true); madeMeanwhile.current = [];
    const verified = ask(() => verify());
    Promise.all([ask(() => api<{ sales: Sale[]; hasMore: boolean; nextOffset: number | null }>('/api/staff/sales')), verified]).then(([history]) => {
      if (!current()) return;
      setSales([...madeMeanwhile.current.filter(made => !history.sales.some(sale => sale.id === made.id)), ...history.sales]);
      setNextOffset(history.hasMore ? history.nextOffset : null); setSalesRead(true); setSalesProblem('');
    }, error => { if (current()) setSalesProblem(unanswered(error) ? 'Your sales could not be loaded.' : messageFor(error)); });
    try {
      const [locations, catalogue, inventory] = await Promise.all([ask(() => api<{ sites: Site[] }>('/api/staff/sites')),
        ask(() => api<{ products: Product[] }>('/api/bundles')), ask(() => api<{ inventory: Stock[] }>('/api/staff/inventory')), verified]);
      if (!current()) return;
      setSites(locations.sites); rememberSiteNames(locations.sites); setProducts(catalogue.products); showStock(inventory.inventory); setLoadedFor(contract); setLoadProblem(''); setEnded(false); heldSale.current = null;
      const saved = savedRequest(staff.staffId, 'sale');
      // Another copy of this page has settled it meanwhile.
      if (!saved && !savedPayload.current) setPending(false);
      if (saved) try {
        const { key, payload } = JSON.parse(saved) as { key: string; payload: string }, draft = JSON.parse(payload) as SalePayload;
        savedPayload.current = draft; savedKey.current = key; deliveryChosen.current = true;
        setSiteId(draft.siteId); setBundleId(draft.bundleId); setDelivery(draft.delivery); setPairingCode(draft.pairingCode ?? ''); setPhone(draft.phone ?? ''); setCardCode(draft.cardCode ? formatVoucherCode(draft.cardCode) : ''); setInvoiceDelivery(draft.invoiceDelivery ?? { channel: 'download' }); setPending(true); setFirstTry(false);
      } catch (error) { setPending(false); throw error; }
    } catch (error) {
      if (!current()) return;
      const status = error instanceof ApiError ? error.status : 0;
      // A lost line does not end a sign-in, so the page and its scan button come back and keep trying.
      if (unanswered(error)) setEnded(false);
      if (loaded) setMessage(messageFor(error));
      // The older address refuses an Unlimited bundle until the service status is known. That is still loading, not a fault.
      else if (status !== 426 || capabilities) setLoadProblem(unanswered(error) ? 'Sites and stock could not be loaded yet. PasoFi keeps trying.' : messageFor(error));
      return error;
    } finally { if (current()) { setBusy(false); setLoading(false); } }
  }
  useEffect(() => { live.current = true; setInvoiceDelivery({ channel: 'download' }); return () => { live.current = false; ++receiptRequest.current; queueMicrotask(clearThermalReceipt); }; }, [staff.staffId, staff.version]);
  // Until the service status has answered, the older address is asked, which refuses a list with an Unlimited bundle. So the lists are read again then.
  useEffect(() => { void load(); }, [staff.staffId, staff.version, contract]);
  // No reload is needed after a bad line: the page asks again by itself, and at once when the line is back.
  const askAgain = useKeepAsking(!loaded && !ended, async quick => { if (loading) return; const error = await load(quick); if (error) throw error; });
  useEffect(() => { if (ready) setBundleId(value => value || onlyBundle()); }, [ready, products]);
  // With several bundles nothing is preselected, so a wrong price is never one tap away.
  function onlyBundle() { return ready && products.length === 1 ? products[0].id : ''; }
  const product = products.find(item => item.id === bundleId), available = stock.find(item => item.bundleId === bundleId)?.quantity ?? 0;
  // A printed card or a customer's code may allow more phones than a new voucher of today.
  const soldPhones = phonesAtOnce((delivery === 'card' ? card : pairedDelivery(delivery) ? cashReference?.quote : null) ?? product ?? {});
  async function readStock() { const result = await api<{ inventory: Stock[] }>('/api/staff/inventory'); if (live.current) showStock(result.inventory); }
  /** The service says there is less than this page shows, so its numbers are read again. */
  function recountStock() { void readStock().catch(() => { if (live.current) setStockLost(true); }); }
  function checkStock() { setMessage(''); void readStock().catch(error => { if (live.current) setMessage(messageFor(error)); }); }
  useKeepAsking(stockLost && !ended, readStock);
  /** An administrator may have published this bundle or given stock since the page loaded. */
  async function readBundle(id: string) {
    let known = products;
    if (!known.some(item => item.id === id)) { known = (await api<{ products: Product[] }>('/api/bundles')).products; if (live.current) setProducts(known); }
    if (!stock.some(item => item.bundleId === id && item.quantity > 0)) await readStock();
    return known.some(item => item.id === id);
  }
  async function lookupReference(code: string) {
    if (busy || pending || !capabilities?.staffSales || !siteCashApproved) return;
    setBusy(true); setConfirmed(false); setCashReference(null); setMessage('');
    try {
      await verify(code);
      const result = await api<Omit<CashReference, 'code' | 'openUntil'>>('/api/staff/cash-references/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, siteId }) });
      if (!live.current) return;
      if (result.status !== 'pending' || !result.quote) { refuseCode('This code is no longer waiting for payment. Ask the customer to check their receipt or to create a new code.'); return; }
      if (result.quote.siteId !== siteId) { setCodeMessage('This code couldn’t be checked for this site. Refresh and try again.'); return; }
      if (!await readBundle(result.quote.bundleId)) { setCodeMessage('The price of this bundle could not be shown. Choose Refresh, then check the code again.'); return; }
      if (!live.current) return;
      // The server decides whether a code is open; this phone's clock may be wrong.
      setCashReference({ ...result, code, openUntil: performance.now() + cashReferenceLifetimeMs }); setBundleId(result.quote.bundleId);
      checked.current = true;
    } catch (error) {
      if (!live.current) return;
      (refused(error) ? refuseCode : setCodeMessage)(outOfStock(error) ? noneToSell : messageFor(error));
      if (outOfStock(error)) recountStock();
    }
    finally { if (live.current) setBusy(false); }
  }
  function startCashSale(code: string) {
    if (pending) { setMessage('Finish the unconfirmed sale first, then scan the customer’s code again.'); return; }
    openTab('sell'); startAgain(); deliveryChosen.current = true; setDelivery('receipt');
    // It stays in the field, so a refused code can be corrected.
    setPairingCode(code); setCardCode(code); setScannedCode(code); setMessage('');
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
  // Back from signing in again: the same card, code or bundle, checked again. The cash tick starts empty.
  useEffect(() => {
    const held = returnedSale.current;
    if (!held || !loaded || !capabilities?.staffSales) return;
    returnedSale.current = null;
    if (pending) return;
    if (held.siteId) setSiteId(held.siteId);
    if (typeof held.code === 'string' && validCashCode(held.code)) cashSale.current(normalizeCashCode(held.code));
    else if (typeof held.code === 'string' && voucherCharacters.test(normalizePrintedVoucher(held.code))) void lookupCard(held.code);
    else if (typeof held.bundleId === 'string' && products.some(item => item.id === held.bundleId)) setBundleId(held.bundleId);
  }, [loaded, capabilities?.staffSales]);
  useEffect(() => {
    if (!scannedCode || busy || pending || !ready) return;
    if (!capabilities.staffSales) { setScannedCode(''); return; }
    if (!validCashCode(scannedCode)) { setScannedCode(''); void lookupCard(scannedCode); return; }
    if (!siteCashApproved || shiftDecidesSite) return;
    setScannedCode(''); void lookupReference(scannedCode);
  }, [scannedCode, busy, pending, ready, siteId, siteCashApproved, shiftDecidesSite]);
  /** Checks a card. Before the page is ready its code waits in the field, as a customer's code does. */
  async function lookupCard(raw = cardCode) {
    if (pending) return;
    const code = normalizePrintedVoucher(raw);
    startAgain(); setMessage(''); setCardCode(raw);
    if (!voucherCharacters.test(code)) { refuseCode('That code is not complete. A voucher card has 16 letters and numbers; a customer’s phone shows 10.'); return; }
    setCardCode(formatVoucherCode(code));
    if (!ready || busy) { returnedSale.current = null; setScannedCode(code); return; }
    if (!capabilities.voucherCards) { setCodeMessage('Voucher cards aren’t enabled here. Scan the QR code on the customer’s screen.'); return; }
    setBusy(true);
    try {
      await verify(formatVoucherCode(code));
      const result = await lookUpCard(code);
      if (!live.current) return;
      if (result.state === 'sold') { refuseCode(`Card ${result.serial} is already activated. Don’t take payment for it again.`, capabilities.salesSearch === true ? result.sale?.id : undefined); return; }
      if (result.state === 'void') { refuseCode(`Card ${result.serial} was cancelled. Don’t sell it; use another card.`); return; }
      if (!result.published || !await readBundle(result.bundleId)) { refuseCode(`Card ${result.serial} is for a bundle that is no longer on sale. Use another card and ask an administrator to cancel this one.`); return; }
      if (!live.current) return;
      deliveryChosen.current = true; setDelivery('card');
      setCard({ ...result, code }); setBundleId(result.bundleId);
    } catch (error) { if (live.current) (refused(error) ? refuseCode : setCodeMessage)(messageFor(error)); }
    finally { if (live.current) { checked.current = true; setBusy(false); } }
  }
  const cardReady = !!card && card.state === 'printed' && card.code === normalizePrintedVoucher(cardCode) && card.bundleId === bundleId;
  const deliveryAvailable = pending || (delivery === 'card' ? capabilities?.voucherCards === true : delivery === 'paper' ? capabilities?.paperCashReceipts === true : !smsDelivery(delivery) || smsAvailable);
  // A voucher sold without a card or a customer's code: shown, printed or sent by SMS.
  const handDelivery = delivery === 'paper' || delivery === 'sms', handSales = capabilities?.paperCashReceipts === true || smsAvailable;
  const checkedCode = cardReady || !!cashReference, codeWaiting = validCashCode(scannedCode) && ready && !busy && !siteCashApproved && !nowhereOpen;
  // Sales are switched off, or no place takes cash: a notice stands where the scan button would be.
  const salesOff = !!capabilities && !capabilities.staffSales, nothingToSell = salesOff || nowhereOpen;
  // What the sale is about is known: only then come the price, the cash tick and the button.
  const chosen = pending || (!nothingToSell && (checkedCode || (handSales && handDelivery && !!product && !codeWaiting)));
  function chooseBundle(value: string) {
    // The last customer's voucher must not stay beside the next sale.
    hideReceipt(); setPrintNotice('');
    setBundleId(value); setCardCode(''); setPairingCode(''); setScannedCode(''); setCodeMessage(''); setMessage(''); setConfirmed(false);
    if (!handDelivery) chooseDelivery(capabilities?.paperCashReceipts ? 'paper' : 'sms');
  }
  const saleAvailable = ready && ((!!capabilities.staffSales && siteCashApproved && deliveryAvailable && (pending || !checkingShift)) || (pending && !!capabilities.cashReceiptRecovery));
  // The scan button is there from the first moment, whatever still loads or is missing. Only these take its place.
  const scanOffered = !nothingToSell && !pending && !checkedCode && !codeWaiting;
  // A code read now would lead nowhere, so an open camera closes.
  const scanEnds = ended || nothingToSell;
  useEffect(() => { if (scanEnds) setScanning(false); }, [scanEnds]);
  const readsCards = !capabilities || capabilities.voucherCards === true;
  async function sell(event: React.FormEvent) {
    event.preventDefault(); if (busy || !confirmed || !saleAvailable || (!pending && !product)) return;
    if (!pending && delivery === 'card' && !cardReady) { setConfirmed(false); setMessage('Scan the card again before you take the cash.'); return; }
    if (!pending && pairedDelivery(delivery) && (!cashReference || cashReference.code !== normalizeCashCode(pairingCode) || cashReference.quote.siteId !== siteId || cashReference.quote.bundleId !== bundleId || cashReference.openUntil <= performance.now())) { startAgain(); refuseCode('The customer’s code has expired. Ask for a new one before you take the cash.'); return; }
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
    let firstTry = false, sent = false;
    try {
      await verify();
      // A new idempotency key has no earlier request that could still be finishing.
      firstTry = !pending && isFirstTry(owner, 'sale');
      // An unconfirmed sale keeps its own key, also when an earlier copy of this page has just finished it.
      if (pending) keepMutation(owner, 'sale', savedKey.current, payload);
      const key = mutationIntent(owner, 'sale', payload); savedPayload.current = payload; savedKey.current = key; setPending(true); setFirstTry(firstTry); sent = true;
      const result = await api<{ sale: Sale; replayed: boolean; card?: { serial: string } | null }>('/api/staff/sales', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(payload) });
      finishSale();
      if (!live.current) return;
      rememberSellingSite(staff.staffId, payload.siteId);
      savedPayload.current = null; setPending(false); startAgain(); setSales(previous => [result.sale, ...previous.filter(item => item.id !== result.sale.id)]); madeMeanwhile.current.unshift(result.sale);
      setSalesVersion(value => value + 1); sold.current = result.sale.delivery !== 'paper';
      const done = `${result.sale.simulation ? 'Demo sale' : 'Sale'} confirmed: ${money(result.sale.priceMinor, result.sale.currency)}. ${result.replayed ? 'This is the sale you were checking. It was counted once.' : result.sale.delivery === 'card' ? `Card ${result.card?.serial ?? ''} is active. Hand it to the customer. They scan it or enter its code under Redeem voucher.` : result.sale.delivery === 'paper' ? 'Give the customer the voucher below.' : smsDelivery(result.sale.delivery) ? 'The voucher is issued. An SMS request does not mean the SMS has arrived.' : 'It appears on the customer’s phone by itself while their page is open.'}`;
      setMessage(done); if (!result.replayed) setSaleDone(done);
      if (result.sale.delivery === 'paper') {
        const request = ++receiptRequest.current;
        void loadReceipt(result.sale, request).catch(() => {
          if (live.current && receiptRequest.current === request) setPrintNotice('Sale confirmed. Open its receipt in Recent sales to see the voucher.');
        });
        if (selectedPrint && !result.replayed && printEligible(result.sale)) void autoQueue(result.sale, selectedPrint, request);
      }
      // The next customer's code can be scanned at once. It is checked when the stock is known.
      setLoading(true);
      try { await readStock(); } catch { if (live.current) setStockLost(true); }
    } catch (error) {
      // Only these domain rejections run after the same-key replay lock and roll back.
      // Gateway/availability errors can race another committed request and stay pending.
      const invalidSavedRequest = error instanceof ApiError && error.status === 400 && error.code === 'invalid_sale' && !!invalid;
      // Site acceptance and the SMS switch are fixed service settings checked
      // before any sale is written, so an earlier try met the same refusal.
      // SMS availability is live: only a first try is certainly not recorded.
      const smsUnavailable = error instanceof ApiError && error.status === 503 && error.code === 'sms_delivery_unavailable';
      const rolledBack = invalidSavedRequest || (smsUnavailable && firstTry) || (error instanceof ApiError && error.status === 409 && ['cash_sale_site_unavailable', 'cash_site_not_accepted', 'time_only_unavailable', 'time_only_site_unavailable', 'sms_delivery_disabled', 'out_of_stock', 'bundle_unavailable', 'pairing_unavailable', 'pairing_terms_mismatch', 'shift_required', 'pairing_required', 'invalid_phone', 'cash_confirmation_required', 'cash_amount_mismatch', 'card_not_found', 'card_already_sold', 'card_void', 'card_other_agent', 'card_bundle_mismatch'].includes(error.code));
      if (rolledBack) { finishSale(); savedPayload.current = null; }
      if (live.current) {
        setFirstTry(false);
        const signedOut = error instanceof ApiError && [401, 403].includes(error.status);
        if (!sent && !pending) {
          // Nothing left this phone, so the sale stays as it was filled in.
          notRecorded(signedOut ? 'This sale was not recorded. Sign in again, then confirm it.' : 'Not sent. No sale was recorded. Check your connection, then confirm again.');
        } else if (rolledBack) {
          setPending(false); setConfirmed(false); setCashReference(null); setCard(null);
          // A refused code goes back into its field; a refused card keeps its own.
          if (payload.pairingCode) setCardCode(payload.pairingCode);
          // Neither turns into the sale of a new voucher for the same bundle.
          if (payload.delivery !== 'paper' && payload.delivery !== 'sms') { setBundleId(onlyBundle()); usualDelivery(); }
          if (outOfStock(error)) recountStock();
          if (error instanceof ApiError && error.code === 'shift_required') setSalesVersion(value => value + 1);
          const smsRefused = smsUnavailable || (error instanceof ApiError && error.code === 'sms_delivery_disabled');
          if (smsDelivery(payload.delivery) && (!smsAvailable || smsRefused)) {
            setDelivery(withoutSms(payload.delivery)); setPhone('');
          }
          notRecorded(`${invalidSavedRequest ? invalid : outOfStock(error) ? `${noneLeft} Give the cash back and ask an administrator for stock.` : messageFor(error)} No sale was recorded.`);
        } else if (smsUnavailable) setMessage('SMS delivery isn’t working right now. An earlier try of this sale may still be finishing. Check it again in a minute; don’t take cash again.');
        // The panel for an unconfirmed sale already says what to do; only a sign-in adds to it.
        else setMessage(messageFor(error instanceof ApiError && error.status >= 500 ? null : error, 'PasoFi could not confirm this sale yet. Wait a moment, then check it again.'));
      }
    }
    finally { if (live.current) { setBusy(false); setLoading(false); } }
  }
  function notRecorded(text: string) { setMessage(text); setSaleFailed(text); sold.current = true; }
  function hideReceipt() { ++receiptRequest.current; setReceipt(null); setCodeAsked(false); setDeliverySale(null); setSaleProblem(null); }
  function closeSale() { hideReceipt(); setPrintNotice(''); if (saleOpener.current?.isConnected) saleOpener.current.focus(); }
  function openTab(value: AgentTab) { if (value === tab) setMenuOpen(false); else showTab(value); }
  function openShift() { setShiftRequest(value => value + 1); if (siteId) setSiteId(siteId); openTab('shifts'); shiftForSale.current = true; }
  /** Back to the sale that was waiting for this shift, with its card or code still there. */
  function shiftOpened(place: string) {
    if (!shiftForSale.current) return;
    openTab('sell'); setMessage(`Shift open at ${place}.`);
    // A code that was refused for want of a shift is checked again; the cash tick starts empty.
    if (checkedCode || !cardCode) return;
    if (validCashCode(cardCode)) startCashSale(normalizeCashCode(cardCode));
    else if (voucherCharacters.test(normalizePrintedVoucher(cardCode))) void lookupCard();
  }
  function requestRefund(sale: Sale) {
    setRefundSale(previous => ({ request: (previous?.request ?? 0) + 1, saleId: sale.id, summary: `${bundleTerms(sale, sale.validitySeconds)} · ${money(sale.priceMinor, sale.currency)} · ${sale.siteName} · ${staffDate(sale.soldAt)}${sale.cardSerial ? ` · Card ${sale.cardSerial}` : ''}` }));
    openTab('refunds');
  }
  function scan() { setMessage(''); setCodeMessage(''); scanOpener.current = document.activeElement as HTMLElement | null; setScanning(true); }
  function scanned(kind: ScannedKind, code: string) {
    setScanning(false); checked.current = true;
    if (kind === 'cash') { returnedSale.current = null; startCashSale(code); } else void lookupCard(code);
  }
  function stopScan(problem?: string) {
    setScanning(false); if (problem) setCodeMessage(problem);
    // "Scan another" is gone by now, so the way back leads to the scan button.
    if (!scanOpener.current?.isConnected) scanButton.current?.focus({ preventScroll: true });
  }
  /** The code typed on Sell: from a printed card, or the shorter one on a customer's screen. */
  function checkTypedCode(event: React.FormEvent) {
    event.preventDefault();
    if (validCashCode(cardCode)) { checked.current = true; returnedSale.current = null; startCashSale(normalizeCashCode(cardCode)); return; }
    if (!readsCards) { refuseCode('Enter all 10 letters and numbers of the customer’s code.'); return; }
    void lookupCard();
  }
  /** How a voucher sold without a card or code reaches the customer. */
  function usualDelivery() { deliveryChosen.current = false; setDelivery(capabilities?.paperCashReceipts ? 'paper' : 'receipt'); }
  /** Back to the start of a sale: scan, type a code or pick a bundle. */
  function startAgain() {
    hideReceipt(); setPrintNotice('');
    setCard(null); setCardCode(''); setPairingCode(''); setScannedCode(''); setCashReference(null); setPhone(''); setConfirmed(false); setCodeMessage('');
    setBundleId(onlyBundle()); setInvoiceDelivery({ channel: 'download' }); usualDelivery();
  }
  function chooseDelivery(next: SalePayload['delivery']) { deliveryChosen.current = true; setDelivery(next); setConfirmed(false); }
  // Once a code has been read or refused, go to what is needed next.
  const scanOpener = useRef<HTMLElement | null>(null), scanButton = useRef<HTMLButtonElement>(null), checked = useRef(false);
  useEffect(() => {
    if (scanning || busy || !checked.current) return;
    checked.current = false;
    const opener = scanOpener.current?.isConnected ? scanOpener.current : scanButton.current, next = ready && !siteCashApproved && (cardReady || scannedCode) ? siteSelect.current : cardReady || cashReference ? cashTick.current : opener;
    scanOpener.current = null; next?.focus({ preventScroll: true });
    if (next && next !== opener) next.scrollIntoView({ block: 'center' });
  }, [scanning, busy, cashReference]);
  // The result is above the button that was pressed. A new voucher brings its own receipt into view.
  const sold = useRef(false);
  useEffect(() => {
    if (busy || !sold.current) return;
    sold.current = false; saleResult.current?.scrollIntoView({ block: 'center' });
  }, [busy]);
  async function loadReceipt(sale: Pick<Sale, 'id'>, request: number) {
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
        if (receiptRequest.current === request) setPrintNotice('The printer changed. The voucher is on the receipt below.');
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
  async function reveal(sale: Pick<Sale, 'id'>) {
    if (busy) return; setBusy(true); setMessage(''); setPrintNotice(''); hideReceipt();
    const request = receiptRequest.current;
    try { await verify(); await loadReceipt(sale, request); }
    catch (error) { if (live.current) setSaleProblem({ id: sale.id, text: messageFor(error) }); }
    finally { if (live.current) setBusy(false); }
  }
  /** One of this agent's own sales, by the number of its card or invoice. */
  async function findSale(search: string, current: () => boolean) {
    allSales();
    if (search.includes('@')) return 'Only an administrator can search by email. Type the card or invoice number.';
    try {
      await verify(); const result = await searchSales(search); if (!current()) return '';
      setFoundSales(result.sales); const count = result.sales.length;
      return count ? `${count} ${count === 1 ? 'sale' : 'sales'} found.` : `Nothing found in your own sales. ${checkNumber(search)}`;
    } catch (error) { if (current()) setFoundSales(null); throw error; }
  }
  function allSales() { setFoundSales(null); hideReceipt(); setPrintNotice(''); }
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
  const inStock = stock.reduce((total, item) => total + item.quantity, 0);
  const shiftAtSite = openShifts?.find(shift => shift.siteId === siteId && (!product || shift.currency === product.currency));
  // Nothing may be collected for a bundle this agent cannot hand over.
  const noStock = chosen && !pending && !!product && available < 1;
  // Without a tick and a button the answer to the last sale stands at the top, so the screen follows it there.
  useEffect(() => { if (noStock && message && message === saleFailed) saleResult.current?.scrollIntoView({ block: 'center' }); }, [noStock]);
  // Nor at a place that takes no cash. The notice beside the place says so.
  const takesCash = chosen && !noStock && (pending || !cashPaused);
  const siteName = sites.find(site => site.id === siteId)?.name ?? '';
  // After a sale it follows the form; in Recent sales it opens inside the row of its sale.
  const shownReceipt = <>{printNotice && <p className="feedback" role="status">{printNotice}</p>}
    {receipt && <section className="private-receipt">
      <div className="workspace-section-head"><h3 ref={receiptHeading} tabIndex={-1}>Customer’s receipt</h3><button className="secondary" onClick={closeSale}>Hide receipt</button></div>
      <ReceiptCode voucher={receipt.voucher} qr asked={codeAsked} onAsk={() => setCodeAsked(true)} />
      <strong>{termsWithPhones(receipt.sale, receipt.sale.validitySeconds)} · {money(receipt.sale.priceMinor, receipt.sale.currency)}</strong>
      <PhonesOnline sale={sales.concat(foundSales ?? []).find(sale => sale.id === receipt.sale.id)} />
      {voucherAdvice(receipt).map(text => <p key={text}>{text}</p>)}
      <div className="purchase-actions">
        {codeReadable(receipt.voucher, codeAsked) && <button className="secondary" onClick={copyVoucher}>Copy voucher</button>}
        {receipt.voucher.code && cashReceiptPaid(receipt.sale) && (!capabilities?.receiptPrinting || receipt.sale.delivery !== 'paper')
          && <button className="secondary" disabled={busy} onClick={printReceipt}>Print receipt</button>}
        {capabilities?.invoices && <InvoiceDownload scope="staff" ownerKey={`${owner}:${staff.version}`} verify={verify} saleId={receipt.sale.id} disabled={busy} />}
      </div>
      {receipt.sale.cardSerial && <small>Card {receipt.sale.cardSerial}</small>}
      <small>{receipt.sale.siteName} · {staffDate(receipt.sale.soldAt)} · Start by {staffDate(receipt.sale.startBy)}</small>
      <small className="cash-evidence">{cashDescription(receipt.sale.payment, receipt.sale.simulation)}</small>
      <small>Sale reference: {receipt.sale.id}</small>
      {shareableVoucher && <VoucherShare key={`${receipt.sale.id}:${receipt.voucher.id}`} receipt={receipt} />}
      {capabilities?.receiptPrinting && printEligible(receipt.sale) && <ReceiptPrintControls key={receipt.sale.id}
        receipt={receipt} staff={staff} verify={verify} refreshVersion={printVersion} onChanged={printChanged}
        nativeEnabled={nativeReceiptRoute(capabilities)} />}
    </section>}</>;
  // Beside the button on Sell: a warning such as "already activated" must not scroll out of view.
  const sellMessage = tab === 'sell' && !ended;
  const saleMessage = message && <p ref={saleResult} key={message === saleDone || message === saleFailed ? message : 'message'} className={message === saleDone ? 'feedback feedback-success' : message === saleFailed ? 'feedback feedback-failed' : 'feedback'} role="status">
    {message === saleDone ? <SuccessMark /> : message === saleFailed && <FailureMark />}{message}</p>;
  const unconfirmedSale = <p className="notice">One sale is not confirmed yet. Don’t take cash again. Checking it can’t sell it twice. After that, scan the next one.</p>;
  const notLoaded = loadProblem && !loaded && !ended && <NotLoaded busy={busy} again={() => { askAgain(); askShift(); }}>{loadProblem}{scannedCode && ' The code is kept.'}</NotLoaded>;
  return <div className="agent-workspace"><div className={`admin-layout${agentLoadedPages.has(tab) ? ' can-refresh' : ''}`}>
    <button type="button" className="secondary admin-menu-toggle" aria-expanded={menuOpen} aria-controls="agent-nav" onClick={() => setMenuOpen(open => !open)}>
      <span aria-hidden="true">☰</span> Menu · {agentTabLabels[tab]}{refundsWaiting > 0 && tab !== 'refunds' ? ` · ${refundsWaiting} refund${refundsWaiting === 1 ? '' : 's'} to return` : ''}
    </button>
    <nav id="agent-nav" className={`admin-nav${menuOpen ? ' open' : ''}`} aria-labelledby="agent-nav-title">
      <h3 className="admin-nav-title" id="agent-nav-title">Selling</h3>
      <div className="admin-nav-group"><div className="admin-nav-items">{tabs.map(value => <button key={value} type="button"
        className={tab === value ? 'selected' : ''} aria-current={tab === value ? 'page' : undefined}
        onClick={() => openTab(value)}>{agentTabLabels[value]}{value === 'refunds' && refundsWaiting > 0 ? ` (${refundsWaiting})` : ''}</button>)}</div></div>
    </nav>
    <div className="admin-panel">
    <header className="admin-page-head"><h3>{agentTabLabels[tab]}</h3>
      {agentLoadedPages.has(tab) && <button className="secondary" disabled={busy} aria-label="Refresh inventory and sales" onClick={() => { setMessage(''); setRefreshVersion(value => value + 1); setFoundSales(null); askShift(); void load(); }}>Refresh</button>}</header>
        {message && !sellMessage && <p className="feedback" role="status">{message}</p>}{!sellMessage && (notLoaded || (!loaded && !ended && !message && <p role="status">Loading sites…</p>))}
    {sellMessage && <><section className="workspace-card sale-card">{capabilities?.demo && <h3>Try a demo sale</h3>}
      {salesOff && <p className="notice" role="status">Voucher sales are paused.</p>}
      {(!takesCash || !loaded) && saleMessage}
      {/* 1. What is being sold: a card, a customer's code or a bundle picked here. */}
      {scanOffered && <>
        <CodeEntry scanLabel={readsCards ? 'Scan voucher or customer’s code' : 'Scan customer’s code'} label={readsCards ? 'Or type the code from the voucher or the customer’s phone' : 'Or type the customer’s code'} scanButton={scanButton}
          value={cardCode} busy={busy && !loading} onScan={scan} onChange={value => { setCardCode(value); setScannedCode(''); setCodeMessage(''); }} onCheck={checkTypedCode}>
          {codeMessage && <p key={codeAnswer.failed ?? 'message'} className={codeAnswer.failed ? 'feedback feedback-failed' : 'feedback'} role="status">{codeAnswer.failed && <FailureMark />}{codeMessage}</p>}
          {codeAnswer.saleId && <button type="button" className="secondary" disabled={busy} onClick={event => { saleOpener.current = event.currentTarget; void reveal({ id: codeAnswer.saleId! }); }}>Open this sale</button>}
          {codeAnswer.saleId && saleProblem?.id === codeAnswer.saleId && <ActionResult text={saleProblem.text} />}
        </CodeEntry>
        {ready && handSales && <label className="sale-bundle">Or sell a new voucher<select disabled={busy} value={handDelivery ? bundleId : ''} onChange={event => chooseBundle(event.target.value)}><option value="">Choose a bundle</option>{products.map(item => <option key={item.id} value={item.id}>{termsWithPhones(item, item.validity_seconds)} · {money(item.price_minor, item.currency)}{stock.some(entry => entry.bundleId === item.id && entry.quantity > 0) ? '' : ' · none left'}</option>)}</select></label>}
      </>}
      {notLoaded || (!ready || (scannedCode && (loading || (shiftDecidesSite && siteCashApproved)))) && <p className="sale-waits" role="status">{scannedCode ? 'The code is kept and checked in a moment.' : loaded ? 'Checking whether sales are open…' : 'Loading sites…'}</p>}
      {!loaded && recovering && unconfirmedSale}
      {loaded && <form className="form-grid" onSubmit={sell}>
        {recovering && unconfirmedSale}
        <div role="status">{chosen && product && <div className="summary-tile">
          <small>{recovering ? 'Not confirmed yet' : noStock ? 'Not in your stock' : takesCash ? 'Take exactly' : 'Price'}</small><strong>{money(product.price_minor, product.currency)}</strong>
          <span>{bundleTerms(product, product.validity_seconds)}</span>{soldPhones && <span>{soldPhones}</span>}
          {delivery === 'card' ? <span>{card ? `Card ${card.serial}` : `Voucher code ${cardCode}`}</span>
            : pairedDelivery(delivery) ? <span>Customer’s code {pairingCode}{cashReference && ` · valid until ${staffDate(cashReference.expiresAt)}`}</span>
              : <span>{available} in stock</span>}
        </div>}</div>
        {noStock && <div className="notice shift-state"><p>{noneToSell}</p><button type="button" className="secondary" disabled={busy} onClick={checkStock}>Check again</button></div>}
        {stockLost && !noStock && <NotLoaded busy={busy} again={checkStock}>Your stock could not be updated.</NotLoaded>}
        {/* 2. Where: remembered from the last sale. Agents may sell at any active site; the one shown here is recorded. */}
        {codeWaiting && <p className="notice">The customer’s code is ready. Choose where you’re selling to check it.</p>}
        <label>Selling at<select ref={siteSelect} required disabled={busy || !capabilities?.staffSales || pending} value={siteId} onChange={event => chooseSite(event.target.value)}><option value="">Choose where you are</option>{pending && siteId && !sites.some(site => site.id === siteId) && <option value={siteId}>Site from saved request</option>}{sites.map(site => <option key={site.id} value={site.id} disabled={site.enabled === false}>{site.name}{!siteAllowsCash(site) ? ' · Cash sales paused' : ''}</option>)}</select></label>
        {!!capabilities?.staffSales && pausedSite && !shiftDecidesSite && <p className="notice">{pausedSales(sites, pausedSite)}</p>}
        {!!capabilities?.staffSales && !pending && cashPaused && <p className="notice">{nowhereOpen ? 'Cash sales are paused at every site.' : 'Cash sales are paused at this site. Choose another one.'}</p>}
        {!!capabilities?.staffSales && !pending && siteCashApproved && openShifts && (shiftAtSite
          ? <p className="shift-state">Shift open</p>
          : <div className="notice shift-state"><p>You have no open shift at {siteName}. Open one before you take cash.</p><button type="button" className="secondary" onClick={openShift}>Open a shift</button></div>)}
        {!!capabilities?.staffSales && !pending && siteCashApproved && !openShifts && shiftsFailed && <div className="notice shift-state"><p>Your shift could not be checked.</p><button type="button" className="secondary" disabled={busy} onClick={askShift}>Try again</button></div>}
        {takesCash && !pending && siteCashApproved && checkingShift && <p className="notice" role="status">Checking your shift… Don’t take cash yet.</p>}
        {/* 3. The cash, once the sale is known. */}
        {takesCash && <>
          {(smsAvailable || (pending && smsDelivery(delivery))) && delivery !== 'card' && <label>Customer delivery<select value={delivery} disabled={busy || pending || cashPaused} onChange={event => chooseDelivery(event.target.value as SalePayload['delivery'])}>
            {pairedDelivery(delivery) ? <><option value="receipt">On the customer’s phone</option><option value="both">On the customer’s phone and by SMS</option></>
              : <>{(capabilities?.paperCashReceipts || delivery === 'paper') && <option value="paper">Show, copy or print the voucher</option>}<option value="sms">Send the voucher by SMS</option></>}
          </select></label>}
          {smsDelivery(delivery) && <label>Customer mobile number<input type="tel" required autoComplete="off" placeholder="+263…" maxLength={20} disabled={busy || pending || cashPaused} value={phone} onChange={event => { setPhone(event.target.value); setConfirmed(false); }} /><small>{delivery === 'sms' ? 'Check the number with the customer: whoever receives the voucher can use it.' : 'The voucher stays with the customer’s account.'}</small></label>}
          {capabilities?.invoices && (capabilities.invoiceEmail || capabilities.invoiceSms || invoiceDelivery.channel !== 'download') && <details className="sale-invoice" open={invoiceDelivery.channel !== 'download' || undefined}><summary>Send an invoice (optional)</summary>
            <InvoiceDeliveryFields value={invoiceDelivery} onChange={value => { setInvoiceDelivery(value); setConfirmed(false); }} disabled={busy || !capabilities.staffSales || cashPaused || pending} emailEnabled={capabilities.invoiceEmail} smsEnabled={capabilities.invoiceSms} showUnavailableSms={false} /></details>}
          <label className="check-label"><input ref={cashTick} type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={busy} />{recovering ? 'I will not take cash again for this sale.' : capabilities?.demo ? `I confirm this simulated sale records ${product ? money(product.price_minor, product.currency) : 'the displayed amount'} in cash. No real money was received.` : `I have received ${product ? money(product.price_minor, product.currency) : 'the displayed amount'} in cash from this customer.`}</label>
          {saleMessage}
          {delivery === 'paper' && !pending && autoPrinter?.siteId === siteId
            && <label className="check-label"><input type="checkbox" checked={printOnConfirmation} disabled={busy}
              onChange={event => setPrintOnConfirmation(event.target.checked)} />Queue receipt print after this sale</label>}
          {!siteId && !pending && <p className="notice">Choose where you’re selling first.</p>}
          <button className="primary" disabled={busy || !confirmed || !saleAvailable || (!pending && (!product || available < 1 || (pairedDelivery(delivery) && !cashReference) || (delivery === 'card' && !cardReady)))}>{pending && busy ? recovering ? 'Checking this sale…' : 'Confirming the sale…' : pending ? 'Check this sale' : capabilities?.demo ? 'Confirm demo sale' : delivery === 'card' ? 'Confirm cash and activate card' : 'Confirm cash and issue voucher'}</button>
        </>}
        {(checkedCode || codeWaiting) && !pending && !nothingToSell && <button type="button" className="secondary" disabled={busy} onClick={() => { startAgain(); scan(); }}>Scan another</button>}
      </form>}
    </section>{!loaded ? null : stock.length === 0 ? <p className="notice">You have no stock yet. Ask an administrator for some.</p>
      : <details className="agent-stock"><summary>Your stock · {inStock} {inStock === 1 ? 'voucher' : 'vouchers'}</summary><ul className="inventory-list">{stock.map(item => <li key={item.bundleId}><strong>{bundleLabel(products, item.bundleId)}</strong><strong>{item.quantity}</strong></li>)}</ul></details>}</>}
    {/* These sections stay loaded while hidden, so a half-filled shift, refund or
        payment link form is still there when the agent comes back to it. */}
    {loaded && <div hidden={tab !== 'digital'}><AgentDigitalSales staff={staff} capabilities={capabilities} sites={sites} products={products} stock={stock} onInventoryChanged={refreshDigitalInventory} refreshVersion={refreshVersion}
      showing={tab === 'digital'} selectedSiteId={selectedSiteId} openShiftSites={openShiftSites} onSite={chooseSite} /></div>}
    <div hidden={tab !== 'shifts'}><CashShifts staff={staff} selling={!!capabilities?.staffSales} active={tab === 'shifts'} salesVersion={salesVersion}
      openRequest={shiftRequest} selectedSiteId={selectedSiteId} onSite={chooseSite} onShifts={open => { setShiftsFailed(!open); if (open) setOpenShifts(open); }} onOpened={shiftOpened} /></div>
    <div hidden={tab !== 'refunds'}><CashRefunds staff={staff} active={tab === 'refunds'} sale={refundSale} onChooseSale={() => openTab('sales')} onWaiting={setRefundsWaiting} bundleName={id => bundleLabel(products, id)}
      onSales={ids => setRefundedSales(previous => ids.every(id => previous.has(id)) ? previous : new Set([...previous, ...ids]))} onChanged={() => setSalesVersion(value => value + 1)} /></div>
    {tab !== 'sales' && shownReceipt}
    {loaded && tab === 'printer' && capabilities?.receiptPrinting && <div className="printer-settings">
      <PrinterCenter staff={staff} sites={sites} preferredSiteId={receipt?.sale.siteId ?? siteId}
        verify={verify} refreshVersion={printVersion} onChanged={printChanged}
        nativeEnabled={nativeReceiptRoute(capabilities)} />
    </div>}
    {loaded && tab === 'sales' && <section className="workspace-card">{capabilities?.salesSearch === true && sales.length > 0 && <PurchaseField key={refreshVersion} hint="Card number or invoice number" find={findSale} onClear={allSales} />}
      {salesProblem ? <NotLoaded busy={busy} again={() => void load()}>{salesProblem}</NotLoaded> : !salesRead && <p role="status">Loading your sales…</p>}
      {sales.length === 0 ? salesRead && <p>No sales recorded for your account yet.</p> : <ul className="sale-list">{(foundSales ?? sales).map(sale => <li key={sale.id}>
      <div><strong>{bundleTerms(sale, sale.validitySeconds)} · {money(sale.priceMinor, sale.currency)}</strong>
        <small>{staffDate(sale.soldAt)} · {sale.siteName} · {saleKind(sale)}{sale.simulation ? ' · Demo' : ''}</small>
        {!sale.payment && <small>{cashDescription(sale.payment, sale.simulation)}</small>}
        {sale.commissionMinor > 0 && <small>Commission: {money(sale.commissionMinor, sale.currency)}</small>}</div>
      <div className="purchase-actions"><button type="button" className="secondary" disabled={busy} onClick={event => { saleOpener.current = event.currentTarget; void reveal(sale); }}>View receipt</button>
        {smsDelivery(sale.delivery) && <button type="button" className="secondary" disabled={busy} onClick={event => { saleOpener.current = event.currentTarget; hideReceipt(); setPrintNotice(''); setDeliverySale(sale); }}>SMS status</button>}
        {sale.payment?.method === 'cash' && (refundedSales.has(sale.id) ? <small>Listed under Refunds</small> : <button type="button" className="text-button" disabled={busy} onClick={() => requestRefund(sale)}>Request refund</button>)}</div>
      {receipt?.sale.id === sale.id && <div className="sale-opened">{shownReceipt}</div>}
      {saleProblem?.id === sale.id && <div className="sale-opened"><ActionResult text={saleProblem.text} /></div>}
      {deliverySale?.id === sale.id && <div className="sale-opened"><DeliveryStatus key={sale.id} staff={staff} sale={sale} enabled={!!capabilities?.deliverySms} close={closeSale} /></div>}
    </li>)}</ul>}{!foundSales && nextOffset !== null && <button className="secondary" disabled={busy} onClick={more}>Load more sales</button>}</section>}
    {scanning && !scanEnds && <CardScanner cards={readsCards} onCode={scanned}
      onClose={stopScan} />}
    </div>
  </div></div>;
}
