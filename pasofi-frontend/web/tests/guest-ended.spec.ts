import { expect, test, type Page, type Route } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';

// Synthetic evidence only. When a guest pays or adds a voucher in another window, the service ends the guest's session
// in this one. A guest has no login, so this window says where the bundle is instead of asking to sign in again.
const guest = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', next = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Synthetic location' }, nasId = '11111111-1111-4111-8111-111111111111', entitlementId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const elsewhere = 'This window no longer shows your bundle. Use the phone or browser where you last paid, or sign in.';
const signedOut = 'You are signed out. Sign in to see your bundles.', expired = 'Your sign-in has ended. Sign in again.';
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = () => new Date(Date.now() + 86400_000).toISOString();

async function service(page: Page, { who = guest, member = false }: { who?: string | null; member?: boolean } = {}) {
  // `ends` is the request during which the session turns out to be over; `silent` keeps the balance from saying it first.
  // `moved`: the session of a member who signs in again, as the sign-in service names it.
  const state = { who, moved: false, ends: '', silent: false, created: 0, tried: [] as string[] };
  await page.setViewportSize({ width: 375, height: 812 });
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' || new URL(route.request().url()).hostname === 'localhost' ? route.fallback() : route.abort());
  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v2/', '/api/'), asked = `${request.method()} ${path}`;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'production', paymentCheckout: true, ecocashCheckout: true, vouchers: true, receiptPairing: true, staffSales: true, agentCashPairing: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 200, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }], candidate: false });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/onesa/availability') return json(route, { origin: url.origin, signup: true });
    if (path === '/api/sites') return json(route, { sites: [site], purchaseContext: purchaseContext([site]) });
    if (path === '/api/network/sites') return json(route, { accessPoints: [{ nasId, siteId: site.id, siteName: site.name, name: 'Shop hotspot', loginUrl: 'https://login.example.test/login' }] });
    if (path === '/api/payments/methods') return json(route, { enabled: true, methods: [{ code: 'ECOCASH', name: 'EcoCash', currency: 'USD', minMinor: 50, maxMinor: 50000 }] });
    if (asked === 'POST /api/session' && !state.who) { state.created++; state.who = next; return json(route, { customerId: next, guest: true }); }
    if (asked === state.ends) { state.ends = ''; state.who = null; }
    if (!state.who && state.silent && path === '/api/usage') return;
    if (!state.who && state.moved && path === '/api/session') return json(route, { error: 'onesa_sign_in_required' }, 401);
    if (!state.who) return path === '/api/session' && url.searchParams.has('restore') ? route.fulfill({ status: 204 }) : json(route, { error: 'not_authenticated' }, 401);
    if (['POST /api/receipt-pairings', 'POST /api/orders', `POST /api/orders/${orderId}/checkout`].includes(asked)) state.tried.push(`${asked} ${state.who}`);
    const holds = state.who === guest, order = { id: orderId, bundle_id: 'flex', price_minor: 200, currency: 'USD', status: 'awaiting_payment', quote_expires_at: later() };
    if (path === '/api/session') return json(route, { customerId: state.who, guest: !member });
    if (path === '/api/access') return json(route, { customerId: state.who, entitlements: holds ? [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: new Date().toISOString(), revoked_at: null, start_by: later() }] : [], hasMore: false, nextOffset: null });
    if (path === '/api/usage' && url.searchParams.has('view')) return json(route, { customerId: state.who, asOf: new Date().toISOString(), scope: 'session', availability: 'none', session: null });
    if (path === '/api/usage') return json(route, usageSnapshot('0', { customerId: state.who, allowanceBytes: holds ? '5000000000' : '0' }));
    if (path === '/api/network/session') return json(route, { customerId: state.who, session: null, purchaseContext: purchaseContext([site]) });
    if (path === '/api/customer/invoices') return json(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === '/api/orders') return json(route, request.method() === 'POST' ? { order } : { customerId: state.who, orders: [] });
    if (path === `/api/orders/${orderId}/checkout`) return json(route, { attemptId: orderId, state: 'pending', simulation: false, redirectUrl: null, ecocash: { provider: 'ecocash', payerHint: '653', awaitingApproval: true } });
    if (path === `/api/orders/${orderId}/status`) return json(route, { order, attempts: [{ id: orderId, state: 'pending' }], entitlementId: null, entitlementRevokedAt: null, fulfillmentState: 'unconfirmed', simulation: false });
    if (path === '/api/receipt-pairings') return json(route, { pairing: { id: orderId, code: 'ABCDEFGH', expiresAt: later(), status: 'pending' } });
    return json(route, { error: 'not_found' }, 404);
  });
  return state;
}
/** Says where the bundle is, once, and nothing that asks a guest to sign in again or to keep what is not here. */
async function saysWhere(page: Page) {
  await expect(page.getByText(elsewhere, { exact: true })).toHaveCount(1);
  await expect(page.getByText(elsewhere, { exact: true })).toBeVisible();
  for (const other of [signedOut, expired, 'Sign up to keep what you bought here.']) await expect(page.getByText(other, { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
}
const payment = async (page: Page) => { await page.getByRole('radio', { name: 'EcoCash', exact: true }).check(); await page.getByLabel('EcoCash number').fill('077 000 0653'); await page.getByRole('button', { name: /^Continue to pay/ }).click(); };
const cashCode = (page: Page) => page.getByRole('button', { name: 'Get a code for the agent', exact: true }).click();

for (const [name, screen] of [['usage', 'Your usage'], ['wifi', 'Connect to Wi-Fi']] as const) test(`a guest whose session ends on "${screen}" is told where the bundle is`, async ({ page }) => {
  const state = await service(page);
  await page.goto(`/#${name}`); await expect(page.getByText('Not connected').or(page.getByTestId('usage-remaining')).first()).toBeVisible();
  state.who = null; await expect(page.getByText(elsewhere, { exact: true })).toBeVisible({ timeout: 15_000 });
  const signInButton = page.getByRole('main').getByRole('button', { name: 'Sign up or sign in', exact: true }); await expect(signInButton).toBeVisible();
  await saysWhere(page);
  // First the reason, then the sign-in that is only for those who made an account.
  const reason = (await page.getByText(elsewhere, { exact: true }).boundingBox())!, signIn = (await signInButton.boundingBox())!;
  expect(signIn.y).toBeGreaterThanOrEqual(reason.y + reason.height);
  await page.reload(); await expect(signInButton).toBeVisible(); await saysWhere(page);
  // Whoever buys here now starts afresh, and the sentence is over, also after another reload.
  await page.goto('/#receipt?bundle=flex'); await cashCode(page);
  await expect(page.getByText('ABCDEFGH', { exact: true })).toBeVisible();
  expect(state.created).toBe(1); expect(state.tried).toEqual([`POST /api/receipt-pairings ${next}`]);
  await page.goto('/#usage'); await page.reload();
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible(); await expect(page.getByText(elsewhere, { exact: true })).toHaveCount(0);
});

test('a guest whose session ended on another page is told when the usage opens; a new visitor is told nothing', async ({ page }) => {
  const state = await service(page);
  await page.goto('/#usage'); await expect(page.getByTestId('usage-remaining')).toBeVisible();
  await page.goto('/#home'); await expect(page.locator('.feedback')).toHaveCount(0);
  state.who = null; await page.goto('/#usage'); await saysWhere(page);
  await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); }); await page.reload();
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible(); await page.waitForTimeout(500);
  await expect(page.locator('.feedback')).toHaveCount(0);
});

