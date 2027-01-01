import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Route } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as entitlementId } from './usage-fixture';

// Synthetic evidence only. A printed voucher leads to the hotspot's own website, so these
// tests use its real build. The phone's camera opens that address in a browser which has
// never seen the router's page, while free time is running: nobody has named the hotspot.
const code = 'ABCDEFGHJKLMNPQR', login = 'https://login.pasofi.mobile.onesa.eu';
const kuwadzana = { nasId: '11111111-1111-4111-8111-111111111111', siteId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: login + '/login' };
const lawfield = { nasId: '22222222-2222-4222-8222-222222222222', siteId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', siteName: 'Lawfield Farm', name: 'Farm hotspot', loginUrl: login + '/login' };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = () => new Date(Date.now() + 86400_000).toISOString();
let outDir: string, server: PreviewServer, origin: string;
test.beforeAll(async () => {
  const root = fileURLToPath(new URL('..', import.meta.url)), previous = process.env.VITE_PASOFI_HOTSPOT_PORTAL;
  outDir = await mkdtemp(join(tmpdir(), 'pasofi-voucher-camera-')); process.env.VITE_PASOFI_HOTSPOT_PORTAL = '1';
  try { await build({ root, logLevel: 'error', build: { outDir } }); }
  finally { if (previous === undefined) delete process.env.VITE_PASOFI_HOTSPOT_PORTAL; else process.env.VITE_PASOFI_HOTSPOT_PORTAL = previous; }
  server = await preview({ root, configFile: false, logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  (server.httpServer as Server).keepAliveTimeout = 60_000;
  const address = server.httpServer.address(); if (!address || typeof address === 'string') throw Error('Expected isolated loopback preview');
  origin = 'http://127.0.0.1:' + address.port;
});
test.afterAll(async () => { await server?.close(); if (outDir) await rm(outDir, { recursive: true, force: true }); });

/** `router`: whether the router answers this phone. `asks`: whether the browser would question its user first. */
async function phone(page: Page, { router = true, asks = false, mobileData = false, signedIn = true, small = false, unconfirmed = false } = {}) {
  const state = { redeemed: [] as unknown[], credentials: [] as { nasId: string }[], opened: [] as string[], posted: [] as string[], connected: false };
  await page.setViewportSize(small ? { width: 320, height: 568 } : { width: 375, height: 812 });
  await page.addInitScript(({ asks, mobileData }) => {
    if (mobileData) Object.defineProperty(navigator, 'connection', { configurable: true, value: { type: 'cellular' } });
    Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: async ({ name }: { name: string }) => { if (!asks || name !== 'local-network-access') throw new TypeError(name); return { state: 'prompt' }; } } });
  }, { asks, mobileData });
  await page.route(login + '/**', route => {
    const request = route.request();
    if (request.resourceType() !== 'document') return router ? route.fulfill({ contentType: 'text/css', body: '' }) : route.abort('failed');
    state.opened.push(`${request.method()} ${new URL(request.url()).pathname}`); if (request.method() === 'POST') state.posted.push(new URLSearchParams(request.postData() ?? '').get('dst') ?? '');
    // Free time is running: the router's page about this phone links back with the hotspot it is.
    return route.fulfill({ contentType: 'text/html', body: request.method() === 'POST' ? '<!doctype html><h1>You are online</h1>'
      : `<!doctype html><h1>Your free time is active</h1><a href="${origin}/connect#wifi?reconnect=1&amp;via=login.pasofi.mobile.onesa.eu&amp;nas=${lawfield.nasId}">I already have a bundle</a>` });
  });
  await page.route(url => url.origin === origin && url.pathname.startsWith('/portal-api/'), route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/portal-api\/(?:v2\/)?/, '/api/');
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'production', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: false, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [], candidate: false });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/network/sites') return json(route, { accessPoints: [kuwadzana, lawfield] });
    if (!signedIn) return json(route, { error: 'not_authenticated' }, 401);
    if (path === '/api/session') return json(route, { customerId, guest: true });
    if (path === '/api/orders') return json(route, { customerId, orders: [] });
    if (path === '/api/customer/invoices') return json(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === '/api/vouchers/redeem') { state.redeemed.push(route.request().postDataJSON()); return json(route, { entitlementId, replayed: false }); }
    const has = state.redeemed.length > 0 || state.connected;
    if (path === '/api/access') return json(route, { customerId, entitlements: has ? [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: later() }] : [], hasMore: false, nextOffset: null });
    if (path === '/api/usage') {
      const snapshot = usageSnapshot('0', { allowanceBytes: has ? '5000000000' : '0' });
      // An earlier connection that the router has not confirmed for a while, and that is not over yet.
      if (unconfirmed) { snapshot.connectivity = 'stale'; snapshot.session = { grantId: '33333333-3333-4333-8333-333333333333', entitlementId, siteId: lawfield.siteId, nasId: lawfield.nasId, state: 'active', connected: false, issuedAt: new Date(Date.now() - 3600_000).toISOString(), deadline: later(), lastAccountingAt: new Date(Date.now() - 600_000).toISOString(), reservedBytes: '0', chargedBytes: '1000', reservationOutstandingBytes: '0', disconnectRequested: false, accountingAnomaly: false, accountingStale: true }; }
      return json(route, snapshot);
    }
    if (path === '/api/network/credentials') { const body = route.request().postDataJSON(); state.credentials.push(body); return json(route, { ...body, username: 'private-user', password: 'private-password', expiresAt: later(), loginUrl: login + '/login', accessContractVersion: 1 }); }
    return json(route, { error: 'not_found' }, 404);
  });
  return state;
}
const shown = (page: Page) => page.locator('.connection-state'), connect = (page: Page) => page.getByRole('button', { name: 'Connect now', exact: true });
async function redeem(page: Page) {
  await page.goto(`${origin}/connect#voucher?code=${code}`);
  await expect(page.locator('#customer-voucher-code')).toHaveValue(code);
  await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.locator('.feedback-success')).toHaveText('Voucher redeemed. Your bundle is ready; its time starts when you first connect.');
}

