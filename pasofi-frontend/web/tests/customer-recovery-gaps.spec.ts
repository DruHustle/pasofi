import { test, expect, type Page, type Route } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as entitlementId } from './usage-fixture';
import { voucherField } from './voucher-field';

const routerLogin = 'https://login.pasofi.mobile.onesa.eu/login';
const kuwadzana = { nasId: '11111111-1111-4111-8111-111111111111', siteId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', siteName: 'Kuwadzana', name: 'Shop', loginUrl: routerLogin };
const goromonzi = { nasId: '22222222-2222-4222-8222-222222222222', siteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', siteName: 'Goromonzi', name: 'Farm', loginUrl: routerLogin };
const grantId = '33333333-3333-4333-8333-333333333333', orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff', pairingId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const notStarted = 'The payment did not go through. Nothing was charged. Try again, or cancel this checkout.';
const future = () => new Date(Date.now() + 86_400_000).toISOString();
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const reconnectTo = (nasId: string) => `/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=${nasId}`;

// Connect to Wi-Fi for a customer whose Wi-Fi is still signed in at Kuwadzana.
async function wifi(page: Page) {
  const state = { connected: true, requested: [] as string[] };
  await page.route(routerLogin, route => route.fulfill({ contentType: 'text/html', body: '<h1>Router sign-in</h1>' }));
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === '/api/capabilities') return json(route, { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/session') return json(route, { customerId, guest: true });
    if (path === '/api/bundles') return json(route, { products: [] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/network/sites') return json(route, { accessPoints: [kuwadzana, goromonzi] });
    if (path === '/api/network/disconnect') { state.connected = false; return json(route, { state: 'requested' }); }
    if (path === '/api/usage') {
      const at = new Date().toISOString(), snapshot = usageSnapshot('0', { queuedBytes: '5000000000' });
      return json(route, state.connected ? { ...snapshot, connectivity: 'recent_accounting', session: { grantId, entitlementId, siteId: kuwadzana.siteId, nasId: kuwadzana.nasId, state: 'active', connected: true, issuedAt: at, deadline: future(), lastAccountingAt: at, reservedBytes: '0', chargedBytes: '0', reservationOutstandingBytes: '0', disconnectRequested: false, accountingAnomaly: false, accountingStale: false } } : snapshot);
    }
    if (path === '/api/network/credentials') {
      const body = request.postDataJSON(); state.requested.push(body.nasId);
      return json(route, { siteId: body.siteId, nasId: body.nasId, username: 'pf-user', password: 'private', expiresAt: future(), loginUrl: routerLogin, accessContractVersion: 1 });
    }
    return json(route, { error: 'unexpected_request' }, 500);
  });
  return state;
}

// Online and cash checkout for one customer. `answer` replaces single replies.
async function shop(page: Page, answer: (path: string, method: string, route: Route) => Promise<void> | null, cash = false) {
  const site = { id: kuwadzana.siteId, name: 'Example site' };
  await page.route('https://js.stripe.com/**', route => route.fulfill({ contentType: 'application/javascript', body: 'window.Stripe=function(){return {_registerWrapper(){},registerAppInfo(){},elements(){return {submit:async()=>({}),create(){return {on(){},mount(){},destroy(){}}}}}}}' }));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname, own = answer(path, route.request().method(), route);
    if (own) return own;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: cash, agentCashPairing: cash, staffSales: cash, deliverySms: false, networkAccess: false, mobileCookies: false });
    if (path === '/api/session') return json(route, { customerId, guest: true });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 500, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }, { id: 'mini', price_minor: 100, currency: 'USD', byte_limit: '1000000000', validity_seconds: 86400 }] });
    if (path === '/api/sites') return json(route, { sites: [site], purchaseContext: purchaseContext([site]) });
    if (path === '/api/network/session') return json(route, { customerId, session: null, purchaseContext: purchaseContext([site]) });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/recovery/status') return json(route, { configured: false });
    if (path === '/api/usage') return json(route, usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/payments/methods') return json(route, { enabled: true, mode: 'sandbox', simulation: true, methods: [{ code: 'STRIPE_CARD', name: 'Card', currency: 'USD', minMinor: 50, maxMinor: 99999999 }] });
    return json(route, { error: 'unexpected_request' }, 500);
  });
}
const order = () => ({ id: orderId, bundle_id: 'flex', price_minor: 500, currency: 'USD', status: 'awaiting_payment', created_at: new Date().toISOString(), quote_expires_at: future(), purchase_mode: 'checkout' });
const status = (attempts: unknown[]) => ({ order: order(), attempts, entitlementId: null, entitlementRevokedAt: null, fulfillmentState: 'unconfirmed', safeToRequote: false, simulation: false });
const savedOperations = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter(key => /:(purchase-details|order:[^:]+|checkout:[^:]+)$/.test(key)).length);
const requestKey = (route: Route) => new URL(route.request().url()).searchParams.get('requestKey');

