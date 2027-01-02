import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { usageSnapshot } from './usage-fixture';
import { voucherField } from './voucher-field';

// Synthetic evidence only. One bundle runs on one phone at a time, and the service says only that it
// runs, not on which phone. The page says "Connected" for a connection that it made itself.
const empty = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', holder = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', entitlementId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const code = 'ABCDEFGHJKLMNPQR', nasId = '11111111-1111-4111-8111-111111111111', siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', login = 'https://login.pasofi.mobile.onesa.eu';
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString(), hour = 3600_000;

/** `connection`: since when the bundle is online, and whether the router still reports it. */
type Connection = { id: number; since: string; reports: boolean; leaving?: boolean };
async function phone(page: Page, { who = holder, guest = true, connection = null }: { who?: string; guest?: boolean; connection?: Connection | null } = {}) {
  const state = { who, connection, disconnects: [] as unknown[], credentials: 0, signIns: 0 };
  await page.setViewportSize({ width: 390, height: 760 });
  // The router lets this phone in with the prepared details, and its page then leads back to PasoFi's.
  await page.route(login + '/**', async route => {
    if (route.request().resourceType() !== 'document') return route.abort('failed');
    state.signIns++; state.connection = { id: 2, since: ago(0), reports: true };
    const back = new URLSearchParams(route.request().postData() ?? '').get('dst');
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Router</title><a href="${back}">Back to PasoFi</a>` });
  });
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/api/v2/', '/api/'), { who, connection } = state, holds = who === holder;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'production', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [], candidate: false });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/network/sites') return json(route, { accessPoints: [{ nasId, siteId, siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: login + '/login' }] });
    if (path === '/api/session') return json(route, { customerId: who, guest });
    if (path === '/api/orders') return json(route, { customerId: who, orders: [] });
    if (path === '/api/customer/invoices') return json(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === '/api/vouchers/redeem') { state.who = holder; return json(route, { entitlementId, replayed: true, customerId: holder, firstUsedAt: '2026-12-30T10:00:00.000Z' }); }
    if (path === '/api/access') return json(route, { customerId: who, entitlements: holds ? [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '1000000000', validity_seconds: 604800, activated_at: ago(hour), revoked_at: null, start_by: ago(-24 * hour) }] : [], hasMore: false, nextOffset: null });
    if (path === '/api/usage') {
      const snapshot = usageSnapshot(holds ? '1000000000' : '0', { customerId: who, allowanceBytes: holds ? '5000000000' : '0' });
      if (holds && connection) {
        const connected = connection.reports && !connection.leaving;
        snapshot.connectivity = connected ? 'recent_accounting' : 'stale';
        snapshot.session = { grantId: `33333333-3333-4333-8333-33333333333${connection.id}`, entitlementId, siteId, nasId, state: connection.leaving ? 'uncertain' : 'active', connected, issuedAt: connection.since, deadline: ago(-hour), lastAccountingAt: snapshot.asOf, reservedBytes: '0', chargedBytes: '1000000000', reservationOutstandingBytes: '0', disconnectRequested: !!connection.leaving, accountingAnomaly: false, accountingStale: !connected };
      }
      return json(route, snapshot);
    }
    if (path === '/api/network/disconnect') { state.disconnects.push(request.postDataJSON()); state.connection = { ...connection!, leaving: true }; return json(route, { state: 'disconnect_pending' }, 202); }
    if (path === '/api/network/credentials') { state.credentials++; return json(route, { siteId, nasId, username: 'private-user', password: 'private-password', expiresAt: ago(-120_000), loginUrl: login + '/login', accessContractVersion: 1 }); }
    return json(route, { error: 'not_found' }, 404);
  });
  return state;
}
const elsewhere = (): Connection => ({ id: 1, since: ago(hour), reports: true });
const enterCode = async (page: Page) => { await (await voucherField(page)).fill(code); await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click(); };
const shown = (page: Page) => page.locator('.connection-state'), move = (page: Page) => page.getByRole('button', { name: 'Move my Wi-Fi to this phone', exact: true });
const inUse = 'Your bundle is in use on another phone', nobodyKnows = 'If this phone is online, there is nothing to do.';
const connectedHere = async (page: Page) => { await expect(page.getByText('Connected', { exact: true })).toHaveCount(0); await expect(page.locator('.connection-state.connected, .success-mark')).toHaveCount(0); };
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const again = (page: Page) => page.getByRole('button', { name: 'Check connection' }).click();
/** Enlarges every text, as a phone set to large text does, and names the parts that are then cut or wider than the phone. */
const spoiltAt = (part: Locator, scale: number) => part.evaluate((part, scale) => {
  const all = [part, ...part.querySelectorAll<HTMLElement>('*')] as HTMLElement[], sizes = all.map(item => parseFloat(getComputedStyle(item).fontSize));
  all.forEach((item, index) => { item.style.fontSize = `${sizes[index] * scale}px`; });
  return all.filter(item => item instanceof HTMLElement && item.clientWidth > 0 && (item.scrollWidth > item.clientWidth + 1 || item.getBoundingClientRect().right > innerWidth)).map(item => item.textContent);
}, scale);
/** In sight without scrolling: inside the screen, and nothing such as the menu at the bottom lies over it. */
const inSight = (page: Page) => move(page).evaluate(button => { const { top, left, right, bottom } = button.getBoundingClientRect(); return top >= 0 && bottom <= innerHeight && [top + 2, bottom - 2].every(y => button.contains(document.elementFromPoint((left + right) / 2, y))); });

test('a code whose bundle runs on another phone says so, with one button in sight', async ({ page }, info) => {
  const state = await phone(page, { who: empty, connection: elsewhere() });
  await page.goto('/#voucher'); await enterCode(page);
  await expect(shown(page)).toHaveText(inUse);
  await connectedHere(page); await expect(page.getByText('Your bundle is back.')).toHaveCount(0);
  // That connection is not this phone's: nothing counts it here, and the one button moves it.
  await expect(page.getByText('used on this connection', { exact: false })).toHaveCount(0); await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toHaveCount(0);
  // Somebody who is online here in another window has nothing to worry about.
  await expect(page.getByText(nobodyKnows, { exact: true })).toBeVisible();
  // The first button of the page itself, without scrolling, also on a narrow phone.
  for (const [width, height] of [[390, 760], [320, 760], [320, 568]]) {
    await page.setViewportSize({ width, height }); await page.evaluate(() => scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath(`code-elsewhere-${width}x${height}.png`) });
    expect(await noOverflow(page)).toBe(true);
    if (height === 760) expect(await inSight(page), `${width} x ${height}`).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 760 });
  expect(await page.locator('.customer-workspace').getByRole('button').first().textContent()).toBe('Move my Wi-Fi to this phone');
  // Since when the code has been in use is still told, below.
  await expect(page.getByText('First used on 30 December. Not you? Please call PasoFi.')).toBeVisible();
  await page.screenshot({ path: info.outputPath('code-elsewhere-whole-page.png'), fullPage: true });
  // A reload knows it still.
  await page.reload(); await expect(shown(page)).toHaveText(inUse);
  await move(page).focus(); await page.keyboard.press('Enter');
  await expect.poll(() => state.disconnects).toEqual([{ grantId: '33333333-3333-4333-8333-333333333331', move: true }]);
  // One sentence while it moves, and the way to stop it.
  await expect(page.getByText('Moving your Wi-Fi to this phone. This can take a minute.', { exact: true })).toHaveCount(1);
  for (const text of ['Your bundle is back.', 'Disconnecting…', 'Waiting for your earlier connection', 'Check connection']) await expect(page.getByText(text, { exact: false })).toHaveCount(0);
  await expect(page.locator('.customer-detail-grid').getByRole('button')).toHaveText(['Cancel']);
  await connectedHere(page); await expect(move(page)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('moving-390.png') });
});

test('the bundle is back with its tick only once this phone is online, and that is said once', async ({ page }) => {
  // The balance of this window already names the connection that this phone made.
  const state = await phone(page, { who: empty }); await page.goto('/#voucher'); await enterCode(page);
  await expect(page.locator('.feedback')).toHaveText('Your bundle is back.'); await expect(page.locator('.success-mark')).toHaveCount(0);
  await page.evaluate(({ id, connection }) => localStorage.setItem('pasofi.thisPhone.v1', JSON.stringify({ customerId: id, signIn: Date.now() - 1000, mine: connection, grant: connection })), { id: holder, connection: '33333333-3333-4333-8333-333333333332' });
  state.connection = { id: 2, since: ago(0), reports: true }; await again(page);
  await expect(shown(page)).toHaveText('Connected'); await expect(page.locator('.feedback-success')).toHaveText('Your bundle is back.'); await expect(page.locator('.success-mark')).toHaveCount(1);
});

for (const scale of [1.5, 2]) test(`the button to move stays whole with letters at ${scale * 100} percent`, async ({ page }, info) => {
  await phone(page, { who: empty, connection: elsewhere() }); await page.setViewportSize({ width: 320, height: 760 });
  await page.goto('/#voucher'); await enterCode(page); await expect(shown(page)).toHaveText(inUse);
  expect(await spoiltAt(page.locator('.customer-detail-grid'), scale)).toEqual([]);
  await move(page).scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath(`code-elsewhere-large-${scale}.png`) });
});

test('the phone’s own old connection ends by itself, and the phone goes online', async ({ page }) => {
  const state = await phone(page, { who: empty, connection: elsewhere() });
  await page.goto(`/connect#voucher?nas=${nasId}`); await enterCode(page);
  await expect(shown(page)).toHaveText(inUse);
  state.connection = null;
  await page.getByRole('link', { name: 'Back to PasoFi' }).click({ timeout: 20_000 });
  await expect(page).toHaveURL(/#usage$/); expect(state.signIns).toBe(1);
  // This connection was made here, and the page knows it, also after it was closed.
  for (const address of ['/connect#wifi', '/connect#wifi']) {
    await page.goto('about:blank'); await page.goto(address);
    await expect(shown(page)).toHaveText('Connected'); await expect(shown(page)).toHaveClass(/connected/);
    await expect(page.getByText(inUse)).toHaveCount(0);
  }
  await page.evaluate(() => sessionStorage.clear()); await page.reload(); await expect(shown(page)).toHaveText('Connected');
});

test('a bundle that runs nowhere comes back as before', async ({ page }) => {
  await phone(page, { who: empty });
  await page.goto('/#voucher'); await enterCode(page);
  await expect(page.locator('.feedback')).toHaveText('Your bundle is back.'); await expect(page.locator('.success-mark')).toHaveCount(0);
  await expect(shown(page)).toHaveText('Not connected yet'); await expect(move(page)).toHaveCount(0);
});

for (const guest of [true, false]) test(`when nobody can tell whose connection it is, the page claims nothing and alarms nobody (${guest ? 'guest' : 'account'})`, async ({ page }, info) => {
  // For example the router let this phone back in by itself, or the bundle is on another phone.
  const state = await phone(page, { guest, connection: elsewhere() });
  await page.goto('/#wifi');
  await expect(shown(page)).toHaveText('Your bundle is in use'); await connectedHere(page);
  await expect(page.getByText(inUse)).toHaveCount(0); await expect(page.getByText(nobodyKnows)).toBeVisible();
  await expect(move(page)).toBeVisible(); expect(await inSight(page)).toBe(true);
  for (const width of [390, 320]) { await page.setViewportSize({ width, height: 760 }); expect(await noOverflow(page)).toBe(true); await page.screenshot({ path: info.outputPath(`nobody-knows-${width}.png`) }); }
  // It stays that way while the connection lasts, and goes with it.
  await again(page); await expect(shown(page)).toHaveText('Your bundle is in use');
  state.connection = null; await again(page); await expect(shown(page)).toHaveText('Not connected');
});

test('a connection made here stays this phone’s, and the next one it did not make is not', async ({ page }, info) => {
  const state = await phone(page);
  await page.goto('/#wifi'); await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await page.getByRole('link', { name: 'Back to PasoFi' }).click({ timeout: 20_000 });
  await page.goto('/#wifi'); await expect(shown(page)).toHaveText('Connected');
  await page.screenshot({ path: info.outputPath('connected-here-390.png') });
  await expect(page.getByText('Not online on this phone?', { exact: false })).toBeVisible();
  // The line dropped, and the router let this phone in again by itself. Or another phone took the bundle a moment later.
  state.connection = { id: 3, since: ago(0), reports: true };
  await again(page); await expect(shown(page)).toHaveText('Your bundle is in use'); await connectedHere(page);
});

test('Disconnect keeps its distance from the box about a changed Wi-Fi address', async ({ page }) => {
  await phone(page, { connection: { id: 1, since: ago(hour), reports: false } }); await page.goto('/#wifi');
  const box = page.locator('.network-move'), disconnect = page.getByRole('button', { name: 'Disconnect', exact: true });
  await expect(box).toBeVisible(); await expect(disconnect).toBeVisible();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 760 }); const above = (await box.boundingBox())!, below = (await disconnect.boundingBox())!;
    expect(below.y - above.y - above.height).toBeGreaterThanOrEqual(12);
  }
});

test('a phone whose storage is closed is asked nothing more and told nothing wrong', async ({ page }) => {
  await page.addInitScript(() => { Storage.prototype.setItem = () => { throw new DOMException('closed', 'QuotaExceededError'); }; });
  await phone(page, { who: empty, connection: elsewhere() });
  await page.goto('/#voucher'); await enterCode(page); await expect(shown(page)).toHaveText(inUse);
  await page.reload(); await expect(shown(page)).toHaveText('Your bundle is in use');
});
