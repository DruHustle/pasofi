import { test, expect, type Page, type Route } from '@playwright/test';
import { accountActivity, activitySession, fixtureCustomerId as customerId, purchaseContext } from './customer-contract-fixture';
import { usageEntitlementId, usageSnapshot } from './usage-fixture';

const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Synthetic purchase attribution' };
const secondSite = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Verified connected location' };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body });
async function fixture(page: Page, handle?: (route: Route, path: string) => Promise<boolean>) {
  const requests: { path: string; method: string }[] = [];
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), path = url.pathname;
    requests.push({ path: path + url.search, method: route.request().method() });
    if (await handle?.(route, path)) return;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'production', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, invoices: true, deliverySms: false, networkAccess: false, mobileCookies: false });
    if (path === '/api/session') return json(route, { customerId, guest: false });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'mini', price_minor: 50, currency: 'USD', byte_limit: '2000000000', validity_seconds: 259200 }, { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }], candidate: false });
    if (path === '/api/sites') return json(route, { sites: [site], purchaseContext: purchaseContext([site]) });
    if (path === '/api/network/session') return json(route, { customerId, session: null, purchaseContext: purchaseContext([site]) });
    if (path === '/api/usage') return json(route, url.searchParams.get('view') === 'activity' ? accountActivity(customerId) : usageSnapshot('1000000000'));
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/payments/methods') return json(route, { enabled: true, methods: [{ code: 'STRIPE_CARD', name: 'Card or mobile wallet', currency: 'USD', minMinor: 100, maxMinor: 99999999 }] });
    if (path === '/api/customer/invoices') return json(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === '/api/help') return json(route, { articles: [] });
    return json(route, { error: 'unexpected_request' }, 500);
  });
  return requests;
}