test('moving Wi-Fi signs in at the hotspot the router link named, not the earlier one', async ({ page }) => {
  const state = await wifi(page);
  await page.goto(reconnectTo(goromonzi.nasId));
  await page.getByRole('button', { name: 'Move my Wi-Fi to this phone' }).click();
  await expect.poll(() => state.requested, { timeout: 20_000 }).toEqual([goromonzi.nasId]);
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible();
});

test('an earlier connection elsewhere does not replace the hotspot this phone just opened', async ({ page }) => {
  await wifi(page);
  await page.goto(reconnectTo(goromonzi.nasId));
  await expect(page.getByRole('button', { name: 'Move my Wi-Fi to this phone' })).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('pasofi.hotspotHint.v1') ?? '{}').nas)).toBe(goromonzi.nasId);
});

test('a link from another hotspot replaces the one saved for an unfinished sign-in', async ({ page }) => {
  const state = await wifi(page); state.connected = false;
  await page.goto(reconnectTo(kuwadzana.nasId));
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible();
  expect(state.requested).toEqual([kuwadzana.nasId]);
  // A second link within two minutes does not sign in by itself, so what it
  // preselects is what the customer connects to.
  await page.goto(reconnectTo(goromonzi.nasId));
  await expect(page.getByText(`Hotspot: ${goromonzi.siteName}`, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Connect now', exact: true }).click();
  await expect.poll(() => state.requested).toEqual([kuwadzana.nasId, goromonzi.nasId]);
});

test('the hotspot that the router named is not asked for, and after a failed try it can still be changed', async ({ page }) => {
  const state = await wifi(page); state.connected = false;
  const choice = page.getByLabel('Where are you?'), change = page.getByRole('button', { name: 'Choose my hotspot instead', exact: true });
  await page.goto(reconnectTo(kuwadzana.nasId)); await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible();
  await page.goto(reconnectTo(kuwadzana.nasId));
  await expect(page.getByText(`Hotspot: ${kuwadzana.siteName}`, { exact: true })).toBeVisible(); await expect(choice).toHaveCount(0);
  await change.focus(); await page.keyboard.press('Enter');
  await expect(choice).toHaveValue(kuwadzana.nasId); await expect(change).toHaveCount(0);
  await choice.selectOption(goromonzi.nasId); await page.getByRole('button', { name: 'Connect now', exact: true }).click();
  await expect.poll(() => state.requested).toEqual([kuwadzana.nasId, goromonzi.nasId]);
});

test('the disconnecting message goes away once the connection has ended', async ({ page }) => {
  await wifi(page); await page.goto('/#wifi');
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.getByText('Not connected', { exact: true })).toBeVisible();
  await expect(page.getByText('Disconnecting.', { exact: false })).toHaveCount(0);
});

for (const refusal of [
  { code: 'bundle_unavailable', status: 404, text: 'This bundle is no longer on sale. Nothing was charged. Choose another bundle.' },
  { code: 'time_only_unavailable', status: 409, text: 'Unlimited bundles don’t work at this hotspot yet. Use yours at a hotspot that offers Unlimited. Nothing was charged.' },
]) test(`an order refused with ${refusal.code} leaves no unfinished checkout behind`, async ({ page }) => {
  const ordered: string[] = [], keys: string[] = [];
  await shop(page, (path, method, route) => {
    if (path !== '/api/orders' || method !== 'POST') return null;
    ordered.push(route.request().postDataJSON().bundleId); keys.push(route.request().headers()['idempotency-key']);
    return json(route, { error: refusal.code }, refusal.status);
  });
  await page.goto('/#checkout?bundle=flex');
  await page.getByRole('button', { name: 'Continue to pay $5.00' }).click();
  await expect(page.getByText(refusal.text, { exact: true })).toBeVisible();
  await expect(page.getByText('You have an unfinished checkout')).toHaveCount(0);
  expect(await savedOperations(page)).toBe(0);
  await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption('mini');
  await page.getByRole('button', { name: 'Continue to pay $1.00' }).click();
  await expect.poll(() => ordered).toEqual(['flex', 'mini']);
  expect(new Set(keys).size).toBe(2);
});

test('an order request without a clear answer stays saved for the same retry', async ({ page }) => {
  const keys: string[] = [];
  await shop(page, (path, method, route) => {
    if (path !== '/api/orders') return null;
    if (method === 'GET') return json(route, { customerId, lookupKey: requestKey(route), orders: [] });
    keys.push(route.request().headers()['idempotency-key']);
    return json(route, { error: 'request_failed' }, 503);
  });
  await page.goto('/#checkout?bundle=flex');
  await page.getByRole('button', { name: 'Continue to pay $5.00' }).click();
  await expect(page.getByText('You have an unfinished checkout')).toBeVisible();
  await page.getByRole('button', { name: 'Continue saved checkout' }).click();
  await expect.poll(() => keys.length).toBe(2);
  expect(new Set(keys).size).toBe(1);
});

test('a status reply that arrives after cancelling does not replace the cancelled message', async ({ page }) => {
  let hold = false, held = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await shop(page, (path, method, route) => {
    if (path === '/api/orders') return json(route, method === 'POST' ? { order: order() } : { customerId, lookupKey: requestKey(route), orders: [order()] });
    if (path.endsWith('/checkout')) return json(route, { error: 'payment_unavailable' }, 503);
    if (path.endsWith('/status')) return (async () => { if (hold) { held++; await gate; } await json(route, status([])); })();
    if (path.endsWith('/expire-unused')) return json(route, { orderId, state: 'expired_unused', safeToRequote: true, replayed: false });
    return null;
  });
  await page.goto('/#checkout?bundle=flex');
  await page.getByRole('button', { name: 'Continue to pay $5.00' }).click();
  await expect(page.getByRole('button', { name: 'Continue saved checkout' })).toBeEnabled();
  hold = true; await page.reload();
  await expect.poll(() => held).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Cancel this unpaid checkout' }).click();
  const cancelled = page.getByText('Your unpaid checkout was cancelled. Nothing was charged.', { exact: false });
  await expect(cancelled).toBeVisible();
  const late = page.waitForResponse(response => response.url().endsWith('/status'));
  release(); await late; await page.waitForTimeout(500);
  await expect(cancelled).toBeVisible();
  await expect(page.getByText('does not match your agent’s offer', { exact: false })).toHaveCount(0);
});

// The first card attempt fails before Stripe has a payment; the next one opens.
async function failedCard(page: Page) {
  const keys: string[] = []; let cancelled = 0;
  await shop(page, (path, method, route) => {
    if (path === '/api/orders') return json(route, method === 'POST' ? { order: order() } : { customerId, lookupKey: requestKey(route), orders: [order()] });
    if (path.endsWith('/checkout')) {
      keys.push(route.request().headers()['idempotency-key']);
      return json(route, new Set(keys).size === 1 ? { attemptId: pairingId, state: 'failed', redirectUrl: null, simulation: false, stripe: null }
        : { attemptId: grantId, state: 'pending', redirectUrl: null, simulation: false, stripe: { provider: 'stripe', clientSecret: 'pi_SyntheticPayment123_secret_SYNTHETIC', publishableKey: ['pk', 'test', 'SYNTHETIC'].join('_'), testMode: true, merchantCountryCode: 'GB', merchantDisplayName: 'PasoFi', applePayMerchantId: null, googlePay: false } });
    }
    if (path.endsWith('/status')) return json(route, status([{ id: pairingId, state: 'failed' }, ...(new Set(keys).size > 1 ? [{ id: grantId, state: 'pending' }] : [])]));
    if (path.endsWith('/expire-unused')) { cancelled++; return json(route, { orderId, state: 'expired_unused', safeToRequote: true, replayed: false }); }
    return null;
  });
  await page.goto('/#checkout?bundle=flex');
  await page.getByRole('button', { name: 'Continue to pay $5.00' }).click();
  await expect(page.getByText(notStarted, { exact: true })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: /do not pay again/i })).toHaveCount(0);
  return { keys, cancelled: () => cancelled };
}

