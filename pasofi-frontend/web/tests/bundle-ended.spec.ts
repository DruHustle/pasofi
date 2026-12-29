import { test, expect, type Page, type Route } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { accountActivity } from './customer-contract-fixture';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as entitlementId } from './usage-fixture';

const ended = (over: Record<string, unknown> = {}) => ({ id: entitlementId, reason: 'data', allowance_type: 'metered', byte_limit: '5000000000', validity_seconds: 604800, endedAt: new Date().toISOString(), nextReady: false, ...over });
type End = { running: boolean; ended: ReturnType<typeof ended> | null };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
/** What the service answers can change during a test; `asked` counts how often it was asked. */
async function service(page: Page, end: End | number, { known = true, vouchers = true, used = '0' } = {}) {
  const state = { end, asked: 0, used };
  if (known) await page.addInitScript(() => localStorage.setItem('pasofi.accountKnown', '1'));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v2/', '/api/');
    if (path === '/api/ended-bundle') { state.asked++; return typeof state.end === 'number' ? json(route, { error: 'refused' }, state.end) : json(route, { customerId, ...state.end }); }
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'live', paymentCheckout: true, vouchers, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }], candidate: false });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/session') return json(route, { customerId, guest: false, email: 'customer@example.test' });
    if (path === '/api/usage') return json(route, url.searchParams.get('view') === 'activity' ? accountActivity(customerId) : usageSnapshot(state.used));
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/orders') return json(route, { customerId, orders: [] });
    if (path === '/api/network/sites') return json(route, { accessPoints: [] });
    if (path === '/api/network/session') return json(route, { customerId, session: null });
    if (path === '/api/vouchers/redeem') return json(route, { entitlementId: '99999999-9999-4999-8999-999999999999', replayed: false });
    return json(route, { error: 'unexpected_request' }, 404);
  });
  return state;
}
const popUp = (page: Page) => page.getByRole('dialog', { name: 'Your bundle is used up' });
const settled = async (page: Page, state: { asked: number }, times = 1) => { await expect.poll(() => state.asked).toBeGreaterThanOrEqual(times); await page.waitForTimeout(150); };

