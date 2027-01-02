import { readdirSync, readFileSync } from 'node:fs';
import { expect, test, type Page, type Route } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot, usageCustomerId, usageEntitlementId } from './usage-fixture';
import type { Capabilities, Staff } from '../src/business';

// Every reply below is synthetic. Stripe's host is answered by a route in each
// test, so no test reaches js.stripe.com or any payment provider.
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff', attemptId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const stripeHost = 'https://js.stripe.com/**';
// A stand-in for Stripe.js: it defines window.Stripe exactly as the real script would.
const syntheticStripe = `window.Stripe = function () { return {
  _registerWrapper: function () {}, registerAppInfo: function () {},
  elements: function () { return { submit: async function () { return {}; }, create: function (kind) {
    var callbacks = {}, node;
    return { on: function (name, callback) { callbacks[name] = callback; },
      mount: function (target) { node = document.createElement('div'); node.textContent = kind === 'payment' ? 'Synthetic secure card form' : ''; target.append(node);
        queueMicrotask(function () { if (callbacks.ready) callbacks.ready(kind === 'payment' ? undefined : { availablePaymentMethods: {} }); }); },
      destroy: function () { if (node) node.remove(); } };
  } }; },
  confirmPayment: async function () { return { paymentIntent: { id: 'pi_Synthetic', status: 'succeeded' } }; },
}; };`;

async function cardCheckout(page: Page, checkoutRefusal?: string, cardWallets?: object) {
  const calls = { orders: 0, checkouts: 0, sessions: 0 };
  const order = { id: orderId, bundle_id: 'flex', price_minor: 500, currency: 'USD', status: 'awaiting_payment', quote_expires_at: new Date(Date.now() + 900_000).toISOString(), purchase_mode: 'checkout' };
  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false });
    if (path === '/api/session') { if (request.method() === 'POST') calls.sessions++; return json(route, { customerId }); }
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 500, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
    if (path === '/api/sites') return json(route, { sites: [{ id: siteId, name: 'Synthetic payment site' }], purchaseContext: purchaseContext([{ id: siteId, name: 'Synthetic payment site' }]) });
    if (path === '/api/network/session') return json(route, { customerId, session: null, purchaseContext: purchaseContext([{ id: siteId, name: 'Synthetic payment site' }]) });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/recovery/status') return json(route, { configured: false });
    if (path === '/api/usage') return json(route, usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/payments/methods') return json(route, { enabled: true, mode: 'sandbox', simulation: true, methods: [{ code: 'STRIPE_CARD', name: 'Card or mobile wallet', currency: 'USD', minMinor: 50, maxMinor: 99999999 }], ...(cardWallets ? { cardWallets } : {}) });
    if (path === '/api/orders' && request.method() === 'POST') { calls.orders++; return json(route, { order }); }
    if (path === `/api/orders/${orderId}/checkout`) {
      calls.checkouts++;
      if (checkoutRefusal) return json(route, { error: checkoutRefusal }, 409);
      return json(route, { attemptId, state: 'pending', redirectUrl: null, simulation: true, stripe: { provider: 'stripe', clientSecret: 'pi_SyntheticLaunch_secret_SYNTHETIC', publishableKey: ['pk', 'test', 'SYNTHETIC'].join('_'), testMode: true, merchantCountryCode: 'GB', merchantDisplayName: 'PasoFi', applePayMerchantId: null, googlePay: false } });
    }
    return json(route, { error: 'unexpected_request' }, 500);
  });
  return calls;
}
async function prepareCardCheckout(page: Page) {
  await page.goto('/#checkout?bundle=flex');

  await page.getByRole('button', { name: /^Continue to pay/ }).click();
}
const savedPurchase = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('pamofi.operation:')));
const notCreated = 'The card form could not load. Check your connection, or pay cash with an agent. Nothing was charged.';

test('the Stripe check loads the same script as @stripe/stripe-js', () => {
  const library = readFileSync(new URL('../node_modules/@stripe/stripe-js/dist/pure.mjs', import.meta.url), 'utf8');
  const train = /var RELEASE_TRAIN = '([a-z0-9]+)';/.exec(library)?.[1];
  expect(train).toBeTruthy();
  expect(readFileSync(new URL('../src/stripe-reachability.ts', import.meta.url), 'utf8')).toContain(`'https://js.stripe.com/${train}/stripe.js'`);
});

