import type { Page, Route } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageCustomerId as customerId, usageEntitlementId as entitlementId, usageSnapshot } from './usage-fixture';

// Synthetic evidence only: one customer, two bundles, an agent's cash desk, a card form and two hotspots.
export const routerLogin = 'https://login.pasofi.mobile.onesa.eu/login';
export const shop = { nasId: '11111111-1111-4111-8111-111111111111', siteId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: routerLogin };
export const farm = { nasId: '22222222-2222-4222-8222-222222222222', siteId: 'eeeeeeee-dddd-4ddd-8ddd-dddddddddddd', siteName: 'Lawfield Farm', name: 'Farm hotspot', loginUrl: routerLogin };
export const flex = { id: 'flex', price_minor: 500, currency: 'USD', byte_limit: '5000000000', validity_seconds: 2592000 };
export const mini = { id: 'mini', price_minor: 50, currency: 'USD', byte_limit: '2000000000', validity_seconds: 259200 };
export const flexTerms = '5 GB · 30 days';
const orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff', attemptId = 'abababab-abab-4bab-8bab-abababababab', saleId = 'ffffffff-eeee-4eee-8eee-eeeeeeeeeeee';
const days = (count: number) => new Date(Date.now() + count * 86400_000).toISOString();

type Bundle = { terms: typeof flex; running: boolean; startBy: string; purchasedAt: string; returnCode?: string };
type CashCode = { key: string; id: string; code: string; bundleId: string; status: 'pending' | 'ready' | 'expired' | 'cancelled'; redeemed: boolean };
export type Phone = {
  guest: boolean; signedIn: boolean; bundle: Bundle | null; codes: CashCode[]; order: null | 'open' | 'paid';
  credentials: string[]; posts: string[]; router: string[]; asked: string[]; invoices: { paidAt: string }[];
  /** Answers a request in another way: return true once it is taken care of. */
  before: (path: string, route: Route, method: string) => boolean | Promise<boolean>;
};
export const waiting = (terms = flex): Bundle => ({ terms, running: false, startBy: days(30), purchasedAt: new Date().toISOString() });

