import { test, expect, type Browser, type Page, type Route } from '@playwright/test';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as entitlementId } from './usage-fixture';
import { voucherField } from './voucher-field';

// An iPhone opens the router's PasoFi links in Safari during welcome time, so a
// bundle bought there lives in Safari's cookies. The Wi-Fi sign-in window that
// later opens the router page's links has separate cookies and is signed out.
// See docs/IPHONE_WIFI.md.
const routerLogin = 'https://login.pasofi.mobile.onesa.eu/login';
const kuwadzana = { nasId: '11111111-1111-4111-8111-111111111111', siteId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: routerLogin };
const lawfield = { nasId: '22222222-2222-4222-8222-222222222222', siteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', siteName: 'Lawfield Farm', name: 'Farm hotspot', loginUrl: routerLogin };
const grantId = '33333333-3333-4333-8333-333333333333';
const safari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
const wifiSheet = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const capabilities = { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false };
const future = () => new Date(Date.now() + 86400_000).toISOString();
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function phone(browser: Browser, userAgent: string) {
  const context = await browser.newContext({ userAgent, viewport: { width: 390, height: 844 } });
  return { context, page: await context.newPage() };
}
async function setup(page: Page, { signedIn = true, connectedAt = null as string | null } = {}) {
  const state = { credentials: [] as { siteId: string; nasId: string }[], routerPosts: [] as string[], requests: [] as string[] };
  page.on('request', request => state.requests.push(request.url()));
  await page.route(routerLogin, route => {
    state.routerPosts.push(`${route.request().method()} ${route.request().postData()}`);
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Router</title><h1>Router sign-in</h1>' });
  });
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/session') return signedIn ? json(route, { customerId, guest: true }) : json(route, { error: 'not_authenticated' }, 401);
    if (path === '/api/bundles') return json(route, { products: [] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/onesa/availability') return json(route, { origin: new URL(request.url()).origin });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/access') return json(route, { customerId, entitlements: [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: future() }], hasMore: false, nextOffset: null });
    if (path === '/api/network/sites') return json(route, { accessPoints: [kuwadzana, lawfield] });
    if (path === '/api/usage') {
      const snapshot = usageSnapshot('0', { queuedBytes: '5000000000' });
      if (connectedAt) {
        const now = new Date().toISOString(), site = [kuwadzana, lawfield].find(point => point.nasId === connectedAt)!;
        snapshot.connectivity = 'recent_accounting';
        snapshot.session = { grantId, entitlementId, siteId: site.siteId, nasId: site.nasId, state: 'active', connected: true, issuedAt: now, deadline: future(), lastAccountingAt: now, reservedBytes: '0', chargedBytes: '0', reservationOutstandingBytes: '0', disconnectRequested: false, accountingAnomaly: false, accountingStale: false };
      }
      return json(route, snapshot);
    }
    if (path === '/api/network/credentials') {
      const body = request.postDataJSON();
      state.credentials.push({ siteId: body.siteId, nasId: body.nasId });
      return json(route, { siteId: body.siteId, nasId: body.nasId, username: 'private-hotspot-user', password: 'private-hotspot-password', expiresAt: future(), loginUrl: routerLogin, accessContractVersion: 1 });
    }
    return json(route, { error: 'unexpected_request' }, 500);
  });
  return state;
}