test('card checkout creates no order when Stripe cannot load', async ({ page }) => {
  const calls = await cardCheckout(page);
  const requested: string[] = [];
  await page.route(stripeHost, route => { requested.push(route.request().url()); return route.abort('failed'); });
  await prepareCardCheckout(page);
  await expect(page.getByText(notCreated, { exact: true })).toBeVisible();
  expect(requested[0]).toMatch(/^https:\/\/js\.stripe\.com\/[a-z]+\/stripe\.js$/);
  expect(calls).toEqual({ orders: 0, checkouts: 0, sessions: 0 });
  expect(await savedPurchase(page)).toEqual([]);
  await expect(page.getByRole('form', { name: 'Secure payment' })).toHaveCount(0);
  // The next tap asks again, so a connection that has come back is used at once.
  await page.route(stripeHost, route => route.fulfill({ contentType: 'application/javascript', body: syntheticStripe }));
  await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await expect(page.getByRole('form', { name: 'Secure payment' })).toBeVisible();
  await expect(page.getByText(notCreated, { exact: true })).toHaveCount(0);
  expect(calls.orders).toBe(1);
});

test('card checkout gives up on a Stripe host that never answers', async ({ page }) => {
  const calls = await cardCheckout(page);
  await page.route(stripeHost, () => { /* A walled garden can drop the connection silently. */ });
  const started = Date.now();
  await prepareCardCheckout(page);
  await expect(page.getByText('Opening the secure card form…', { exact: true })).toBeVisible();
  await expect(page.getByText(notCreated, { exact: true })).toBeVisible({ timeout: 12_000 });
  expect(Date.now() - started).toBeLessThan(13_000);
  expect(calls.orders).toBe(0);
  await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeEnabled();
});

test('card checkout continues normally once Stripe loads', async ({ page }) => {
  const calls = await cardCheckout(page);
  let scripts = 0;
  await page.route(stripeHost, route => { scripts++; return route.fulfill({ contentType: 'application/javascript', body: syntheticStripe }); });
  await prepareCardCheckout(page);
  await expect(page.getByRole('form', { name: 'Secure payment' })).toBeVisible();
  await expect(page.getByText('Synthetic secure card form', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pay $5.00', exact: true })).toBeEnabled();
  expect(calls.orders).toBe(1); expect(calls.checkouts).toBe(1);
  // The payment form reuses the script the check loaded.
  expect(scripts).toBe(1);
  expect(await page.locator('script[src^="https://js.stripe.com/"]').count()).toBe(1);
});

test.describe('on a phone whose wallet is asked first', () => {
  test.use({ userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36' });
  test('a tap on a slow line gets the full time, however long the wallet has been asked', async ({ page }) => {
    await page.clock.install();
    const calls = await cardCheckout(page, undefined, { web: true, appleApp: false, googleApp: false, setup: { publishableKey: ['pk', 'test', 'SYNTHETIC'].join('_'), testMode: true, merchantCountryCode: 'DE', applePayMerchantId: null, googlePay: false } });
    let arrive = () => {}; const arrived = new Promise<void>(resolve => { arrive = resolve; });
    await page.route(stripeHost, async route => { await arrived; await route.fulfill({ contentType: 'application/javascript', body: syntheticStripe }); });
    await page.goto('/#checkout?bundle=flex');
    await expect(page.locator('script[data-pasofi-stripe-check]')).toHaveCount(1);
    await page.clock.fastForward(7_000);
    await page.getByRole('button', { name: /^Continue to pay/ }).click();
    await page.clock.fastForward(3_000);
    await expect(page.getByText('Opening the secure card form…', { exact: true })).toBeVisible();
    await expect(page.getByText(notCreated, { exact: true })).toHaveCount(0);
    arrive();
    await expect(page.getByRole('form', { name: 'Secure payment' })).toBeVisible();
    expect(calls.orders).toBe(1);
  });
});

test('a saved card checkout stays saved when Stripe cannot load', async ({ page }) => {
  const calls = await cardCheckout(page);
  let reachable = true;
  await page.route(stripeHost, route => reachable ? route.fulfill({ contentType: 'application/javascript', body: 'window.Stripe = function () { throw Error("synthetic"); };' }) : route.abort('failed'));
  await prepareCardCheckout(page);
  await expect(page.getByText('The payment form is not available. Try again.', { exact: true })).toBeVisible();
  expect(calls.orders).toBe(1);
  reachable = false;
  await page.reload();

  await page.getByRole('button', { name: 'Continue saved checkout' }).click();
  await expect(page.getByText('The card form could not load. Check your connection, or pay cash with an agent. Your saved checkout is unchanged.', { exact: true })).toBeVisible();
  expect(calls.orders).toBe(1);
  expect((await savedPurchase(page)).some(key => key.endsWith(':purchase-details'))).toBe(true);
});

for (const [code, text] of [
  ['checkout_expired', 'This card payment has expired. Nothing was charged. Start a new order to buy this bundle.'],
  ['checkout_paused', 'Card payments are paused at the moment. Nothing was charged. Start a new order later or buy from a PasoFi agent.'],
] as const) test(`a cancelled card payment (${code}) tells the customer to start a new order`, async ({ page }) => {
  const calls = await cardCheckout(page, code);
  await page.route(stripeHost, route => route.fulfill({ contentType: 'application/javascript', body: syntheticStripe }));
  await prepareCardCheckout(page);
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  expect(calls.checkouts).toBe(1);
  await expect(page.getByRole('form', { name: 'Secure payment' })).toHaveCount(0);
});

test('the mobile app shows the same customer messages for the new codes', () => {
  const copy = (file: string, code: string) => new RegExp(`\\n\\s+${code}: '([^']+)',`).exec(readFileSync(new URL(file, import.meta.url), 'utf8'))?.[1];
  for (const code of ['time_only_unavailable', 'time_only_site_unavailable', 'time_only_ecocash_unsupported', 'nas_selection_required', 'network_disabled',
    'voucher_redemption_disabled', 'agent_checkout_closed', 'method_not_qualified', 'payment_pending', 'order_not_expirable', 'checkout_expired', 'checkout_paused']) {
    const web = copy('../src/business.ts', code);
    expect(web, code).toBeTruthy();
    expect(copy('../../mobile/src/business.ts', code), code).toBe(web);
  }
});

const accessPoint = (nasId: string, name: string) => ({ nasId, siteId, siteName: 'Synthetic site', name, loginUrl: 'https://hotspot.example.test/login' });
for (const [code, text] of [
  ['time_only_unavailable', 'Unlimited bundles don’t work at this hotspot yet. Use yours at a hotspot that offers Unlimited.'],
  ['nas_selection_required', 'Choose the PasoFi hotspot you’re at, then connect.'],
] as const) test(`connecting explains ${code}`, async ({ page }) => {
  let attempts = 0;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/capabilities') return json(route, { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/network/sites') return json(route, { accessPoints: [accessPoint('11111111-1111-4111-8111-111111111111', 'Synthetic hotspot')] });
    if (path === '/api/usage') return json(route, usageSnapshot('0'));
    if (path === '/api/network/credentials') { attempts++; return json(route, { error: code }, 409); }
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }], candidate: true });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/session') return json(route, { customerId: usageCustomerId });
    if (path === '/api/access') return json(route, { customerId: usageCustomerId, entitlements: [{ id: usageEntitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: new Date().toISOString(), revoked_at: null, start_by: new Date(Date.now() + 86_400_000).toISOString() }], hasMore: false, nextOffset: null });
    return json(route, { error: 'unexpected_request' }, 500);
  });
  await page.goto('/'); await page.goto('/#wifi');
  await expect(page.getByRole('heading', { name: 'Connection', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  await expect(page.getByText('We could not connect you yet.', { exact: false })).toHaveCount(0);
  expect(attempts).toBe(1);
});

test('a paused voucher service says so instead of a generic failure', async ({ page }) => {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false });
    if (path === '/api/session') return json(route, { customerId, guest: true });
    if (path === '/api/vouchers/redeem') return json(route, { error: 'voucher_redemption_disabled' }, 404);
    if (path === '/api/bundles') return json(route, { products: [] });
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto('/connect#voucher?code=ABCDEFGHJKLMNPQR');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('Voucher redemption is paused. Keep your code and redeem it when service resumes.', { exact: true })).toBeVisible();
});