test('a member sees usage by date and place, and the page removes account data if scope becomes guest', async ({ page }) => {
  let guest = false;
  const requests = await fixture(page, async (route, path) => {
    if (path !== '/api/usage') return false;
    const url = new URL(route.request().url()); if (url.searchParams.get('view') !== 'activity') return false; expect(url.searchParams.has('entitlementIds')).toBe(false);
    if (guest) { await json(route, { customerId, asOf: new Date().toISOString(), scope: 'session', availability: 'none', session: null }); return true; }
    const older = url.searchParams.get('offset') === '1';
    await json(route, { ...accountActivity(customerId), lifetimeAccountedBytes: '3000000000', sessions: [{ ...activitySession(), grantId: older ? '22222222-2222-4222-8222-222222222222' : activitySession().grantId, siteName: older ? 'Earlier owned hotspot' : 'Recent owned hotspot', state: 'closed', closedAt: new Date().toISOString(), connected: false }], hasMore: !older, nextOffset: older ? null : 1 });
    return true;
  });
  await page.goto('/#history');
  await expect(page.getByRole('heading', { name: 'No bundle activity yet.', exact: true })).toBeVisible();
  // Purchases and Usage each hold their own part: past usage is read once, under Usage.
  await expect(page.getByText('Recent owned hotspot', { exact: true })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Usage', exact: true }).click();
  await expect(page.getByText('3.000 GB', { exact: true })).toBeVisible();
  await expect(page.getByText('Recent owned hotspot', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Receive an agent receipt', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show earlier usage', exact: true }).click();
  await expect(page.locator('.customer-activity-list > li')).toHaveCount(2);
  await expect(page.getByText('Earlier owned hotspot', { exact: true })).toBeVisible();
  guest = true; await page.getByRole('button', { name: 'Refresh history', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Usage history', exact: true })).toHaveCount(0);
  await expect(page.getByText('Used in total', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Bundle history', exact: true })).toHaveCount(0);
  await expect(page.getByText('Recent owned hotspot', { exact: true })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Purchases', exact: true }).click();
  await expect(page.getByText('No receipts yet.', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bundle history', exact: true })).toHaveCount(0);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

test('a late router report keeps the connection list, and a new session reads it again', async ({ page }) => {
  const grantId = activitySession().grantId, now = () => new Date().toISOString();
  let state: 'pending' | 'active' = 'active', connected = true, balances = 0, records = 0;
  await fixture(page, async (route, path) => {
    if (path !== '/api/usage') return false;
    const url = new URL(route.request().url());
    if (url.searchParams.get('view') !== 'activity') {
      balances++;
      await json(route, { ...usageSnapshot('1000000000'), connectivity: connected ? 'recent_accounting' : state === 'pending' ? 'none' : 'stale', session: { grantId: state === 'pending' ? '33333333-3333-4333-8333-333333333333' : grantId, entitlementId: usageEntitlementId, siteId: site.id, state, issuedAt: now(), deadline: new Date(Date.now() + 3600_000).toISOString(),
        lastAccountingAt: state === 'pending' ? null : now(), reservedBytes: '0', chargedBytes: '0', reservationOutstandingBytes: '0', disconnectRequested: false, accountingAnomaly: false, accountingStale: !connected, connected } });
      return true;
    }
    records++;
    const older = url.searchParams.get('offset') === '1';
    await json(route, { ...accountActivity(customerId), sessions: [{ ...activitySession(), grantId: older ? '22222222-2222-4222-8222-222222222222' : grantId, siteName: older ? 'Earlier owned hotspot' : 'Recent owned hotspot' }], hasMore: !older, nextOffset: older ? null : 1 });
    return true;
  });
  await page.goto('/#history');
  await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Usage', exact: true }).click();
  await page.getByRole('button', { name: 'Show earlier usage', exact: true }).click();
  await expect(page.locator('.customer-activity-list > li')).toHaveCount(2);
  const read = records, seen = balances; connected = false;
  await expect.poll(() => balances, { timeout: 20_000 }).toBeGreaterThan(seen + 1);
  await expect(page.locator('.customer-activity-list > li')).toHaveCount(2); expect(records).toBe(read);
  state = 'pending';
  await expect.poll(() => records, { timeout: 20_000 }).toBeGreaterThan(read);
});

test('Activity refuses a legacy allowance response and retries without exposing guest lifetime history', async ({ page }) => {
  let ready = false;
  const requests = await fixture(page, async (route, path) => {
    if (path !== '/api/usage') return false;
    await json(route, ready ? { customerId, asOf: new Date().toISOString(), scope: 'session', availability: 'current', session: activitySession() } : usageSnapshot('4000000000'));
    return true;
  });
  await page.goto('/#history');
  await expect(page.getByText('Your purchases could not be loaded.', { exact: true })).toBeVisible();
  await expect(page.getByText('4.000 GB', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Bundle history', exact: true })).toHaveCount(0);
  ready = true; await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByText('No receipts yet.', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Bundle history', exact: true })).toHaveCount(0);
  await expect(page.getByText('Used in total', { exact: true })).toHaveCount(0);
  expect(requests.filter(request => request.path.startsWith('/api/usage')).every(request => request.path === '/api/usage?view=activity')).toBe(true);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

test('Activity never renders another customer response or falls back to the old account', async ({ page }) => {
  await fixture(page, async (route, path) => {
    if (path !== '/api/usage') return false;
    await json(route, { ...accountActivity('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), lifetimeAccountedBytes: '9000000000', sessions: [{ ...activitySession(), siteName: 'Foreign private history' }] }); return true;
  });
  await page.goto('/#history');
  await expect(page.getByText('You are signed out. Sign in to see your bundles.', { exact: true })).toBeVisible();
  await expect(page.getByText('Foreign private history', { exact: true })).toHaveCount(0);
  await expect(page.getByText('9.000 GB', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Bundle history', exact: true })).toHaveCount(0);
});

test('web checkout routes payments through the fresh owned connection without displaying a purchase location', async ({ page }) => {
  const requests = await fixture(page, async (route, path) => {
    if (path !== '/api/network/session') return false;
    const selection = { status: 'ready', site: secondSite, source: 'network_session' };
    await json(route, { customerId, session: null, purchaseContext: { asOf: new Date().toISOString(), cash: selection, online: selection } }); return true;
  });
  await page.goto('/#checkout');
  await expect(page.locator('.purchase-location')).toHaveCount(0);
  await expect(page.getByText(secondSite.name, { exact: true })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Purchase site', exact: true })).toHaveCount(0);
  await expect(page.getByRole('radio', { name: 'Card', exact: true })).toBeEnabled();
  const methodRequests = requests.filter(request => request.path.startsWith('/api/payments/methods?'));
  expect(methodRequests.length).toBeGreaterThan(0);
  expect(methodRequests.every(request => new URL(request.path, 'https://fixture.invalid').searchParams.get('siteId') === secondSite.id)).toBe(true);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

test('web payment-method failure has a deliberate retry and the provider minimum explains an empty offer', async ({ page }) => {
  let ready = false;
  const requests = await fixture(page, async (route, path) => {
    if (path !== '/api/payments/methods') return false;
    await json(route, ready ? { enabled: true, methods: [], unavailableReason: 'amount_below_minimum', minimumMinor: 100, currency: 'USD' } : { error: 'unavailable' }, ready ? 200 : 503); return true;
  });
  await page.goto('/#checkout');
  const method = page.getByRole('radio', { name: 'Card', exact: true });
  await expect(page.getByRole('button', { name: 'Retry payment methods', exact: true })).toBeVisible();
  await expect(method).toHaveCount(0);
  ready = true; await page.getByRole('button', { name: 'Retry payment methods', exact: true }).click();
  await expect(page.getByText('Online payments start at $1.00.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry payment methods' })).toHaveCount(0);
  await expect(page.getByText(/Choose another bundle/)).toHaveCount(1);
  await expect(method).toHaveCount(0); await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeDisabled();
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

test('an older cash service preserves an existing reference and creates no default-site reference', async ({ page }) => {
  const key = 'f7be30da-a66f-4fa9-9bcb-151bec00ff47';
  const pairingId = 'c5774495-197f-4309-a0db-dcb15a538451';
  const legacy = { bundleId: 'flex', siteId: site.id };
  const requests = await fixture(page, async (route, path) => {
    if (path === '/api/capabilities') {
      await json(route, { demo: false, paymentMode: 'disabled', paymentCheckout: false,
        vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: false, mobileCookies: false });
      return true;
    }
    if (path === '/api/receipt-pairings' && route.request().method() === 'POST') {
      expect(route.request().headers()['idempotency-key']).toBe(key);
      expect(route.request().postDataJSON()).toEqual(legacy);
      await json(route, { pairing: { id: pairingId, code: 'ABCD234567', expiresAt: new Date(Date.now() + 300_000).toISOString(), status: 'pending' } });
      return true;
    }
    if (path === `/api/receipt-pairings/${pairingId}`) {
      await json(route, { status: 'pending' });
      return true;
    }
    return false;
  });
  await page.goto('/#receipt?bundle=flex');
  await expect(page.getByText('Codes for agents are temporarily unavailable.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Get a code for the agent' })).toHaveCount(0);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
  const storage = `pamofi.operation:customer:${customerId}:receipt-pairing`;
  await page.evaluate(({ storage, key, legacy }) => sessionStorage.setItem(storage, JSON.stringify({ key, payload: JSON.stringify(legacy) })), { storage, key, legacy });
  await page.reload();
  await expect(page.getByText('ABCD234567', { exact: true })).toBeVisible();
  await expect(page.locator('.purchase-location')).toHaveCount(0);
  expect(requests.filter(request => request.method === 'POST')).toEqual([{ method: 'POST', path: '/api/receipt-pairings' }]);
});

test('a pending cash code does not supply or block the route for direct checkout', async ({ page }) => {
  const pairingId = 'c5774495-197f-4309-a0db-dcb15a538451';
  const requests = await fixture(page, async (route, path) => {
    if (path === '/api/receipt-pairings' && route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual({ bundleId: 'flex' });
      await json(route, { pairing: { id: pairingId, code: 'ABCD234567', expiresAt: new Date(Date.now() + 300_000).toISOString(), status: 'pending' } });
      return true;
    }
    if (path === `/api/receipt-pairings/${pairingId}`) {
      await json(route, { status: 'pending' });
      return true;
    }
    return false;
  });
  await page.goto('/#receipt?bundle=flex');
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText('ABCD234567', { exact: true })).toBeVisible();
  expect(requests.some(request => request.path === '/api/sites')).toBe(false);
  await page.evaluate(() => { location.hash = 'checkout?bundle=flex'; });
  await expect(page.getByRole('radio', { name: 'Card', exact: true })).toBeEnabled();
  expect(requests.some(request => request.path === `/api/payments/methods?siteId=${site.id}&bundleId=flex`)).toBe(true);
});

test('the pay button always names the price of the bundle that is selected', async ({ page }) => {
  const requests = await fixture(page, async (route, path) => {
    if (path !== '/api/bundles') return false;
    await json(route, { products: [
      { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 },
      { id: 'week', price_minor: 300, currency: 'USD', byte_limit: '20000000000', validity_seconds: 604800 },
    ], candidate: false });
    return true;
  });
  await page.goto('/#checkout?bundle=flex');
  const submit = (price: string) => page.getByRole('button', { name: `Continue to pay ${price}`, exact: true });
  const bundle = page.getByRole('combobox', { name: 'Bundle', exact: true });
  const method = page.getByRole('radio', { name: 'Card', exact: true });
  await expect(bundle).toHaveValue('flex');
  await expect(method).toBeChecked();
  await expect(submit('$1.00')).toBeEnabled();
  for (const [id, price] of [['week', '$3.00'], ['flex', '$1.00']]) {
    await bundle.selectOption(id);
    await expect(bundle).toHaveValue(id);
    await expect(method).toBeChecked();
    await expect(submit(price)).toBeEnabled();
    await expect(page.getByRole('button', { name: /^Continue to pay/ })).toHaveCount(1);
  }
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

test('delayed public checkout shows a pending check until the site responds', async ({ page }) => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const requests = await fixture(page, async (route, path) => {
    if (path === '/api/session') { await json(route, { error: 'not_authenticated' }, 401); return true; }
    if (path === '/api/sites') await wait;
    return false;
  });
  try {
    await page.goto('/#checkout?bundle=flex');
    await expect.poll(() => requests.some(r => r.path === '/api/sites')).toBe(true);
    // One progress line, and no refusal while the answer is still on its way.
    await expect(page.getByText('Loading purchase options…', { exact: true })).toBeVisible();
    await expect(page.getByText(/Checkout is unavailable here|No online payment method/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Retry checkout', exact: true })).toHaveCount(0);
  } finally { release(); }
  await expect(page.getByRole('radio', { name: 'Card', exact: true })).toBeChecked();
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

for (const guest of [true, false]) test(`a ${guest ? 'guest' : 'signed-in customer'} who already redeemed a voucher finds the bundle without redeeming it again`, async ({ page }) => {
  const requests = await fixture(page, async (route, path) => {
    if (path !== '/api/session') return false;
    await json(route, { customerId, guest }); return true;
  });
  await page.goto('/#voucher');
  await expect(page.getByRole('button', { name: 'View my bundles', exact: true })).toBeVisible();
  // Only a guest is offered Sign in beside the voucher; nobody is asked for a recovery key.
  await expect(page.getByText('Have an account? Sign in first.', { exact: true })).toHaveCount(guest ? 1 : 0);
  // The page after it says when the time starts, and can say it rightly.
  await expect(page.getByText('time starts when you first connect', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /recover/i })).toHaveCount(0);
  await page.getByRole('button', { name: 'View my bundles', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/#usage$/);
  // A guest session may renew itself; nothing else is written.
  expect(requests.filter(request => request.method !== 'GET' && request.path !== '/api/session')).toEqual([]);
});

for (const known of [false, true]) test(`History without an account says how receipts are kept (${known ? 'an account is known here' : 'nobody has signed in here'})`, async ({ page }) => {
  await fixture(page, async (route, path) => {
    if (path === '/api/session') { await json(route, { customerId, guest: true }); return true; }
    if (path === '/api/onesa/availability') { await json(route, { origin: new URL(route.request().url()).origin, signup: true }); return true; }
    if (path !== '/api/usage' || !new URL(route.request().url()).search.includes('view=activity')) return false;
    await json(route, { customerId, asOf: new Date().toISOString(), scope: 'session', availability: 'none', session: null }); return true;
  });
  if (known) await page.addInitScript(() => localStorage.setItem('pasofi.accountKnown', '1'));
  await page.goto('/#history');
  // An existing account cannot take over a bundle bought without it, so nothing promises that.
  await expect(page.getByText(known ? 'No receipts yet.' : 'Sign up to keep your purchases and receipts.', { exact: true })).toBeVisible();
  // This guest has a bundle. The sign-in below does not say it a second time, and not at all where an account is known.
  await expect(page.getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(page.getByText('what you bought here', { exact: false })).toHaveCount(0);
});
