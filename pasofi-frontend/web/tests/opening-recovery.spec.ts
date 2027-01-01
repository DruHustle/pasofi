import { test, expect, type Page, type Route } from '@playwright/test';
import { accountActivity } from './customer-contract-fixture';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as entitlementId } from './usage-fixture';
import { voucherField } from './voucher-field';

// Customers come back after their Wi-Fi dropped, on a weak line. An answer that gets lost
// while the page finds out who is here must never leave a page that only a reload brings back.
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', nasId = '11111111-1111-4111-8111-111111111111', pairingId = '44444444-4444-4444-8444-444444444444';
const routerLogin = 'https://login.pasofi.mobile.onesa.eu/login', routerLink = '/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu';
const capabilities = { demo: true, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false };
const future = () => new Date(Date.now() + 86400_000).toISOString();
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** A service whose answers to the paths in `lost` never arrive. */
async function service(page: Page, { session = 'member' as 'member' | 'guest' | 'nobody', lost = ['/api/session'] } = {}) {
  const state = { session, lost: new Set(lost), asked: {} as Record<string, number>, codes: 0, credentials: 0, held: null as Promise<void> | null };
  await page.route(routerLogin, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Router</title><h1>Router sign-in</h1>' }));
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    state.asked[path] = (state.asked[path] ?? 0) + 1;
    if (path === '/api/session' && state.held) await state.held;
    if (state.lost.has(path)) return route.abort('connectionreset');
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/session') return state.session === 'nobody' ? json(route, { error: 'not_authenticated' }, 401)
      : json(route, { customerId, guest: state.session === 'guest', ...(state.session === 'member' ? { email: 'customer@example.invalid' } : {}) });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/onesa/availability') return json(route, { origin: url.origin });
    if (path === '/api/access') return json(route, { customerId, entitlements: [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: new Date().toISOString(), revoked_at: null, start_by: future() }], hasMore: false, nextOffset: null });
    if (path === '/api/usage') return json(route, url.searchParams.get('view') === 'activity' ? accountActivity(customerId) : usageSnapshot('0'));
    if (path === '/api/orders') return json(route, { customerId, orders: [] });
    if (path === '/api/network/sites') return json(route, { accessPoints: [{ nasId, siteId, siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: routerLogin }] });
    if (path === '/api/network/credentials') {
      state.credentials++;
      return json(route, { siteId, nasId, username: 'hotspot-user', password: 'hotspot-password', expiresAt: future(), loginUrl: routerLogin, accessContractVersion: 1 });
    }
    if (path === '/api/receipt-pairings') {
      state.codes++;
      return json(route, { pairing: { id: pairingId, code: 'CODEABCDEF', expiresAt: new Date(Date.now() + 300_000).toISOString(), status: 'pending', quote: { bundleId: 'flex', siteId: null, siteName: null, priceMinor: 100, currency: 'USD', byteLimit: '5000000000', validitySeconds: 604800 } } }, 201);
    }
    if (path === `/api/receipt-pairings/${pairingId}`) return json(route, { status: 'pending' });
    return json(route, { error: 'unexpected_request' }, 404);
  });
  return { ...state, state, sessions: () => state.asked['/api/session'] ?? 0 };
}
const unanswered = (page: Page) => page.getByText('PasoFi could not be reached. Trying again…', { exact: true });
const signIn = (page: Page) => page.getByRole('main').getByRole('button', { name: /^(Sign up or sign in|Sign in)$/ });
const sections = (page: Page) => page.getByRole('navigation', { name: 'History sections' });
async function look(page: Page, hidden: boolean) {
  await page.evaluate(value => { Object.defineProperty(document, 'hidden', { configurable: true, value }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
}

test('a single lost answer does not keep a customer who comes back from the router off the Wi-Fi', async ({ page }) => {
  const { state } = await service(page, { session: 'guest', lost: [] });
  let first = 0;
  await page.route('**/api/session', route => { first ||= Date.now(); return Date.now() - first < 400 ? route.abort('connectionreset') : route.fallback(); });
  await page.goto(routerLink);
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toBe(1);
});

test('the router link still connects when the service answers again a little later', async ({ page }) => {
  await page.clock.install();
  const { state } = await service(page, { session: 'guest' });
  await page.goto(routerLink);
  await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toBe(0);
  state.lost.clear(); await page.clock.runFor(21_000);
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toBe(1);
});

for (const screen of ['wifi', 'usage', 'history', 'account', 'voucher']) test(`${screen} says only that PasoFi does not answer, then opens by itself`, async ({ page }) => {
  await page.clock.install();
  const { state, sessions } = await service(page);
  await page.goto('/#' + screen);
  const notice = unanswered(page), main = page.getByRole('main');
  await expect(notice).toBeVisible({ timeout: 15_000 });
  // Nobody knows yet whether this customer is signed in, so nothing here speaks for or against it.
  const untrue = /You are (signed out|not signed in)|No bundle activity yet|Sign up if you are new|saved on this device|on your account/;
  // Account is still the place to sign in.
  await expect(signIn(page)).toHaveCount(screen === 'account' ? 1 : 0); await expect(main.getByText(untrue)).toHaveCount(0);
  const before = sessions(); await page.clock.runFor(20_000);
  await expect.poll(sessions).toBe(before + 1); await expect(notice).toHaveCount(1);
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(notice).toHaveCount(0);
  await expect(signIn(page)).toHaveCount(0);
  if (screen === 'wifi') await expect(main.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled();
  if (screen === 'usage') { await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB'); await expect(page.locator(`[data-entitlement-id="${entitlementId}"]`)).toBeVisible(); }
  if (screen === 'history') await expect(sections(page).getByRole('button', { name: 'Purchases', exact: true })).toBeVisible();
  if (screen === 'account') await expect(main.getByText('customer@example.invalid')).toBeVisible();
  if (screen === 'voucher') await expect(main.getByText('The bundle goes on your account', { exact: false })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#${screen}$`));
  // Open once: the account is not asked for again and again.
  const opened = sessions(); await page.clock.runFor(60_000); expect(sessions() - opened).toBeLessThanOrEqual(1);
});

test('the account check repeats at once when the phone is online or looked at again, never hidden and never twice at once', async ({ page }) => {
  await page.clock.install();
  const { state, sessions } = await service(page);
  await page.goto('/#wifi'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  await look(page, true); let before = sessions();
  await page.clock.runFor(120_000); await page.evaluate(() => dispatchEvent(new Event('online')));
  expect(sessions()).toBe(before);
  let release!: () => void; state.held = new Promise(resolve => { release = resolve; });
  await look(page, false); await expect.poll(sessions).toBe(before + 1);
  // That answer is still on its way.
  await page.evaluate(() => dispatchEvent(new Event('online'))); await page.clock.runFor(8_000);
  expect(sessions()).toBe(before + 1);
  state.lost.clear(); state.held = null; release();
  await expect(unanswered(page)).toHaveCount(0); await expect(page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled();
  state.lost.add('/api/session'); before = sessions(); await page.evaluate(() => dispatchEvent(new Event('online')));
  await page.clock.runFor(1_000); expect(sessions()).toBe(before);
});

test('too many requests pause the repeated account check for as long as the service says', async ({ page }) => {
  await page.clock.install();
  const { state, sessions } = await service(page, { lost: [] }); let busy = true;
  await page.route('**/api/session', route => { if (!busy) return route.fallback(); state.asked['/api/session'] = sessions() + 1; return route.fulfill({ status: 429, headers: { 'retry-after': '90' }, json: { error: 'rate_limited' } }); });
  await page.goto('/#wifi');
  await expect(page.getByText(/Too many attempts/)).toBeVisible({ timeout: 15_000 });
  await page.clock.runFor(20_000); await page.waitForTimeout(300);
  const before = sessions(); await page.clock.runFor(60_000); await page.waitForTimeout(300);
  expect(sessions()).toBe(before);
  busy = false; await page.clock.runFor(60_000);
  await expect(page.getByText(/Too many attempts/)).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled();
});

test('a clear answer that nobody is signed in ends the repeats', async ({ page }) => {
  await page.clock.install();
  const { state, sessions } = await service(page, { session: 'nobody' });
  await page.goto('/#wifi'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  state.lost.clear(); await page.evaluate(() => dispatchEvent(new Event('online')));
  await expect(unanswered(page)).toHaveCount(0); await expect(signIn(page).first()).toBeVisible();
  const before = sessions(); await page.clock.runFor(60_000); expect(sessions()).toBe(before);
});

test('a saved cash code is fetched once when the page opens late', async ({ page }) => {
  await page.clock.install();
  const { state } = await service(page, { session: 'guest' });
  await page.addInitScript(id => sessionStorage.setItem(`pamofi.operation:customer:${id}:receipt-pairing`, JSON.stringify({ key: '55555555-5555-4555-8555-555555555555', payload: JSON.stringify({ bundleId: 'flex' }) })), customerId);
  await page.goto('/#receipt'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  expect(state.codes).toBe(0);
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(page.getByText('CODEABCDEF', { exact: true })).toBeVisible();
  await page.evaluate(() => dispatchEvent(new Event('online'))); await page.clock.runFor(45_000);
  expect(state.codes).toBe(1); await expect(unanswered(page)).toHaveCount(0);
});

async function savedCheckout(page: Page) {
  await page.addInitScript(id => sessionStorage.setItem(`pamofi.operation:customer:${id}:purchase-details`, JSON.stringify({ key: '66666666-6666-4666-8666-666666666666', payload: JSON.stringify({ bundleId: 'flex', siteId: 'test-site', methodCode: 'mock' }) })), customerId);
}
test('a saved checkout is resumed when the page opens late', async ({ page }) => {
  await page.clock.install(); const { state } = await service(page); await savedCheckout(page);
  await page.goto('/#usage'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(page).toHaveURL(/#checkout\?bundle=flex$/);
});
test('a customer who has gone on to another screen meanwhile stays there', async ({ page }) => {
  await page.clock.install(); const { state } = await service(page); await savedCheckout(page);
  await page.goto('/#usage'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  await sections(page).getByRole('button', { name: 'Purchases', exact: true }).click();
  // The notice is about the account, so it goes along.
  await expect(unanswered(page)).toHaveCount(1);
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(page.getByRole('button', { name: /Your checkout is saved/ })).toBeVisible();
  await expect(unanswered(page)).toHaveCount(0); await expect(page).toHaveURL(/#history$/);
});

test('a page that was left is not opened by a late answer', async ({ page }) => {
  await page.clock.install(); const { state, sessions } = await service(page); await savedCheckout(page);
  await page.goto('/#usage'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  let release!: () => void; state.held = new Promise(resolve => { release = resolve; });
  const before = sessions(); await page.clock.runFor(20_000); await expect.poll(sessions).toBe(before + 1);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const home = page.url(); state.lost.clear(); state.held = null; release(); await page.clock.runFor(2_000);
  expect(page.url()).toBe(home); expect(state.asked['/api/access'] ?? 0).toBe(0);
});

test('a voucher code and the cursor in it survive the late opening', async ({ page }) => {
  await page.clock.install(); const { state } = await service(page);
  await page.goto('/#voucher'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  const field = await voucherField(page); await field.click(); await page.keyboard.type('ABCDE');
  const typed = await field.inputValue();
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(unanswered(page)).toHaveCount(0);
  await expect(page.getByText('The bundle goes on your account', { exact: false })).toBeVisible();
  await expect(field).toBeFocused(); await expect(field).toHaveValue(typed);
  await page.keyboard.type('F'); await expect(field).not.toHaveValue(typed);
});

test('hotspot locations that could not be loaded come by themselves, and a connect that was asked for goes on', async ({ page }) => {
  await page.clock.install();
  const { state } = await service(page, { session: 'guest', lost: ['/api/network/sites'] });
  await page.goto(routerLink);
  await expect(page.getByRole('button', { name: 'Retry locations' })).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toBe(0);
  state.lost.clear(); await page.evaluate(() => dispatchEvent(new Event('online')));
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toBe(1);
});

test('hotspot locations come by themselves on an open page', async ({ page }) => {
  await page.clock.install();
  const { state } = await service(page, { lost: ['/api/network/sites'] });
  await page.goto('/#wifi');
  const retry = page.getByRole('button', { name: 'Retry locations' }); await expect(retry).toBeVisible({ timeout: 15_000 });
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(retry).toHaveCount(0); await expect(page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled();
});

test('History drops the notice about a failed opening once its purchases have loaded', async ({ page }) => {
  await page.clock.install();
  const { state } = await service(page, { lost: ['/api/access', '/api/usage', '/api/orders'] });
  await page.goto('/#history');
  const again = page.getByRole('main').getByRole('button', { name: 'Try again', exact: true }).first();
  await expect(unanswered(page)).toBeVisible({ timeout: 15_000 }); await expect(again).toBeVisible();
  // Without the list, nothing may say that there is no bundle.
  await expect(page.getByText('No bundle activity yet.')).toHaveCount(0);
  state.lost.clear(); await again.click();
  await expect(again).toHaveCount(0); await expect(unanswered(page)).toHaveCount(0);
  // The bundles are read along with it.
  await expect(page.locator(`[data-entitlement-id="${entitlementId}"]`)).toBeVisible();
});

test('a bundle list that got lost is not called empty, and comes by itself', async ({ page }) => {
  await page.clock.install();
  const { state } = await service(page, { lost: ['/api/access'] });
  await page.goto('/#history');
  await expect.poll(() => state.asked['/api/access'] ?? 0).toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: 'Refresh bundles' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('No bundle activity yet.')).toHaveCount(0);
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(page.locator(`[data-entitlement-id="${entitlementId}"]`)).toBeVisible();
  await expect(unanswered(page)).toHaveCount(0); await expect(page.getByText('No bundle activity yet.')).toHaveCount(0);
});

/** Only the first answer to this request gets lost. */
async function loseOnce(page: Page, path: string, matches = (_url: URL) => true) {
  const keys: string[] = []; let lost = false;
  await page.route(`**${path}*`, route => {
    const request = route.request();
    if (!matches(new URL(request.url()))) return route.fallback();
    keys.push(request.headers()['idempotency-key'] ?? '');
    if (lost) return route.fallback();
    lost = true; return route.fulfill({ status: 502, json: { error: 'unavailable' } });
  });
  return keys;
}
const savedCode = (page: Page) => page.addInitScript(id => sessionStorage.setItem(`pamofi.operation:customer:${id}:receipt-pairing`, JSON.stringify({ key: '55555555-5555-4555-8555-555555555555', payload: JSON.stringify({ bundleId: 'flex' }) })), customerId);

test('one lost answer does not hide the purchases in History', async ({ page }) => {
  await service(page, { lost: [] });
  const asked = await loseOnce(page, '/api/usage', url => url.searchParams.get('view') === 'activity');
  await page.goto('/#history');
  await expect(page.locator(`[data-entitlement-id="${entitlementId}"]`)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Your purchases could not be loaded', { exact: false })).toHaveCount(0);
  expect(asked.length).toBe(2);
});

test('a saved cash code whose own request got lost is asked for again as the same request', async ({ page }) => {
  const { state } = await service(page, { session: 'guest', lost: [] }); await savedCode(page);
  const keys = await loseOnce(page, '/api/receipt-pairings');
  await page.goto('/#receipt');
  await expect(page.getByText('CODEABCDEF', { exact: true })).toBeVisible({ timeout: 15_000 });
  expect(keys.slice(0, 2)).toEqual(['55555555-5555-4555-8555-555555555555', '55555555-5555-4555-8555-555555555555']);
  expect(state.codes).toBe(1); await expect(page.getByText(/A request may still have completed/)).toHaveCount(0);
});

test('asking for a code while PasoFi does not answer does not lose the saved one', async ({ page }) => {
  await page.clock.install();
  const { state } = await service(page, { session: 'guest' }); await savedCode(page);
  await page.goto('/#receipt'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  await page.getByRole('main').getByRole('button', { name: 'Get a code for the agent', exact: true }).click();
  const problem = page.getByText('We could not get your code', { exact: false });
  await expect(problem).toBeVisible({ timeout: 15_000 }); expect(state.codes).toBe(0);
  state.lost.clear(); await page.clock.runFor(21_000);
  await expect(page.getByText('CODEABCDEF', { exact: true })).toBeVisible();
  await expect(problem).toHaveCount(0); expect(state.codes).toBe(1);
});

test('refreshing the bundles during an outage says only that PasoFi does not answer', async ({ page }) => {
  await page.clock.install();
  const { state } = await service(page, { lost: ['/api/access'] });
  await page.goto('/#history');
  const refresh = page.getByRole('button', { name: 'Refresh bundles' }); await expect(refresh).toBeVisible({ timeout: 15_000 });
  await refresh.click(); await page.clock.runFor(3_000);
  await expect(unanswered(page)).toBeVisible(); await expect(page.getByText(/A request may still have completed|could not be completed/)).toHaveCount(0);
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(page.locator(`[data-entitlement-id="${entitlementId}"]`)).toBeVisible(); await expect(unanswered(page)).toHaveCount(0);
});