const site = { id: siteId, name: 'Kuwadzana', cashSalesApproved: true };
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [site.id], version: 1, mfaVerified: true, mfaEnrolled: true };
const agentCapabilities: Capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true,
  paperCashReceipts: true, deliverySms: true, networkAccess: false, mobileCookies: false };
async function agentSale(page: Page, refusal: () => { status: number; error: string }) {
  const keys: string[] = [];
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (path === '/api/capabilities') return json(route, agentCapabilities);
    if (path === '/api/staff/session') return json(route, agent);
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [site] });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: 'flex', quantity: 3 }] });
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: [], currencies: ['USD'] });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [] });
    if (path === '/api/staff/sales' && method === 'POST') { keys.push(request.headers()['idempotency-key']); const { status, error } = refusal(); return json(route, { error }, status); }
    if (path === '/api/staff/sales') return json(route, { sales: [], hasMore: false, nextOffset: null });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto('/admin');
  return keys;
}
const savedSale = (page: Page) => page.evaluate(id => sessionStorage.getItem(`pamofi.operation:staff:${id}:sale`), agent.staffId);
const notRecorded = 'No sale was recorded.';

test('a site that is not accepted for cash releases the refused sale', async ({ page }) => {
  const keys = await agentSale(page, () => ({ status: 409, error: 'cash_site_not_accepted' }));
  await page.getByLabel('Customer delivery').selectOption('paper');
  await page.getByRole('checkbox', { name: /received .*1\.00 in cash/i }).check();
  await page.getByRole('button', { name: 'Confirm cash and issue voucher' }).click();
  await expect(page.getByText(`Cash sales are not open at this site yet. Do not take cash. ${notRecorded}`, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check this sale' })).toHaveCount(0);
  expect(await savedSale(page)).toBeNull();
  expect(keys).toHaveLength(1);
});

for (const refusal of [{ status: 409, error: 'sms_delivery_disabled', text: 'SMS vouchers are switched off. Sell a new voucher or use the customer’s code instead.' },
  { status: 503, error: 'sms_delivery_unavailable', text: 'SMS delivery isn’t working right now. Sell a new voucher or use the customer’s code instead.' }])
  test(`a first SMS sale refused with ${refusal.error} is released and moves off SMS`, async ({ page }) => {
    await agentSale(page, () => refusal);
    await page.getByLabel('Customer delivery').selectOption('sms');
    await page.getByLabel('Customer mobile number').fill('+263771234567');
    await page.getByRole('checkbox', { name: /received .*1\.00 in cash/i }).check();
    await page.getByRole('button', { name: 'Confirm cash and issue voucher' }).click();
    await expect(page.getByText(`${refusal.text} ${notRecorded}`, { exact: true })).toBeVisible();
    // The voucher shown on this phone is the choice that still works.
    await expect(page.getByLabel('Customer delivery')).toHaveValue('paper');
    await expect(page.getByRole('checkbox', { name: /received .*1\.00 in cash/i })).not.toBeChecked();
    await expect(page.getByLabel('Customer mobile number')).toHaveCount(0);
    expect(await savedSale(page)).toBeNull();
  });

test('a sale without an answer survives a sign-out in another tab, and only for the same agent', async ({ page }) => {
  await agentSale(page, () => ({ status: 504, error: 'request_failed' }));
  await page.getByLabel('Customer delivery').selectOption('paper');
  await page.getByRole('checkbox', { name: /received .*1\.00 in cash/i }).check();
  await page.getByRole('button', { name: 'Confirm cash and issue voucher' }).click();
  await expect(page.getByRole('button', { name: 'Check this sale' })).toBeVisible();
  const before = await savedSale(page), draft = `pamofi.operation:staff:${agent.staffId}:note`; expect(before).not.toBeNull();
  await page.evaluate(key => sessionStorage.setItem(key, '{}'), draft);
  const announce = (message: unknown) => page.evaluate(value => { const channel = new BroadcastChannel('pamofi.staff-session'); channel.postMessage(value); channel.close(); }, message);
  await announce({ kind: 'signed_out' });
  await expect(page.getByText('The staff account changed in another tab.', { exact: false })).toBeVisible();
  expect(await savedSale(page)).toBe(before); expect(await page.evaluate(key => sessionStorage.getItem(key), draft)).toBeNull();
  // Signed in again, the same agent is reminded of it.
  await page.reload(); await expect(page.getByRole('button', { name: 'Check this sale' })).toBeVisible();
  await announce({ kind: 'signed_in', staffId: customerId });
  await expect.poll(() => savedSale(page)).toBeNull();
});

test('browsers can read the rule of every field that has one', () => {
  const files = readdirSync(new URL('../src/', import.meta.url), { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.tsx'));
  const rules = files.flatMap(name => [...readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8').matchAll(/ pattern="([^"]+)"/g)].map(match => match[1]));
  expect(rules.length).toBeGreaterThan(4);
  // Browsers read them this way; a rule they cannot read is ignored without a word.
  for (const rule of rules) expect(() => new RegExp(rule, 'v'), rule).not.toThrow();
  expect(rules.find(rule => rule.startsWith('[a-z][a-z0-9'))).toBe('[a-z][a-z0-9\\-]{0,39}');
});

test('an SMS outage on a retried sale keeps it saved, since the first try may still finish', async ({ page }) => {
  let reply = { status: 504, error: 'request_failed' };
  const keys = await agentSale(page, () => reply);
  await page.getByLabel('Customer delivery').selectOption('sms');
  await page.getByLabel('Customer mobile number').fill('+263771234567');
  await page.getByRole('checkbox', { name: /received .*1\.00 in cash/i }).check();
  await page.getByRole('button', { name: 'Confirm cash and issue voucher' }).click();
  await expect(page.getByRole('button', { name: 'Check this sale' })).toBeVisible();
  reply = { status: 503, error: 'sms_delivery_unavailable' };
  await page.getByRole('checkbox', { name: 'I will not take cash again for this sale.' }).check();
  await page.getByRole('button', { name: 'Check this sale' }).click();
  await expect(page.getByText('SMS isn’t working right now. Check this sale again in a minute; don’t take cash again.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check this sale' })).toBeVisible();
  expect(await savedSale(page)).not.toBeNull();
  expect(keys).toHaveLength(2); expect(new Set(keys).size).toBe(1);
});