test('a used-up bundle is told once, by name, with the way back online', async ({ page }, info) => {
  const state = await service(page, { running: false, ended: ended() });
  await page.goto('/');
  await expect(popUp(page)).toBeVisible();
  await expect(popUp(page)).toContainText('You have used all the data of 5 GB · 7 days.');
  await expect(popUp(page).getByRole('heading')).toBeFocused();
  for (const [width, height] of [[320, 568], [390, 844], [768, 1024], [1280, 800], [844, 390]]) {
    await page.setViewportSize({ width, height });
    const box = (await popUp(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width); expect(box.y).toBeGreaterThanOrEqual(0); expect(box.y + box.height).toBeLessThanOrEqual(height);
    await page.screenshot({ path: info.outputPath(`used-up-${width}x${height}.png`) });
  }
  await popUp(page).getByRole('button', { name: 'Buy another bundle' }).click();
  await expect(popUp(page)).toBeHidden(); await expect(page).toHaveURL(/#bundles$/);
  await page.reload(); await settled(page, state, 2); await expect(popUp(page)).toBeHidden();
});

test('the reason is the time when the time is over, and a voucher can be redeemed from there', async ({ page }) => {
  await service(page, { running: false, ended: ended({ reason: 'time', allowance_type: 'time_only', byte_limit: null, validity_seconds: 86400 }) });
  await page.goto('/#history');
  await expect(popUp(page)).toContainText('The time is over for Unlimited data · 1 day.');
  await popUp(page).getByRole('button', { name: 'Redeem voucher' }).click();
  await expect(page).toHaveURL(/#voucher$/); await expect(popUp(page)).toBeHidden();
});

test('Escape and Close put it away for good, also in another tab', async ({ page, context }) => {
  const first = await service(page, { running: false, ended: ended() }), other = await context.newPage();
  await service(other, { running: false, ended: ended() });
  await page.goto('/'); await other.goto('/');
  await expect(popUp(page)).toBeVisible(); await expect(popUp(other)).toBeVisible();
  await page.bringToFront(); await page.keyboard.press('Escape');
  await expect(popUp(page)).toBeHidden(); await expect(popUp(other)).toBeHidden();
  await page.reload(); await settled(page, first, 2); await expect(popUp(page)).toBeHidden();
  // The next bundle that ends is news again.
  first.end = { running: false, ended: ended({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }) };
  await page.reload(); await popUp(page).getByRole('button', { name: 'Close' }).click(); await expect(popUp(page)).toBeHidden();
});

test('an open page notices within half a minute, and the usage screen at once', async ({ page }) => {
  await page.clock.install();
  const state = await service(page, { running: true, ended: null });
  await page.goto('/'); await settled(page, state); await expect(popUp(page)).toBeHidden();
  state.end = { running: false, ended: ended() };
  await page.clock.runFor(31_000); await expect(popUp(page)).toBeVisible();
  await popUp(page).getByRole('button', { name: 'Close' }).click();
  // Nothing runs any more, so nothing is asked.
  const asked = state.asked; await page.clock.runFor(120_000); expect(state.asked).toBe(asked);
  // The next bundle runs while Usage is open, then its data is gone.
  state.end = { running: true, ended: null };
  await page.goto('/#usage'); await page.clock.runFor(10_000); await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  state.end = { running: false, ended: ended({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }) }; state.used = '5000000000';
  await page.clock.runFor(11_000); await expect(popUp(page)).toBeVisible();
});

test('a waiting bundle is offered instead of buying, except where the screen already connects', async ({ page }) => {
  const state = await service(page, { running: false, ended: ended({ nextReady: true }) });
  await page.goto('/#wifi'); await settled(page, state); await expect(popUp(page)).toBeHidden();
  await page.goto('/#home'); await expect(popUp(page)).toContainText('Your next bundle is ready.');
  await expect(popUp(page).getByRole('button', { name: 'Buy another bundle' })).toHaveCount(0);
  await popUp(page).getByRole('button', { name: 'Connect to Wi-Fi' }).click();
  await expect(page).toHaveURL(/#wifi$/); await expect(popUp(page)).toBeHidden();
});

test('it never interrupts buying or redeeming, and says nothing about what was just replaced', async ({ page }) => {
  const state = await service(page, { running: false, ended: ended() });
  for (const screen of ['voucher', 'checkout?bundle=flex', 'receipt?bundle=flex']) { await page.goto(`/#${screen}`); await page.reload(); await page.waitForTimeout(300); await expect(popUp(page)).toBeHidden(); }
  expect(state.asked).toBe(0);
  // Left without redeeming: it is still true.
  await page.goto('/#voucher'); await page.goto('/#home'); await expect(popUp(page)).toBeVisible();
  // Redeemed: the customer knows, on this and every later visit.
  await page.goto('/#voucher'); await expect(popUp(page)).toBeHidden(); const before = state.asked;
  state.end = { running: false, ended: ended({ nextReady: true }) };
  await page.goto('/#home'); await settled(page, state, before + 1); await expect(popUp(page)).toBeHidden();
  await page.reload(); await settled(page, state, before + 2); await expect(popUp(page)).toBeHidden();
});

test('visitors and staff are never asked about, and a refusal stays silent', async ({ page, browser }) => {
  const visitor = await service(page, { running: false, ended: ended() }, { known: false });
  await page.goto('/'); await page.waitForTimeout(400); expect(visitor.asked).toBe(0); await expect(popUp(page)).toBeHidden();
  const staffPage = await browser.newPage(), staff = await service(staffPage, { running: false, ended: ended() });
  await staffPage.goto('/admin'); await staffPage.waitForTimeout(400); expect(staff.asked).toBe(0); await staffPage.close();
  for (const status of [401, 404, 503]) {
    const refused = await browser.newPage(), state = await service(refused, status);
    await refused.goto('/'); await settled(refused, state); await expect(popUp(refused)).toBeHidden(); await expect(refused.getByRole('heading', { level: 1 })).toBeVisible(); await refused.close();
  }
});

test('paused vouchers are not offered', async ({ page }) => {
  await service(page, { running: false, ended: ended() }, { vouchers: false });
  await page.goto('/'); await expect(popUp(page)).toContainText('Buy another bundle to get back online.');
  await expect(popUp(page).getByRole('button', { name: 'Redeem voucher' })).toHaveCount(0);
});

test.describe('on the Wi-Fi page', () => {
  test.describe.configure({ mode: 'serial' });
  let portal: ViteDevServer, address: string;
  test.beforeAll(async () => {
    test.setTimeout(60_000);
    const previous = process.env.VITE_PASOFI_HOTSPOT_PORTAL;
    process.env.VITE_PASOFI_HOTSPOT_PORTAL = '1';
    try {
      portal = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), logLevel: 'error', cacheDir: 'node_modules/.vite-bundle-ended', server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: {} } });
      await portal.listen(); address = portal.resolvedUrls!.local[0].replace(/\/$/, '');
    } finally { if (previous === undefined) delete process.env.VITE_PASOFI_HOTSPOT_PORTAL; else process.env.VITE_PASOFI_HOTSPOT_PORTAL = previous; }
  });
  test.afterAll(async () => { await portal?.close(); });

  test('the router’s link after a finished bundle ends at the pop-up, not at the free minutes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const state = await service(page, { running: false, ended: ended() });
    await page.route('**/portal-api/**', route => route.fallback({ url: route.request().url().replace('/portal-api/', '/api/') }));
    await page.goto(`${address}/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu`);
    await expect(popUp(page)).toContainText('You have used all the data of 5 GB · 7 days.');
    expect(state.asked).toBeGreaterThan(0);
    await popUp(page).getByRole('button', { name: 'Buy another bundle' }).click();
    await expect(popUp(page)).toBeHidden(); await expect(page).toHaveURL(/#bundles$/);
  });
});
