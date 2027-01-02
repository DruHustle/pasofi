import { test, expect, type Page, type Route } from '@playwright/test';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as entitlementId } from './usage-fixture';

// Phones rotate their private Wi-Fi address. The router then sees a new device
// while the customer's bundle is still signed in under the old one.
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const nasId = '11111111-1111-4111-8111-111111111111';
const grantId = '33333333-3333-4333-8333-333333333333';
const routerLogin = 'https://login.pasofi.mobile.onesa.eu/login';
const accessPoint = { nasId, siteId, siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: routerLogin };
const future = () => new Date(Date.now() + 86400_000).toISOString();
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const capabilities = { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false };
type Session = 'none' | 'pending' | 'active' | 'releasing';
// The router's own fields, and where its page leads once the phone is online.
const signIn = (page: Page) => `POST ${new URLSearchParams({ username: 'private-hotspot-user', password: 'private-hotspot-password', var: 'private-hotspot-user', 'session-id': 'private-hotspot-password', dst: `${new URL(page.url()).origin}/connect#usage?nas=${nasId}` })}`;

async function setup(page: Page, initial: Session = 'none') {
  const state = { customerId, session: initial, lastAccountingAt: null as string | null, credentials: [] as unknown[], disconnects: [] as unknown[], routerPosts: [] as string[] };
  await page.route(routerLogin, route => {
    state.routerPosts.push(`${route.request().method()} ${route.request().postData()}`);
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Router</title><h1>Router sign-in</h1>' });
  });
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/session') return json(route, { customerId: state.customerId, guest: true });
    if (path === '/api/bundles') return json(route, { products: [] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/access') return json(route, { customerId: state.customerId, entitlements: [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: new Date().toISOString(), revoked_at: null, start_by: future() }], hasMore: false, nextOffset: null });
    if (path === '/api/network/sites') return json(route, { accessPoints: [accessPoint] });
    if (path === '/api/usage') {
      const snapshot = usageSnapshot('1000000000', { customerId: state.customerId }); snapshot.lastAccountingAt = state.lastAccountingAt;
      if (state.session !== 'none') {
        const now = new Date().toISOString();
        snapshot.connectivity = state.session === 'pending' ? 'pending' : 'recent_accounting';
        snapshot.session = { grantId, entitlementId, siteId, nasId, state: state.session === 'pending' ? 'pending' : 'active', connected: state.session !== 'pending', issuedAt: now, deadline: future(), lastAccountingAt: state.session === 'pending' ? null : now, reservedBytes: '0', chargedBytes: '1000000000', reservationOutstandingBytes: '0', disconnectRequested: state.session === 'releasing', accountingAnomaly: false, accountingStale: false };
        // The ledger confirms the earlier connection's end on a later read.
        if (state.session === 'releasing') state.session = 'none';
      }
      return json(route, snapshot);
    }
    if (path === '/api/network/disconnect') { state.disconnects.push(request.postDataJSON()); state.session = 'releasing'; return json(route, { requested: true }); }
    if (path === '/api/network/credentials') {
      state.credentials.push(request.postDataJSON());
      return json(route, { siteId, nasId, username: 'private-hotspot-user', password: 'private-hotspot-password', expiresAt: future(), loginUrl: routerLogin, accessContractVersion: 1 });
    }
    return json(route, { error: 'unexpected_request' }, 500);
  });
  return state;
}