test('the tap on Connect that finds the session ended never asks a guest to sign in again', async ({ page }) => {
  const state = await service(page);
  await page.goto('/#wifi'); const connect = page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
  await expect(connect).toBeEnabled();
  state.ends = 'POST /api/network/credentials'; state.silent = true; await connect.click();
  await saysWhere(page);
});

for (const [what, screen, ends, start] of [
  ['order', 'checkout', 'POST /api/orders', payment],
  ['checkout', 'checkout', `POST /api/orders/${orderId}/checkout`, payment],
  ['cash code', 'receipt', 'POST /api/receipt-pairings', cashCode],
] as const) test(`a guest whose session ends with the ${what} itself can start again with the same button`, async ({ page }) => {
  const state = await service(page);
  await page.goto(`/#${screen}?bundle=flex`); await expect.poll(() => page.evaluate(() => sessionStorage.length + localStorage.length)).toBeGreaterThan(0);
  state.ends = ends; await start(page);
  await saysWhere(page);
  // Nothing of the ended guest's purchase is left that could only fail again.
  for (const name of ['Continue saved checkout', 'Check payment now', 'Get my code again']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  state.tried.length = 0; await start(page);
  await expect(screen === 'receipt' ? page.getByText('ABCDEFGH', { exact: true }) : page.getByRole('heading', { name: 'Approve on your phone', exact: true })).toBeVisible();
  await expect(page.getByText(elsewhere, { exact: true })).toHaveCount(0);
  expect(state.created).toBe(1); expect(state.tried.length).toBeGreaterThan(0); expect(state.tried.every(asked => asked.endsWith(next))).toBe(true);
});

test('a signed-in customer is still told to sign in again when the session has ended', async ({ page }) => {
  const state = await service(page, { member: true });
  await page.goto('/#usage'); await expect(page.getByTestId('usage-remaining')).toBeVisible();
  state.who = null; await expect(page.getByText(signedOut, { exact: true })).toBeVisible({ timeout: 15_000 });
  await page.reload(); await expect(page.getByRole('main').getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeVisible();
  await expect(page.locator('.feedback')).toHaveCount(0);
});

test('a signed-in customer whose session has ended reads nothing about an account that took a bundle', async ({ page }) => {
  const state = await service(page, { member: true });
  await page.goto('/#usage'); await expect(page.getByTestId('usage-remaining')).toBeVisible();
  state.who = null; state.moved = true; await page.reload();
  await expect(page.getByText('You are signed out.', { exact: false })).toBeVisible(); await expect(page.getByText('in an account', { exact: false })).toHaveCount(0);
});

test('a signed-in customer keeps the saved checkout when the session ends with it', async ({ page }) => {
  const state = await service(page, { member: true });
  await page.goto('/#checkout?bundle=flex'); await expect(page.getByLabel('EcoCash number').or(page.getByRole('radio', { name: 'EcoCash', exact: true })).first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('pasofi.accountKnown'))).toBe('1');
  state.ends = `POST /api/orders/${orderId}/checkout`; await payment(page);
  await expect(page.getByText(expired, { exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: 'Continue saved checkout', exact: true })).toBeVisible();
  await expect(page.getByText(elsewhere, { exact: true })).toHaveCount(0);
});