test('a router page link tells Safari which hotspot this phone joined', async ({ browser }) => {
  const { context, page } = await phone(browser, safari);
  const state = await setup(page);
  await page.goto(`/connect#bundles?nas=${lawfield.nasId}`);
  // The id leaves the address bar at once, so Back and sharing never repeat it.
  await expect(page).toHaveURL(/\/connect#bundles$/);
  await page.goto('/#wifi');
  const choice = page.getByLabel('Where are you?');
  await expect(choice).toHaveValue(lawfield.nasId, { timeout: 15_000 });
  await expect(page.getByText('Chosen from the PasoFi Wi-Fi this phone joined.', { exact: false })).toBeVisible();
  // Preselecting prepares nothing; the customer still decides to connect.
  await page.waitForTimeout(500);
  expect(state.credentials).toEqual([]);
  expect(state.routerPosts).toEqual([]);
  expect(state.requests.filter(url => url.includes(lawfield.nasId) || url.includes('nas='))).toEqual([]);
  await context.close();
});

test('Home opens Connect to Wi-Fi at the joined hotspot, and one tap connects there', async ({ browser }) => {
  const { context, page } = await phone(browser, safari);
  const state = await setup(page);
  await page.goto(`/connect#voucher?nas=${lawfield.nasId}`);
  await expect(page).toHaveURL(/\/connect#voucher$/);
  await page.goto('/#home');
  const { origin } = new URL(page.url());
  await page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page.getByLabel('Where are you?')).toHaveValue(lawfield.nasId, { timeout: 15_000 });
  await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toEqual([{ siteId: lawfield.siteId, nasId: lawfield.nasId }]);
  expect(state.routerPosts).toEqual([`POST ${new URLSearchParams({ username: 'private-hotspot-user', password: 'private-hotspot-password', var: 'private-hotspot-user', 'session-id': 'private-hotspot-password', dst: `${origin}/connect#usage?nas=${lawfield.nasId}` })}`]);
  await context.close();
});

test('without a hint, Connect to Wi-Fi asks for the hotspot and prepares nothing', async ({ browser }) => {
  const { context, page } = await phone(browser, safari);
  const state = await setup(page);
  await page.goto('/#wifi');
  await expect(page.getByLabel('Where are you?')).toHaveValue('', { timeout: 15_000 });
  await page.waitForTimeout(500);
  expect(state.credentials).toEqual([]);
  await context.close();
});

test('an unknown, malformed or old hotspot id is never used', async ({ browser }) => {
  const { context, page } = await phone(browser, safari);
  const state = await setup(page);
  // Not in the server's list.
  await page.goto('/connect#bundles?nas=99999999-9999-4999-8999-999999999999');
  await expect(page).toHaveURL(/\/connect#bundles$/);
  await page.goto('/#wifi');
  await expect(page.getByLabel('Where are you?')).toHaveValue('', { timeout: 15_000 });
  // Malformed: removed from the address bar, nothing remembered.
  await page.goto('/connect#voucher?nas=not-a-hotspot');
  await expect(page).toHaveURL(/\/connect#voucher$/);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('pasofi.hotspotHint.v1') ?? 'null')?.nas)).toBe('99999999-9999-4999-8999-999999999999');
  // Expired: older than 48 hours.
  await page.evaluate(nas => localStorage.setItem('pasofi.hotspotHint.v1', JSON.stringify({ nas, at: Date.now() - 49 * 3600_000 })), lawfield.nasId);
  await page.goto('/#wifi');
  await expect(page.getByLabel('Where are you?')).toHaveValue('', { timeout: 15_000 });
  expect(await page.evaluate(() => localStorage.getItem('pasofi.hotspotHint.v1'))).toBeNull();
  // Tampered contents are discarded too.
  await page.evaluate(() => localStorage.setItem('pasofi.hotspotHint.v1', JSON.stringify({ nas: '22222222-2222-4222-8222-222222222222', at: Date.now(), extra: 'x' })));
  await page.goto('/#home'); await page.goto('/#wifi');
  await expect(page.getByLabel('Where are you?')).toHaveValue('', { timeout: 15_000 });
  expect(state.credentials).toEqual([]);
  await context.close();
});

for (const screen of ['wifi', 'usage']) test(`a confirmed connection is remembered as the phone’s hotspot on ${screen}`, async ({ browser }) => {
  const { context, page } = await phone(browser, safari);
  await setup(page, { connectedAt: kuwadzana.nasId });
  await page.goto('/#' + screen);
  await expect(screen === 'wifi' ? page.getByText('Your bundle is in use', { exact: true }) : page.getByTestId('live-usage')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('pasofi.hotspotHint.v1') ?? 'null')?.nas)).toBe(kuwadzana.nasId);
  await context.close();
});

test('the signed-out Wi-Fi window sends a Safari buyer to Safari with a reconnect link', async ({ browser }) => {
  const { context, page } = await phone(browser, wifiSheet);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await setup(page, { signedIn: false });
  await page.goto(`/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=${lawfield.nasId}`);
  const card = page.getByRole('complementary', { name: 'Reconnect from Safari' });
  await expect(card).toContainText('Then your bundle is saved in Safari.', { timeout: 15_000 });
  await expect(card).toContainText('Tap Cancel, then Use Without Internet.');
  await expect(card).toContainText('Paste and Go');
  // The button that opened this says "Sign in or sign up": both come first, and the Safari steps follow.
  const signIn = page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }), signUp = page.getByRole('main').getByRole('link', { name: 'Sign up', exact: true });
  for (const entry of [signIn, signUp]) {
    await expect(entry).toBeInViewport({ ratio: 1 });
    expect((await entry.boundingBox())!.y).toBeLessThan((await card.boundingBox())!.y);
  }
  await card.getByRole('button', { name: 'Copy link for Safari' }).click();
  await expect(card.getByRole('status')).toHaveText('Link copied. Now tap Cancel, then Use Without Internet.');
  const link = await page.evaluate(() => navigator.clipboard.readText());
  // Only the router's own public details: no session, credential or device address.
  expect(link).toBe(`${new URL(page.url()).origin}/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=${lawfield.nasId}`);
  await context.close();

  // Pasted into Safari, where the bundle is, the link signs this phone in at that hotspot.
  const inSafari = await phone(browser, safari);
  const state = await setup(inSafari.page);
  await inSafari.page.goto(link);
  await expect(inSafari.page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toEqual([{ siteId: lawfield.siteId, nasId: lawfield.nasId }]);
  await inSafari.context.close();
});

test('the Wi-Fi window shows the link to copy when the clipboard is unavailable', async ({ browser }) => {
  const { context, page } = await phone(browser, wifiSheet);
  await setup(page, { signedIn: false });
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) } }));
  await page.goto(`/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=${lawfield.nasId}`);
  const card = page.getByRole('complementary', { name: 'Reconnect from Safari' });
  await card.getByRole('button', { name: 'Copy link for Safari' }).click({ timeout: 15_000 });
  await expect(card.getByLabel('Copy this link')).toHaveValue(/\/connect#wifi\?reconnect=1&via=login\.pasofi\.mobile\.onesa\.eu&nas=22222222-2222-4222-8222-222222222222$/);
  await context.close();
});