for (const asks of [false, true]) test(`a voucher opened by the phone’s camera: one button connects, through the router that knows the hotspot${asks ? ' (a browser that may not ask the router)' : ''}`, async ({ page }, info) => {
  const state = await phone(page, { asks, small: asks });
  await redeem(page);
  await expect(shown(page)).toHaveText('Not connected yet'); await expect(connect(page)).toBeEnabled();
  // On a small phone too it is on the screen, above the bar at the bottom.
  const bar = (await page.getByRole('navigation', { name: 'Main navigation' }).boundingBox())!, button = (await connect(page).boundingBox())!;
  expect(button.y).toBeGreaterThan(0); expect(button.y + button.height).toBeLessThanOrEqual(bar.y);
  // The router's page names that button differently before, during and after the free time.
  await expect(page.getByText('If a PasoFi Wi-Fi page opens, tap the button that says you have a bundle, or “Sign in or sign up”.', { exact: true })).toBeVisible();
  // The button leaves this page, and nobody can tell here whether the phone is on PasoFi Wi-Fi.
  await expect(page.getByText('One more step: tap Connect now.', { exact: true })).toBeVisible();
  await expect(page.getByText('Your phone has to be on the PasoFi Wi-Fi.', { exact: true })).toBeVisible();
  await expect(page.getByText('Join the PasoFi Wi-Fi on this phone first', { exact: false })).toHaveCount(0);
  // Nothing else here asks the customer to decide.
  await expect(page.getByLabel('Where are you?')).toHaveCount(0);
  for (const [width, height] of [[320, 568], [375, 812], [820, 1180]]) {
    await page.setViewportSize({ width, height });
    const box = (await connect(page).boundingBox())!; expect(box.height).toBeGreaterThanOrEqual(56); expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`camera-${width}.png`), fullPage: true });
  }
  expect(state.opened).toEqual([]); expect(state.credentials).toEqual([]);
  await connect(page).click();
  await expect(page.getByRole('heading', { name: 'Your free time is active' })).toBeVisible(); expect(page.url()).toBe(login + '/status#connect');
  await page.getByRole('link', { name: 'I already have a bundle' }).click();
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 20_000 });
  expect(state.credentials.map(({ nasId }) => nasId)).toEqual([lawfield.nasId]); expect(state.opened).toEqual(['GET /status', 'POST /login']);
  // Once online, the router's page may show the customer's usage.
  expect(state.posted).toEqual([`${origin}/connect#usage?nas=${lawfield.nasId}`]);
});

for (const [what, start] of [['does not reach the router', { router: false }], ['is on mobile data', { router: false, mobileData: true, asks: true }]] as const) test(`a phone that ${what} stays on this page and is told what to do`, async ({ page }) => {
  const state = await phone(page, start);
  await redeem(page);
  await expect(page.getByText('Join PasoFi Wi-Fi on this phone and turn off mobile data, then tap Connect now.')).toBeVisible({ timeout: 10_000 });
  // Said once.
  await expect(page.getByText('One more step', { exact: false })).toHaveCount(0);
  await connect(page).click(); await page.waitForTimeout(1_000); await expect(connect(page)).toBeEnabled();
  expect(state.opened).toEqual([]); await expect(shown(page)).toHaveText('Not connected yet');
});

