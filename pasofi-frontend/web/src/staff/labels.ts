import { type Product, type Site, bundleTerms, money, staffTimeZone, validCamelAllowanceTerms } from '../business';
import type { Invoice } from '../invoice-delivery';
import { planName } from '../planName';

/** A bundle as customers ask for it, such as "5 GB · 7 days". A version that is no longer listed keeps its internal name. */
export function bundleLabel(products: Product[], id: string) {
  const product = products.find(item => item.id === id);
  return product ? bundleTerms(product, product.validity_seconds) : planName(id);
}

/** The same with its price, for lists where bundles are told apart. */
export function pricedBundle(products: Product[], id: string) {
  const product = products.find(item => item.id === id);
  return bundleLabel(products, id) + (product ? ` · ${money(product.price_minor, product.currency)}` : '');
}

/** What an invoice or a payment is for. Empty when the service does not say. */
export function boughtTerms(invoice?: Pick<Invoice, 'bundle'>) {
  const bundle = invoice?.bundle;
  return bundle && validCamelAllowanceTerms(bundle) && Number.isSafeInteger(bundle.validitySeconds) && bundle.validitySeconds > 0 ? bundleTerms(bundle, bundle.validitySeconds) : '';
}

/** How a sale reached the customer. */
export const saleKinds: Record<string, string> = { card: 'Printed card', paper: 'New voucher', receipt: 'Customer’s code', sms: 'SMS', both: 'Customer’s code and SMS' };
/** The same for one sale. A printed card is named by its number, which the customer still holds. */
export const saleKind = (sale: { delivery: string; cardSerial?: string }) => sale.cardSerial ? `Card ${sale.cardSerial}` : saleKinds[sale.delivery] ?? sale.delivery;
export const sentBySms = (delivery: string) => delivery === 'sms' || delivery === 'both';

/** The way back for a customer whose phone has lost the bundle. The website itself says when a code cannot do it. */
export const codeAgain = 'Bundle lost but not used up? The customer can enter the same code again on the PasoFi website, or sign in if they have an account.';
const voucherStates: Record<string, string> = {
  valid: 'Not used yet.', redeemed: `Used: the customer has added it to their phone or account. ${codeAgain}`,
  voided_refund_due: 'Cancelled for a refund. The cash has not been returned yet.', refunded: 'Refunded.', revoked: 'Replaced or cancelled. It can no longer be used.',
};
/** What the voucher on a receipt can still do. */
export const voucherState = (voucher: { state: string; code?: string | null }) => (voucherStates[voucher.state] ?? 'This voucher can no longer be used.') + (voucher.state === 'valid' && voucher.code ? ' Give this only to the customer for this sale.' : '');

/** Agents may take cash at this site. The Online location never takes any. */
export const siteTakesCash = (site: Site, demo = false) => demo || site.cashSalesApproved === true;
/** One status for a site, the same on every staff page. */
export function siteStatus(site: Site, demo = false): { text: string; tone: 'status-approved' | 'status-pending' | '' } {
  if (site.enabled === undefined) return { text: 'Unknown', tone: '' };
  if (!site.enabled) return { text: 'Paused', tone: 'status-pending' };
  if (site.kind === 'online') return { text: 'Online purchases', tone: 'status-approved' };
  return siteTakesCash(site, demo) ? { text: 'Selling', tone: 'status-approved' } : { text: 'Not open for cash yet', tone: 'status-pending' };
}

const longShift = 24 * 60 * 60 * 1000;
/** A shift is closed at the end of each day, so one that is open for longer was forgotten. */
export const forgottenShift = (shift: { openedAt: string; closedAt: string | null }) => !shift.closedAt && Date.now() - Date.parse(shift.openedAt) > longShift;
export const shortDay = (value: string) => new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: staffTimeZone });
