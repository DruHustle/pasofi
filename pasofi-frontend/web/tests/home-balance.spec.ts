import { test, expect, type Page, type Route } from '@playwright/test';
import { usageSnapshot, usageCustomerId as customerId } from './usage-fixture';

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const product = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
type Options = { session?: 'member' | 'guest' | 'signed-out'; usage?: (route: Route) => Promise<unknown> | unknown; version?: 1 | 2; vouchers?: boolean };

async function fixture(page: Page, { session = 'member', usage, version = 1, vouchers = true }: Options = {}) {
  const state = { usageReads: 0, sessionReads: 0, mutations: [] as string[] };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET') { state.mutations.push(path); return json(route, { error: 'unexpected_mutation' }, 405); }
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false, ...(version === 2 ? { allowanceContractVersion: 2 } : {}) });
    if (path === '/api/bundles' || path === '/api/v2/bundles') return json(route, { products: [version === 2 ? { ...product, allowance_type: 'metered' } : product], candidate: false });
    if (path === '/api/onesa/availability') return json(route, { origin: new URL(route.request().url()).origin });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/session') state.sessionReads++;
    if (path === '/api/session') return session === 'signed-out' ? json(route, { error: 'not_authenticated' }, 401) : json(route, { customerId, guest: session === 'guest' });
    if (path === '/api/usage' || path === '/api/v2/usage') { state.usageReads++; return usage ? usage(route) : json(route, usageSnapshot('1800000000')); }
    if (path === '/api/access' || path === '/api/v2/access') return json(route, { customerId, entitlements: [], nextOffset: null, hasMore: false });
    if (['/api/recovery/status', '/api/orders'].includes(path)) return json(route, { error: 'not_authenticated' }, 401);
    return json(route, { error: 'unexpected_request' }, 500);
  });
  return state;
}
const card = (page: Page) => page.getByRole('region', { name: 'Your data', exact: true });

for (const width of [360, 1280]) test(`Home leads a signed-in customer to their balance and next step at ${width}px`, async ({ page }) => {
  const state = await fixture(page); await page.setViewportSize({ width, height: 900 }); await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
  await expect(card(page).getByTestId('home-balance-amount')).toHaveText('3.200 GB left');
  await expect(card(page)).toContainText(/\d+d \d+h left · until /);
  await expect(card(page).getByText('Running low')).toHaveCount(0);
  const box = await card(page).boundingBox(); expect(box!.y + box!.height).toBeLessThan(900);
  for (const button of await card(page).getByRole('button').all()) { const size = await button.boundingBox(); expect(size!.height).toBeGreaterThanOrEqual(44); }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await card(page).getByRole('button', { name: 'View usage' }).click(); await expect(page).toHaveURL(/#usage$/);
  await page.goBack(); await card(page).getByRole('button', { name: 'Buy more data' }).click(); await expect(page).toHaveURL(/#bundles$/);
  expect(state.mutations).toEqual([]);
});

test('a nearly used balance says so and a used-up balance points to a new bundle', async ({ page }) => {
  let used = '4700000000';
  await fixture(page, { usage: route => json(route, usageSnapshot(used)) }); await page.goto('/');
  await expect(card(page).getByTestId('home-balance-amount')).toHaveText('0.300 GB left');
  await expect(card(page).getByText('Running low', { exact: true })).toBeVisible();
  used = '5000000000'; await page.reload();
  await expect(card(page).getByTestId('home-balance-amount')).toHaveText('0 GB left');
  await expect(card(page)).toContainText('Your data is used up. Buy a bundle to keep browsing.');
  await expect(card(page).getByRole('button', { name: 'Buy more data' })).toBeVisible();
});

test('a customer without a bundle is offered a bundle or a voucher', async ({ page }) => {
  await fixture(page, { session: 'guest', usage: route => json(route, { ...usageSnapshot('0', { allowanceBytes: '0' }), entitlementUpdates: [] }) }); await page.goto('/');
  await expect(card(page).getByTestId('home-balance-amount')).toHaveText('No active bundle');
  await card(page).getByRole('button', { name: 'Redeem voucher' }).click();
  await expect(page).toHaveURL(/#voucher$/);
});

test('unlimited time shows instead of a data amount', async ({ page }) => {
  const expiresAt = new Date(Date.now() + 2 * 3600_000).toISOString(), base = usageSnapshot('0', { allowanceBytes: '0' });
  const item = { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', bundleId: 'unlimited-1d-v1', validitySeconds: 86400, purchasedAt: base.asOf, startBy: expiresAt, activatedAt: base.asOf, expiresAt, consumedBytes: '0' };
  await fixture(page, { version: 2, usage: route => json(route, { ...base, contractVersion: 2, hasUsableAllowance: true, timeOnly: { active: [item], queued: [] },
    entitlementUpdates: [{ id: item.id, allowance_type: 'time_only', consumed_bytes: '0', activated_at: base.asOf, revoked_at: null, start_by: expiresAt, expires_at: expiresAt }] }) });
  await page.goto('/');
  await expect(card(page).getByTestId('home-balance-amount')).toHaveText('Unlimited data');
  await expect(card(page)).toContainText(/[12]h \d+m left · until /);
});

test('signed-out visitors see no balance card and send no usage read', async ({ page }) => {
  const state = await fixture(page, { session: 'signed-out' }); await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
  await expect.poll(() => state.sessionReads).toBeGreaterThan(0);
  await expect(card(page)).toHaveCount(0); expect(state.usageReads).toBe(0);
});

test('an expired session hides the card; a failed read offers a retry', async ({ page }) => {
  let status = 401;
  const state = await fixture(page, { usage: route => status === 200 ? json(route, usageSnapshot('1000000000')) : json(route, { error: status === 401 ? 'not_authenticated' : 'unavailable' }, status) });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
  await expect.poll(() => state.usageReads).toBeGreaterThan(0);
  await expect(card(page)).toHaveCount(0);
  status = 503; await page.reload();
  await expect(card(page).getByRole('status')).toHaveText("We couldn't check your balance just now.");
  status = 200; await card(page).getByRole('button', { name: 'Try again' }).click();
  await expect(card(page).getByTestId('home-balance-amount')).toHaveText('4.000 GB left');
});