export async function paidPhone(page: Page, start: Partial<Phone> = {}): Promise<Phone> {
  const phone: Phone = { guest: true, signedIn: true, bundle: null, codes: [], order: null, credentials: [], posts: [], router: [], asked: [], invoices: [], before: () => false, ...start };
  await page.addInitScript(() => {
    const runtime = window as unknown as Record<string, unknown>;
    runtime.Stripe = () => ({
      _registerWrapper() {}, registerAppInfo() {},
      elements: () => ({
        submit: async () => ({}),
        create: (kind: string) => {
          const callbacks: Record<string, (event?: unknown) => void> = {}, node = document.createElement('div');
          // About as tall as the real card form, so that the page below it is as far down as on a phone.
          if (kind === 'payment') { node.textContent = 'Synthetic secure card form'; node.style.height = '420px'; }
          return { on: (name: string, callback: (event?: unknown) => void) => { callbacks[name] = callback; }, destroy: () => node.remove(),
            mount: (target: HTMLElement) => { target.append(node); queueMicrotask(() => callbacks.ready?.(kind === 'payment' ? undefined : {})); } };
        },
      }),
      confirmPayment: async () => runtime.stripeLost ? { error: { type: 'api_connection_error', message: 'Synthetic lost reply' } } : { paymentIntent: { status: 'succeeded' } },
    });
  });
  await page.route('https://js.stripe.com/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
  await page.route(routerLogin, route => { phone.router.push(route.request().method()); return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Router</title><h1>You are online</h1>' }); });
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method();
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    phone.asked.push(path); if (method === 'POST') phone.posts.push(path);
    if (await phone.before(path, route, method)) return;
    const quote = (bundleId: string) => { const item = bundleId === mini.id ? mini : flex; return { bundleId, siteId: null, siteName: null, priceMinor: item.price_minor, currency: 'USD', byteLimit: item.byte_limit, validitySeconds: item.validity_seconds, allowanceType: 'metered' }; };
    const order = { id: orderId, bundle_id: flex.id, price_minor: flex.price_minor, currency: 'USD', status: phone.order === 'paid' ? 'payment_confirmed' : 'awaiting_payment', quote_expires_at: days(1), purchase_mode: 'checkout' };
    const sites = [{ id: shop.siteId, name: shop.siteName }], paid = phone.codes.find(item => item.status === 'ready');
    if (path === '/api/capabilities') return json({ demo: false, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false, invoices: true });
    if (path === '/api/bundles') return json({ products: [flex, mini], candidate: false });
    if (path === '/api/help') return json({ articles: [] });
    if (path === '/api/recovery/status') return json({ configured: false });
    if (path === '/api/onesa/availability') return json({ origin: null });
    if (path === '/api/staff/onesa/availability') return json({ origin: null });
    if (path === '/api/sites') return json({ sites, purchaseContext: purchaseContext(sites) });
    if (!phone.signedIn) return json({ error: 'customer_session_required' }, 401);
    if (path === '/api/session') return json(phone.guest ? { customerId, guest: true } : { customerId, guest: false, email: 'customer@example.invalid' });
    if (path === '/api/network/session') return json({ customerId, session: null, purchaseContext: purchaseContext(sites) });
    if (path === '/api/usage') {
      const bundle = phone.bundle, usable = !!bundle && (bundle.running || Date.parse(bundle.startBy) > Date.now()), bytes = usable ? bundle.terms.byte_limit : '0';
      return json(usageSnapshot('0', { allowanceBytes: bytes, queuedBytes: bundle?.running ? '0' : bytes }));
    }
    if (path === '/api/ended-bundle') return json({ running: !!phone.bundle?.running, ended: null });
    if (path === '/api/access') return json({ customerId, hasMore: false, nextOffset: null, entitlements: phone.bundle ? [{ id: entitlementId, bundle_id: phone.bundle.terms.id, byte_limit: phone.bundle.terms.byte_limit, consumed_bytes: '0',
      validity_seconds: phone.bundle.terms.validity_seconds, purchased_at: phone.bundle.purchasedAt, activated_at: phone.bundle.running ? phone.bundle.purchasedAt : null, revoked_at: null, start_by: phone.bundle.startBy, ...phone.bundle.returnCode && { returnCode: phone.bundle.returnCode } }] : [] });
    if (path === '/api/customer/invoices') return json({ hasMore: false, nextOffset: null, invoices: [...phone.invoices, ...(paid ? [{ id: saleId, number: 'PF-SYNTHETIC', sourceType: 'cash', saleId, pairingId: paid.id, issuedAt: new Date().toISOString(), paidAt: new Date().toISOString(), currency: 'USD', totalMinor: 500, simulation: false }] : [])] });
    if (path === '/api/receipt-pairings' && method === 'POST') {
      const { bundleId } = request.postDataJSON() as { bundleId: string }, key = request.headers()['idempotency-key'];
      let row = phone.codes.find(item => item.key === key);
      if (!row) phone.codes.push(row = { key, id: `cccccccc-cccc-4ccc-8ccc-${String(phone.codes.length + 1).padStart(12, '0')}`, code: `CODE${'ABCDEFGH'[phone.codes.length].repeat(6)}`, bundleId, status: 'pending', redeemed: false });
      return json({ pairing: { id: row.id, code: row.code, expiresAt: new Date(Date.now() + 300_000).toISOString(), status: row.status, quote: quote(row.bundleId) } }, 201);
    }
    const code = phone.codes.find(item => path === `/api/receipt-pairings/${item.id}`);
    if (code) return json(code.status === 'ready' ? { status: 'ready', receipt: { sale: { id: saleId, ...quote(code.bundleId), siteName: 'Kuwadzana', soldAt: new Date().toISOString(), startBy: days(30), delivery: 'receipt', simulation: false,
      payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 500, currency: 'USD', confirmedAt: new Date().toISOString() } }, voucher: { id: saleId, code: 'ABCDEFGHJKLMNPQR', state: code.redeemed ? 'redeemed' : 'valid' } } } : { status: code.status, quote: quote(code.bundleId) });
    if (path === '/api/vouchers/redeem') { for (const item of phone.codes) if (item.status === 'ready') item.redeemed = true; phone.bundle ??= waiting(); return json({ entitlementId, replayed: false }); }
    if (path === '/api/payments/methods') return json({ enabled: true, mode: 'sandbox', simulation: false, methods: [{ code: 'STRIPE_CARD', name: 'Card or mobile wallet', currency: 'USD', minMinor: 50, maxMinor: 99999999 }] });
    if (path === '/api/orders' && method === 'POST') { phone.order ??= 'open'; return json({ order }); }
    if (path === '/api/orders') return json({ customerId, lookupKey: url.searchParams.get('requestKey'), orders: phone.order ? [order] : [] });
    if (path === `/api/orders/${orderId}/checkout`) return json({ attemptId, state: 'pending', redirectUrl: null, simulation: false, stripe: { provider: 'stripe', clientSecret: 'pi_SyntheticPayment123_secret_SYNTHETIC', publishableKey: ['pk', 'test', 'SYNTHETIC'].join('_'),
      testMode: true, merchantCountryCode: 'GB', merchantDisplayName: 'PasoFi', applePayMerchantId: null, googlePay: false } });
    if (path === `/api/orders/${orderId}/status`) {
      if (phone.order === 'paid') phone.bundle ??= waiting();
      return json({ order, attempts: [{ id: attemptId, state: phone.order === 'paid' ? 'succeeded' : 'pending' }], entitlementId: phone.order === 'paid' ? entitlementId : null, entitlementRevokedAt: null, fulfillmentState: phone.order === 'paid' ? 'fulfilled' : 'unconfirmed', simulation: false });
    }
    if (path === '/api/network/sites') return json({ accessPoints: [shop, farm] });
    if (path === '/api/network/credentials') {
      const body = request.postDataJSON() as { nasId: string; siteId: string }; phone.credentials.push(body.nasId);
      return json({ siteId: body.siteId, nasId: body.nasId, username: 'private-user', password: 'private-password', expiresAt: days(1), loginUrl: routerLogin, accessContractVersion: 1 });
    }
    return json({ error: 'not_found' }, 404);
  });
  return phone;
}