for (const [name, userAgent, signedIn] of [['Safari', safari, false], ['a signed-in Wi-Fi window', wifiSheet, true]] as const) {
  test(`${name} does not show the Safari reconnect steps`, async ({ browser }) => {
    const { context, page } = await phone(browser, userAgent);
    await setup(page, { signedIn });
    await page.goto('/connect#wifi');
    await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi' })).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(500);
    await expect(page.getByRole('complementary', { name: 'Reconnect from Safari' })).toHaveCount(0);
    await context.close();
  });
}

for (const usedHere of [false, true]) test(`after a refused code the Wi-Fi window still leads back to Safari${usedHere ? ', and says so when its own bundle is used up' : ' and never says to buy again'}`, async ({ browser }) => {
  const { context, page } = await phone(browser, wifiSheet);
  await setup(page);
  let session = usedHere; // A code opens a session before the service refuses it.
  await page.route('**/api/session', route => { session ||= route.request().method() === 'POST'; return session ? json(route, { customerId, guest: true }) : json(route, { error: 'not_authenticated' }, 401); });
  await page.route('**/api/vouchers/redeem', route => json(route, { error: 'invalid_or_used' }, 409));
  await page.route(url => url.pathname === '/api/usage', route => json(route, usedHere ? usageSnapshot('5000000000') : usageSnapshot('0', { allowanceBytes: '0' })));
  if (!usedHere) await page.route('**/api/access', route => json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null }));
  const card = page.getByRole('complementary', { name: 'Reconnect from Safari' });
  await page.goto('/connect#voucher');
  await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('This code did not work.', { exact: false })).toBeVisible();
  await page.goto('/#wifi');
  await expect(card.getByText('Bought or redeemed in Safari? Reconnect there.', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Copy link for Safari' })).toBeEnabled();
  await expect(page.getByText('You have no data left.', { exact: false })).toHaveCount(usedHere ? 1 : 0);
  await page.getByRole('button', { name: 'Browse bundles', exact: true }).click();
  await expect(page).toHaveURL(/#bundles$/);
  await context.close();
});

// An iPad calls itself a Mac. Only its touch screen says that this is a phone-like Wi-Fi sign-in window.
for (const [device, touchPoints, sheet] of [['an iPad', 5, true], ['a Mac', 0, false]] as const) test(`${device} ${sheet ? 'gets the way to Safari in' : 'is not taken for'} the Wi-Fi sign-in window`, async ({ browser }) => {
  const { context, page } = await phone(browser, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)');
  await page.addInitScript(points => Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, get: () => points }), touchPoints);
  await setup(page, { signedIn: false });
  await page.goto('/');
  expect(await page.evaluate(async () => (await import('/src/hotspot-hint.ts' as string)).iphoneSignInWindow())).toBe(sheet);
  await context.close();
});
