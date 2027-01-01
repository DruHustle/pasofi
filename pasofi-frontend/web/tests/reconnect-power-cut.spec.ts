import { expect, test, type Page, type Route } from '@playwright/test';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as entitlementId } from './usage-fixture';

// Synthetic evidence only; no router or phone is involved. After a power cut the earlier
// connection stays open for a little over two minutes, and no new one can start before that.
// The router is silent from the cut on, so after a minute and a half nobody counts as online any more.
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', nasId = '11111111-1111-4111-8111-111111111111', login = 'https://login.pasofi.mobile.onesa.eu';
const link = '/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu', waiting = 'Reconnecting. This can take up to 2 minutes. Keep this page open.';
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
type Refusal = { error: string; status: number } | 'lost';
/** What the service still lists. `reports`: a phone that is online, so its router goes on reporting. */
type Connection = { reports: boolean; issuedAt: number; pending?: boolean };

async function service(page: Page, { open = true, refusals = [] as Refusal[] } = {}) {
  // The page's own clock runs as fast as a test likes, so its moments come from the page.
  const start = Date.now(), cut = start - 30_000; await page.clock.install({ time: start });
  const state = { open: open ? { reports: false, issuedAt: start - 600_000 } as Connection : null, refusals, credentials: [] as { requestKey: string }[], router: 0 };
  const now = async () => await page.evaluate(() => Date.now()).catch(() => start);
  await page.route(login + '/login', route => { state.router++; return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Router</title><h1>You are online</h1>' }); });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v2/', '/api/');
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/session') return json(route, { customerId, guest: true });
    if (path === '/api/bundles') return json(route, { products: [] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/access') return json(route, { customerId, entitlements: [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '1000000000', validity_seconds: 604800, activated_at: new Date().toISOString(), revoked_at: null, start_by: new Date(Date.now() + 86400_000).toISOString() }], hasMore: false, nextOffset: null });
    if (path === '/api/network/sites') return json(route, { accessPoints: [{ nasId, siteId, siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: login + '/login' }] });
    if (path === '/api/usage') {
      const snapshot = usageSnapshot('1000000000'), at = await now(), time = (ms: number) => new Date(at + ms).toISOString(), { open } = state;
      const last = open?.reports ? at - 20_000 : cut;
      snapshot.asOf = time(0); snapshot.lastAccountingAt = new Date(last).toISOString(); snapshot.entitlementUpdates[0].expires_at = time(86400_000);
      if (open) {
        const connected = !open.pending && at - last < 90_000;
        snapshot.connectivity = connected ? 'recent_accounting' : open.pending ? 'pending' : 'stale';
        snapshot.session = { grantId: `33333333-3333-4333-8333-${String(open.issuedAt).slice(-12)}`, entitlementId, siteId, nasId, state: open.pending ? 'pending' : 'active', connected, issuedAt: new Date(open.issuedAt).toISOString(), deadline: time(86400_000), lastAccountingAt: open.pending ? null : snapshot.lastAccountingAt, reservedBytes: '0', chargedBytes: '1000000000', reservationOutstandingBytes: '0', disconnectRequested: false, accountingAnomaly: false, accountingStale: !connected };
      }
      return json(route, snapshot);
    }
    if (path === '/api/network/credentials') {
      state.credentials.push(route.request().postDataJSON());
      const refusal = state.refusals.shift();
      if (refusal) return refusal === 'lost' ? route.abort() : json(route, { error: refusal.error }, refusal.status);
      return json(route, { siteId, nasId, username: 'private-user', password: 'private-password', expiresAt: new Date(await now() + 86400_000).toISOString(), loginUrl: login + '/login', accessContractVersion: 1 });
    }
    return json(route, { error: 'unexpected_request' }, 500);
  });
  return state;
}
/** Lets time pass in steps that leave room for the answers in between. */
async function pass(page: Page, seconds: number) { for (let left = seconds; left > 0; left -= 5) { await page.clock.runFor(Math.min(5, left) * 1_000); await page.waitForTimeout(40); } }
const clock = (page: Page) => page.evaluate(() => Date.now());
const shown = (page: Page) => page.locator('.connection-state'), online = (page: Page) => page.getByRole('heading', { name: 'You are online' });

test('after a power cut the page waits for the earlier connection to end and then connects by itself', async ({ page }) => {
  const state = await service(page);
  await page.goto(link);
  await expect(page.getByText(waiting)).toBeVisible(); await expect(shown(page)).toHaveText('Not connected yet');
  await expect(page.locator('.feedback')).toHaveCount(0); await expect(page.getByText('used on this connection', { exact: false })).toHaveCount(0);
  await pass(page, 125);
  await expect(page.getByText(waiting)).toBeVisible(); expect(state.credentials).toEqual([]);
  state.open = null;
  await expect(async () => { await pass(page, 5); await expect(online(page)).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 15_000 });
  expect(state.credentials).toHaveLength(1); expect(state.router).toBe(1);
});

for (const [why, refusals, sameKey] of [
  ['the earlier connection closes a moment later', [{ error: 'session_pending_or_active', status: 409 }, { error: 'session_pending_or_active', status: 409 }], true],
  ['two answers get lost', ['lost', 'lost'], true],
  ['the service is away for a moment', [{ error: 'unavailable', status: 503 }], true],
  ['the prepared sign-in ran out', [{ error: 'credential_expired', status: 409 }], false],
] as [string, Refusal[], boolean][]) test(`the phone is not left alone when ${why}`, async ({ page }) => {
  const state = await service(page, { open: false, refusals }), times = refusals.length + 1;
  await page.goto(link);
  await expect(async () => { await pass(page, 5); await expect(online(page)).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 20_000 });
  expect(state.credentials).toHaveLength(times); expect(state.router).toBe(1);
  // The same preparation is asked for again, so nothing is used twice.
  expect(new Set(state.credentials.map(({ requestKey }) => requestKey)).size).toBe(sameKey ? 1 : 2);
});

test('when nothing helps, one large button says what to do next', async ({ page }) => {
  const state = await service(page, { open: false, refusals: Array<Refusal>(60).fill('lost') });
  await page.goto(link); await expect.poll(() => state.credentials.length).toBeGreaterThan(0);
  await pass(page, 170);
  await expect(page.locator('.network-automatic')).toHaveCount(0); await expect(shown(page)).toHaveText('Not connected yet');
  const connect = page.getByRole('button', { name: 'Connect now', exact: true }); await expect(connect).toBeEnabled();
  for (const [width, height] of [[320, 568], [375, 812], [820, 1180]]) {
    await page.setViewportSize({ width, height });
    const box = (await connect.boundingBox())!; expect(box.height).toBeGreaterThanOrEqual(56); expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
  const tries = state.credentials.length; await pass(page, 60); expect(state.credentials).toHaveLength(tries);
  state.refusals = []; await connect.click(); await expect(online(page)).toBeVisible();
});

// The router lets a phone it knows back in by itself. Then this page has nothing left to do. It cannot tell this phone from another one, so it says only what it knows.
for (const [when, before] of [['while this page waits', -60], ['a moment before this page opened', 20]] as const) test(`the page stops waiting when the router let the phone back in ${when}`, async ({ page }) => {
  const state = await service(page);
  if (before > 0) state.open = { reports: true, issuedAt: await clock(page) - before * 1_000 };
  await page.goto(link); await expect(page.getByText(waiting)).toBeVisible();
  if (before < 0) { await pass(page, -before); state.open = { reports: true, issuedAt: await clock(page) }; }
  await pass(page, 30);
  await expect(shown(page)).toHaveText('Your bundle is in use'); await expect(page.getByText('If this phone is online, there is nothing to do.', { exact: false })).toBeVisible();
  await expect(page.getByText(waiting)).toHaveCount(0); await expect(page.getByText(/another (phone|connection)/)).toHaveCount(0);
  await pass(page, 130);
  await expect(shown(page)).toHaveText('Your bundle is in use'); await expect(page.locator('.feedback')).toHaveCount(0);
  expect(state.credentials).toEqual([]);
});

for (const before of ['', ', also when it was made on this phone once']) test(`a bundle that is online elsewhere ends the wait early, with the choice to move it${before}`, async ({ page }) => {
  const state = await service(page); state.open!.reports = true;
  if (before) await page.addInitScript(note => localStorage.setItem('pasofi.thisPhone.v1', note), JSON.stringify({ customerId, mine: `33333333-3333-4333-8333-${String(state.open!.issuedAt).slice(-12)}` }));
  await page.goto(link); await expect(page.getByText(waiting)).toBeVisible();
  await pass(page, 35);
  // The router sent this phone here to sign in, and the connection runs on without it.
  await expect(shown(page)).toHaveText('Your bundle is in use on another phone'); await expect(page.getByText('It may also be this phone’s old connection.', { exact: false })).toBeVisible();
  await expect(page.getByText(waiting)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Move my Wi-Fi to this phone' })).toBeEnabled();
  expect(state.credentials).toEqual([]);
});

// Many phones switch the screen off long before the wait is over, and then this page stands still.
const screenOff = (page: Page, off: boolean) => page.evaluate(hidden => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' }); document.dispatchEvent(new Event('visibilitychange')); }, off);
test('a phone that locked itself during the wait connects when it is unlocked', async ({ page }) => {
  const state = await service(page);
  await page.goto(link); await expect(page.getByText(waiting)).toBeVisible(); await pass(page, 20);
  // Some phones let a page in the background run for a moment now and then. Nothing starts while nobody looks.
  await screenOff(page, true); state.open = null; await page.clock.fastForward(180_000); await pass(page, 10);
  expect(state.credentials).toEqual([]);
  await screenOff(page, false);
  await expect(async () => { await pass(page, 5); await expect(online(page)).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 15_000 });
  expect(state.credentials).toHaveLength(1); expect(state.router).toBe(1);
});
for (const [what, minutes, open] of [['the earlier connection is still open', 3, true], ['hours have passed', 180, false]] as const) test(`an unlocked phone stays on this page when ${what}`, async ({ page }) => {
  const state = await service(page);
  await page.goto(link); await expect(page.getByText(waiting)).toBeVisible(); await pass(page, 20);
  if (!open) state.open = null;
  await page.clock.fastForward(minutes * 60_000); await pass(page, 30);
  await expect(page.getByText(waiting)).toHaveCount(0); expect(state.credentials).toEqual([]); expect(state.router).toBe(0);
  if (open) { await expect(page.getByRole('button', { name: 'Move my Wi-Fi to this phone' })).toBeEnabled(); return; }
  await expect(shown(page)).toHaveText('Not connected yet'); await expect(page.getByRole('button', { name: 'Connect now', exact: true })).toBeEnabled();
});

test('a phone unlocked away from PasoFi Wi-Fi is told to join it first', async ({ page }) => {
  const state = await service(page);
  await page.goto(link); await expect(page.getByText(waiting)).toBeVisible(); await pass(page, 20);
  state.open = null; await page.route(login + '/pasofi.css', route => route.abort());
  await page.evaluate(() => Object.defineProperty(navigator, 'connection', { configurable: true, value: { type: 'cellular' } }));
  await page.clock.fastForward(180_000); await pass(page, 20);
  await expect(page.getByText('Join PasoFi Wi-Fi on this phone and turn off mobile data, then tap Connect now.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect now', exact: true })).toBeEnabled(); expect(state.credentials).toEqual([]);
});

test('after the router refused, the text and the button use the same words', async ({ page }) => {
  const state = await service(page, { open: false });
  await page.goto(link); await expect(async () => { await pass(page, 5); await expect(online(page)).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 15_000 });
  state.open = { reports: false, issuedAt: await clock(page), pending: true };
  await page.goto(link); await expect(page.getByText('PasoFi tried to connect you a moment ago. Tap Connect now to try again.')).toBeVisible();
  await expect(shown(page)).toHaveText('Not connected yet'); await expect(page.getByRole('button', { name: 'Retry connection' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Connect now', exact: true }).click(); await expect(online(page)).toBeVisible();
  // The prepared sign-in is asked for again, so nothing is used twice.
  expect(new Set(state.credentials.map(({ requestKey }) => requestKey)).size).toBe(1);
});

test('the wait can be cancelled', async ({ page }) => {
  const state = await service(page);
  await page.goto(link); await expect(page.getByText(waiting)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click(); await expect(page.getByText(waiting)).toHaveCount(0);
  // While the earlier connection is open there is no button to connect, so none is named.
  await expect(page.locator('.feedback')).toHaveText('Automatic sign-in cancelled.');
  state.open = null; await pass(page, 30);
  await expect(shown(page)).toHaveText('Not connected'); expect(state.credentials).toEqual([]);
  await expect(page.locator('.feedback')).toHaveText('Automatic sign-in cancelled. Choose Connect to Wi-Fi when you are ready.');
});