test('the line drops with the tap on Connect now: once it is back the router’s page opens by itself', async ({ page }) => {
  const state = await phone(page); let down = false;
  await page.route(url => url.origin === login || url.pathname.startsWith('/portal-api/'), route => down ? route.abort('connectionreset') : route.fallback());
  await redeem(page); await expect(connect(page)).toBeEnabled();
  down = true; await connect(page).click(); await page.waitForTimeout(4_000);
  // The tap is never answered with a dead page.
  expect(state.opened).toEqual([]); expect(page.url()).toContain(origin);
  down = false; await expect(page.getByRole('heading', { name: 'Your free time is active' })).toBeVisible({ timeout: 11_000 });
  expect(state.opened).toEqual(['GET /status']);
});

test('away from PasoFi Wi-Fi nobody is kept waiting for an earlier connection to end', async ({ page }) => {
  const state = await phone(page, { router: false, unconfirmed: true });
  await redeem(page);
  await expect(shown(page)).toHaveText('Connection not confirmed'); await expect(page.getByText('Keep this page open.', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeEnabled(); await expect(page.getByText('tap Connect now', { exact: false })).toHaveCount(0);
  expect(state.opened).toEqual([]); expect(state.credentials).toEqual([]);
});

test('the sentence after Cancel names the button that is there', async ({ page }) => {
  const state = await phone(page); state.connected = true;
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname.endsWith('/network/sites'), async route => { await gate; return route.fallback(); });
  await page.goto(`${origin}/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu`);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click(); release();
  await expect(connect(page)).toBeEnabled();
  await expect(page.getByText('Automatic sign-in cancelled. Choose Connect now when you are ready.', { exact: true })).toBeVisible();
  expect(state.opened).toEqual([]); expect(state.credentials).toEqual([]);
});

test('the hotspot can still be chosen by hand', async ({ page }) => {
  const state = await phone(page, { router: false });
  await redeem(page); await page.getByRole('button', { name: 'Choose my hotspot instead' }).click();
  await page.getByLabel('Where are you?').selectOption(kuwadzana.nasId); await connect(page).click();
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 20_000 });
  expect(state.credentials.map(({ nasId }) => nasId)).toEqual([kuwadzana.nasId]);
});

test('the address the router leads to after the sign-in opens Usage, which says to keep it open', async ({ page }, info) => {
  const state = await phone(page); state.connected = true;
  await page.goto(`${origin}/connect#usage?nas=${lawfield.nasId}`);
  await expect(page).toHaveURL(/\/connect#usage$/);
  const line = page.locator('.customer-follow-usage'); await expect(line).toHaveText('Keep this page open to follow your bundle. To check it later, open login.pasofi.mobile.onesa.eu on PasoFi Wi-Fi.');
  for (const width of [320, 375, 820]) { await page.setViewportSize({ width, height: 812 }); await expect(line).toBeVisible(); expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true); await page.screenshot({ path: info.outputPath(`usage-${width}.png`), fullPage: true }); }
  await expect(page.getByRole('link', { name: 'See this phone’s bundle' })).toHaveCount(0);
});

for (const router of [true, false]) test(`Usage in a browser that holds nothing ${router ? 'leads to the router’s page about this phone' : 'never leads to the router from elsewhere'}`, async ({ page }) => {
  await phone(page, { signedIn: false, router });
  await page.goto(origin + '/connect#usage'); const link = page.getByRole('link', { name: 'See this phone’s bundle' });
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).or(page.getByRole('heading', { name: 'Usage' })).first()).toBeVisible();
  if (!router) { await page.waitForTimeout(1_500); await expect(link).toHaveCount(0); return; }
  await expect(link).toHaveAttribute('href', login + '/status');
});

// Every current browser would ask its user first, so there the router is not asked. At home that link leads to a certificate warning.
test('a browser that may not ask the router shows that link only after a router led here', async ({ page }) => {
  await phone(page, { signedIn: false, asks: true }); const link = page.getByRole('link', { name: 'See this phone’s bundle' });
  await page.goto(origin + '/connect#usage'); await expect(page.getByRole('heading', { name: 'Usage' }).first()).toBeVisible();
  await page.waitForTimeout(1_500); await expect(link).toHaveCount(0);
  await page.goto('about:blank'); await page.goto(`${origin}/connect#usage?nas=${lawfield.nasId}`);
  await expect(link).toHaveAttribute('href', login + '/status');
});