test('the router welcome link reconnects a returning customer once, without a device address in any URL', async ({ page }) => {
  const state = await setup(page);
  const requested: string[] = [];
  page.on('request', request => requested.push(request.url()));
  await page.goto('/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu'); const expected = signIn(page);
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toEqual([{ siteId, nasId, requestKey: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
  expect(state.routerPosts).toEqual([expected]);
  expect(requested.filter(url => /private-hotspot|reconnect=|via=/.test(url))).toEqual([]);

  // A refused router login sends the phone back. The loop guard allows one attempt per two minutes.
  await page.goto('/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu');
  await expect(page).toHaveURL(/\/connect#wifi$/);
  await expect(page.getByText('PasoFi tried to connect you a moment ago. Tap Connect now to try again.')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.connection-state')).toHaveText('Not connected yet');
  await expect(page.getByRole('button', { name: 'Connect now', exact: true })).toBeEnabled();
  expect(state.credentials).toHaveLength(1);
  expect(state.routerPosts).toHaveLength(1);

  // A tap is the customer's own choice, so the next link connects by itself again.
  await page.getByRole('button', { name: 'Connect now', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(state.routerPosts).toHaveLength(2);
});

test('a sign-in that put the phone online does not hold up the next one', async ({ page }) => {
  const state = await setup(page), again = '/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu', online = page.getByRole('heading', { name: 'Router sign-in' });
  await page.goto(again); await expect(online).toBeVisible({ timeout: 15_000 });
  // The router reported the connection, and a moment later the line dropped.
  state.lastAccountingAt = new Date(Date.now() + 500).toISOString(); await page.waitForTimeout(1_000);
  await page.goto(again); await expect(online).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toHaveLength(2); expect(state.routerPosts).toHaveLength(2);
});

// The router's first page leads back here by itself after a connection ends. The customer who
// ended it on purpose is not put online again by that; the next person on the same phone is.
for (const [link, waits] of [['the first one', true], ['the second one', false], ['one more than an hour later', false], ['one after connecting again', false], ['one for another account', false]] as const) test(`after Disconnect a router link ${waits ? 'waits for a tap' : 'connects as usual'}: ${link}`, async ({ page }) => {
  const state = await setup(page, 'active'), again = '/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu', online = page.getByRole('heading', { name: 'Router sign-in' });
  const paused = page.getByText('You chose Disconnect earlier.'), connect = page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
  await page.goto('/connect#wifi'); await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(connect).toBeEnabled({ timeout: 20_000 }); expect(state.disconnects).toEqual([{ grantId }]);
  if (link === 'one after connecting again') { await connect.click(); await expect(online).toBeVisible(); }
  if (link === 'one more than an hour later') await page.evaluate(at => localStorage.setItem('pasofi.disconnected.v1', localStorage.getItem('pasofi.disconnected.v1')!.replace(/\d+$/, String(at))), Date.now() - 61 * 60_000);
  if (link === 'one for another account') state.customerId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const before = state.credentials.length;
  await page.goto(routerLogin); await page.goto(again);
  if (link === 'the second one') { await expect(paused).toBeVisible({ timeout: 15_000 }); await page.goto(routerLogin); await page.goto(again); }
  if (!waits) { await expect(online).toBeVisible({ timeout: 15_000 }); expect(state.credentials).toHaveLength(before + 1); return; }
  await expect(paused).toBeVisible({ timeout: 15_000 }); expect(state.credentials).toEqual([]);
  await connect.click(); await expect(online).toBeVisible(); expect(state.credentials).toHaveLength(1);
});

for (const how of ['a tap', 'a connection made elsewhere'] as const) test(`the sentence that asks for a tap after Disconnect is over with ${how}`, async ({ page }) => {
  const state = await setup(page, 'active'), shown = page.locator('.connection-state'), check = page.getByRole('button', { name: 'Check connection' });
  const paused = page.getByText('You chose Disconnect earlier.', { exact: false }), connect = page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
  await page.goto('/connect#wifi'); await page.getByRole('button', { name: 'Disconnect', exact: true }).click(); await expect(connect).toBeEnabled({ timeout: 20_000 });
  await page.goto(routerLogin); await page.goto('/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu'); await expect(paused).toBeVisible({ timeout: 15_000 });
  // The router's page cannot open, so this page stays.
  if (how === 'a tap') { await page.evaluate(() => { HTMLFormElement.prototype.requestSubmit = () => {}; }); await connect.click(); await expect(page.getByRole('heading', { name: 'Finish hotspot sign-in' })).toBeVisible(); }
  state.session = 'active'; await check.click(); await expect(shown).toHaveText(how === 'a tap' ? 'Connected' : 'Your bundle is in use'); await expect(paused).toHaveCount(0);
  if (how === 'a tap') { state.session = 'none'; await check.click(); await expect(shown).toHaveText('Not connected'); await expect(paused).toHaveCount(0); }
});

test('automatic reconnect can be cancelled before it signs in', async ({ page }) => {
  const state = await setup(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/network/sites', async route => { await gate; return json(route, { accessPoints: [accessPoint] }); });
  await page.goto('/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu');
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  release();
  await expect(page.getByText('Automatic sign-in cancelled.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect to Wi-Fi' })).toBeEnabled();
  await page.waitForTimeout(1_000);
  expect(state.credentials).toEqual([]);
  expect(state.routerPosts).toEqual([]);
});

test('a bundle still signed in under the old address moves to this phone with one tap', async ({ page }) => {
  const state = await setup(page, 'active');
  await page.goto('/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu');
  // It may also be a connection that ends by itself in a moment, so the page waits for that as well.
  await expect(page.getByText('Reconnecting. This can take up to 2 minutes. Keep this page open.')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.connection-state')).toHaveText('Not connected yet'); await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toHaveCount(0);
  expect(state.credentials).toEqual([]); const expected = signIn(page);
  await page.getByRole('button', { name: 'Move my Wi-Fi to this phone' }).click();
  // The mark says that this is no wish to stay offline.
  await expect.poll(() => state.disconnects).toEqual([{ grantId, move: true }]);
  await expect(page.getByText('Moving your Wi-Fi to this phone. This can take a minute.', { exact: true })).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 20_000 });
  expect(state.credentials).toHaveLength(1);
  expect(state.routerPosts).toEqual([expected]);
});

test('a connected customer can move the bundle without the router link', async ({ page }) => {
  const state = await setup(page, 'active');
  await page.goto('/#wifi');
  const move = page.getByRole('button', { name: 'Move my Wi-Fi to this phone' });
  await expect(move).toBeVisible({ timeout: 15_000 });
  // The page did not make this connection, so it does not say whose it is.
  await expect(page.locator('.connection-state')).toHaveText('Your bundle is in use');
  await move.click();
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 20_000 });
  expect(state.disconnects).toHaveLength(1);
  expect(state.credentials).toHaveLength(1);
});

test('the router link names its hotspot, so a shared sign-in host still picks the right site', async ({ page }) => {
  const state = await setup(page);
  const other = { nasId: '22222222-2222-4222-8222-222222222222', siteId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', siteName: 'Lawfield Farm', name: 'Farm hotspot', loginUrl: routerLogin };
  await page.route('**/api/network/sites', route => json(route, { accessPoints: [accessPoint, other] }));
  await page.route('**/api/network/credentials', route => {
    const body = route.request().postDataJSON();
    state.credentials.push(body);
    return json(route, { siteId: body.siteId, nasId: body.nasId, username: 'private-hotspot-user', password: 'private-hotspot-password', expiresAt: future(), loginUrl: routerLogin, accessContractVersion: 1 });
  });
  await page.goto(`/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=${other.nasId}`);
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toEqual([{ siteId: other.siteId, nasId: other.nasId, requestKey: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
});

test('without a hotspot id, two sites on one sign-in host wait for the customer to choose', async ({ page }) => {
  const state = await setup(page);
  const other = { nasId: '22222222-2222-4222-8222-222222222222', siteId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', siteName: 'Lawfield Farm', name: 'Farm hotspot', loginUrl: routerLogin };
  await page.route('**/api/network/sites', route => json(route, { accessPoints: [accessPoint, other] }));
  await page.goto('/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu');
  await expect(page.getByLabel('Where are you?')).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(1500);
  expect(state.credentials).toEqual([]);
  expect(state.routerPosts).toEqual([]);
});

test('one tap on Connect to Wi-Fi prepares the sign-in and sends it to the registered router page', async ({ page }) => {
  const state = await setup(page);
  await page.goto('/#wifi'); const expected = signIn(page);
  await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toHaveLength(1);
  expect(state.routerPosts).toEqual([expected]);
});

test('a manual sign-in is offered once connecting did not work, and shows the details without submitting them', async ({ page }) => {
  const state = await setup(page), manually = page.getByRole('button', { name: 'Sign in manually instead', exact: true });
  await page.goto('/#wifi'); await expect(page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled(); await expect(manually).toHaveCount(0);
  await page.evaluate(() => { HTMLFormElement.prototype.requestSubmit = () => {}; }); await page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await page.getByRole('button', { name: 'Hide connection details' }).click();
  state.session = 'pending'; await page.getByRole('button', { name: 'Check connection' }).click(); await expect(page.getByRole('button', { name: 'Retry connection', exact: true })).toBeEnabled(); await manually.click();
  await expect(page.getByRole('button', { name: 'Connect now →' })).toBeVisible();
  await page.waitForTimeout(500);
  expect(state.routerPosts).toEqual([]);
});

test('a link naming a hotspot that is not in service never signs in at another site', async ({ page }) => {
  const state = await setup(page);
  await page.goto('/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=99999999-9999-4999-8999-999999999999');
  await expect(page.getByText('This hotspot isn’t ready for sign-in yet. Ask your PasoFi agent for help.')).toBeVisible({ timeout: 15_000 });
  expect(state.credentials).toEqual([]);
  expect(state.routerPosts).toEqual([]);
});