test('a card payment that never started says so and retries the same order with a new request', async ({ page }) => {
  const card = await failedCard(page);
  await page.getByRole('button', { name: 'Continue saved checkout' }).click();
  await expect(page.getByRole('form', { name: 'Secure payment' })).toBeVisible();
  expect(card.keys).toHaveLength(2); expect(new Set(card.keys).size).toBe(2);
});

test('checking or reopening a card payment that never started keeps the order payable', async ({ page }) => {
  const card = await failedCard(page);
  await page.getByRole('button', { name: 'Check payment now' }).click();
  await expect(page.getByText(notStarted, { exact: true })).toBeVisible();
  await expect(page.getByText('Payment failed', { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(notStarted, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Continue saved checkout' }).click();
  await expect(page.getByRole('form', { name: 'Secure payment' })).toBeVisible();
  expect(new Set(card.keys).size).toBe(2);
});

test('a card payment that never started can be cancelled', async ({ page }) => {
  const card = await failedCard(page);
  await page.getByRole('button', { name: 'Cancel this unpaid checkout' }).click();
  await expect(page.getByText('Your unpaid checkout was cancelled. Nothing was charged.', { exact: false })).toBeVisible();
  expect(card.cancelled()).toBe(1); expect(await savedOperations(page)).toBe(0);
  await expect(page.getByRole('button', { name: 'Continue to pay $5.00' })).toBeEnabled();
});

for (const [code, status] of [['time_only_unavailable', 409], ['time_only_site_unavailable', 409], ['site_or_bundle_unavailable', 409], ['cash_site_not_accepted', 409], ['cash_sales_not_ready', 404]] as const) test(`a cash code refused with ${code} lets the customer choose again`, async ({ page }) => {
  const asked: string[] = [];
  await shop(page, (path, _method, route) => path === '/api/receipt-pairings' ? (asked.push(route.request().postDataJSON().bundleId), json(route, { error: code }, status)) : null, true);
  await page.goto('/#receipt');
  await page.getByLabel('Cash bundle').selectOption('flex');
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect.poll(() => asked).toEqual(['flex']);
  await expect(page.getByText('Agents cannot sell this bundle right now. Do not pay cash. Try another bundle, or pay online.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':receipt-pairing')))).toEqual([]);
  await expect(page.getByLabel('Cash bundle')).toBeEnabled();
  await page.getByLabel('Cash bundle').selectOption('mini');
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect.poll(() => asked).toEqual(['flex', 'mini']);
});

test('a refusal on a later try keeps the request, because an earlier one may still have made a code', async ({ page }) => {
  const keys: string[] = []; let answer: [unknown, number] = [{ error: 'service_unavailable' }, 503];
  await shop(page, (path, method, route) => path === '/api/receipt-pairings' && method === 'POST' ? (keys.push(route.request().headers()['idempotency-key']), json(route, ...answer))
    : path === `/api/receipt-pairings/${pairingId}` ? json(route, { status: 'pending' }) : null, true);
  await page.goto('/#receipt'); await page.getByLabel('Cash bundle').selectOption('flex');
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText('We could not get your code. Do not pay yet.', { exact: false })).toBeVisible();
  answer = [{ error: 'cash_sales_not_ready' }, 404];
  const again = page.getByRole('button', { name: 'Get my code again' }); await again.click();
  await expect(page.getByText('Agents cannot sell this bundle right now. Do not pay cash. Try again later.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Cash bundle')).toBeDisabled();
  answer = [{ pairing: { id: pairingId, code: 'ABCD234567', expiresAt: future(), status: 'pending' } }, 201]; await again.click();
  await expect(page.getByText('ABCD234567', { exact: true })).toBeVisible();
  expect(keys).toHaveLength(3); expect(new Set(keys).size).toBe(1);
});

for (const [name, change] of [['the bundle costs too little to pay online', { paymentMode: 'production' }], ['online payment is off', { paymentCheckout: false }]] as const) test(`a refused cash code never suggests paying online when ${name}`, async ({ page }) => {
  await shop(page, (path, _method, route) => path === '/api/receipt-pairings' ? json(route, { error: 'site_or_bundle_unavailable' }, 409)
    : path === '/api/bundles' ? json(route, { products: [{ id: 'mini', price_minor: 50, currency: 'USD', byte_limit: '1000000000', validity_seconds: 86400 }] })
    : path === '/api/capabilities' ? json(route, { demo: false, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: false, networkAccess: false, mobileCookies: false, ...change }) : null, true);
  await page.goto('/#receipt?bundle=mini');
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText('Agents cannot sell this bundle right now. Do not pay cash. Try another bundle.', { exact: true })).toBeVisible();
});

test('a voucher that is refused is explained without naming which case it is, and the field names the card', async ({ page }) => {
  await shop(page, (path, _method, route) => path === '/api/vouchers/redeem' ? json(route, { error: 'invalid_or_used' }, 409) : null, true);
  await page.goto('/#voucher');
  const field = await voucherField(page);
  await field.fill('ABCD-EFGH-JKLM-NPQR');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('This code did not work. Check every letter and number. It may be used already, or too old. Still stuck? Show the card or receipt to a PasoFi agent.', { exact: true })).toBeVisible();
  await expect(page.getByRole('main').locator('form').filter({ has: page.getByLabel('Voucher code', { exact: true }) })).not.toContainText('SMS');
});

test('a wrong sign-in code and a refused permission each say what to do', async ({ page }) => {
  await shop(page, (path, _method, route) => path === '/api/handoff/redeem' ? json(route, { error: 'invalid_handoff' }, 401) : path === '/api/vouchers/redeem' ? json(route, { error: 'forbidden' }, 403) : null, true);
  await page.goto('/handoff');
  await page.getByLabel('One-time sign-in code').fill('x'.repeat(43)); await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Confirm sign-in', exact: true }).click();
  await expect(page.getByText('This sign-in code did not work. Create a new one on your other device.', { exact: true })).toBeVisible();
  await page.goto('/#voucher'); await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('This account is not allowed to do this. Ask PasoFi.', { exact: true })).toBeVisible();
});

test('a cash code stays open on a phone whose clock is wrong, until its five minutes or the server end it', async ({ page }) => {
  let state = 'pending';
  await shop(page, (path, method, route) => {
    // This phone's clock runs ahead, so the server's deadline already looks past.
    if (path === '/api/receipt-pairings' && method === 'POST') return json(route, { pairing: { id: pairingId, code: 'ABCD234567', expiresAt: new Date(Date.now() - 120_000).toISOString(), status: 'pending' } });
    if (path === `/api/receipt-pairings/${pairingId}`) return json(route, { status: state });
    return null;
  }, true);
  await page.clock.install(); await page.goto('/#receipt');
  await page.getByLabel('Cash bundle').selectOption('flex');
  const ask = page.getByRole('button', { name: 'Get a code for the agent' });
  await ask.click();
  await expect(page.getByText('ABCD234567', { exact: true })).toBeVisible();
  await expect(page.getByText('Waiting for the agent', { exact: false })).toBeVisible();
  await expect(ask).toHaveCount(0);
  await page.clock.runFor(4 * 60_000);
  await expect(page.getByText('Waiting for the agent', { exact: false })).toBeVisible();
  await page.clock.runFor(65_000);
  await expect(page.getByText('Code expired · get a new code', { exact: true })).toBeVisible();
  await expect(page.getByText('ABCD234567', { exact: true })).toHaveCount(0);
  await ask.click();
  await expect(page.getByText('Waiting for the agent', { exact: false })).toBeVisible();
  state = 'expired'; await page.clock.runFor(10_000);
  await expect(page.getByText('Code expired · get a new code', { exact: true })).toBeVisible();
});
