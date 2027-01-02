import { test, expect, type Page, type Route } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as fixedId } from './usage-fixture';

const timedId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const nasId = '11111111-1111-4111-8111-111111111111';
const bundleId = 'unlimited-1h-v1';
const future = () => new Date(Date.now() + 86400_000).toISOString();
const json = (route: Route, value: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
const timedProduct = { id: bundleId, allowance_type: 'time_only', byte_limit: null, price_minor: 75, currency: 'USD', validity_seconds: 3600 };
const fixedProduct = { id: 'flex', allowance_type: 'metered', byte_limit: '5000000000', price_minor: 100, currency: 'USD', validity_seconds: 604800 };
function timedUsage(mixed = false) {
  const base = usageSnapshot(mixed ? '1000000000' : '0', { allowanceBytes: mixed ? '5000000000' : '0' });
  const item = { id: timedId, bundleId, validitySeconds: 3600, purchasedAt: base.asOf, startBy: future(), activatedAt: null, expiresAt: null, consumedBytes: '0' };
  return { ...base, contractVersion: 2, hasUsableAllowance: true, timeOnly: { active: [], queued: [item] },
    entitlementUpdates: [...(mixed ? base.entitlementUpdates.map(row => ({ ...row, allowance_type: 'metered' })) : []),
      { id: timedId, allowance_type: 'time_only', consumed_bytes: '0', activated_at: null, revoked_at: null, start_by: item.startBy, expires_at: null }] };
}
async function mock(page: Page, handle: (route: Route, path: string) => Promise<boolean>, version: 1 | 2 = 2) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (await handle(route, path)) return;
    if (path === '/api/capabilities') return json(route, { demo: true, networkAccess: true, invoices: true, ...(version === 2 ? { allowanceContractVersion: 2 } : {}) });
    if (path === (version === 2 ? '/api/v2/bundles' : '/api/bundles')) return json(route, { products: version === 2 ? [fixedProduct, timedProduct] : [{ ...fixedProduct, allowance_type: undefined }] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/session') return json(route, { customerId, guest: false });
    if (path === '/api/network/sites') return json(route, { accessPoints: [{ siteId, nasId, siteName: 'Test site', name: 'Test hotspot', loginUrl: 'https://hotspot.example.test/login' }] });
    if (path === '/api/v2/access') return json(route, { customerId, entitlements: [{ ...timedProduct, id: timedId, bundle_id: bundleId, consumed_bytes: '0', activated_at: null, revoked_at: null, start_by: future() }], hasMore: false, nextOffset: null });
    return json(route, { error: 'unexpected_request' }, 500);
  });
}
async function openUsage(page: Page) { await page.goto('/'); await page.goto('/#usage'); await expect(page.getByTestId('live-usage')).toBeVisible(); }

test('a qualified timed allowance enables the existing connection flow without a finite-byte sentinel', async ({ page }) => {
  const requests: { siteId: string; nasId: string; requestKey: string }[] = [];
  const paths: string[] = [];
  await mock(page, async (route, path) => {
    paths.push(path);
    if (path === '/api/v2/usage') { await json(route, timedUsage()); return true; }
    if (path === '/api/v2/network/credentials') {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) await json(route, { error: 'credential_contract_conflict' }, 409);
      else await json(route, { siteId, nasId, accessContractVersion: 1, username: 'synthetic-existing-user', password: 'synthetic-existing-secret', expiresAt: future(), loginUrl: 'https://hotspot.example.test/login' });
      return true;
    }
    return false;
  });
  await openUsage(page);
  await expect(page.getByTestId('usage-remaining')).toHaveText('Unlimited data ready');
  await expect(page.getByTestId('usage-bundle-time')).toHaveText('Not started');
  await expect(page.getByRole('progressbar', { name: 'Data allowance used' })).toHaveCount(0);
  await expect(page.getByText(/^Start by /)).toBeVisible();
  await page.goto('/#wifi');
  const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
  await expect(connect).toBeEnabled(); await connect.click();
  await expect(page.getByText('Your earlier sign-in is still open. Wait until it ends, then connect again.', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
  await connect.click();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('synthetic-existing-secret');
  expect(requests).toHaveLength(2); expect(requests[0]).toEqual(requests[1]);
  expect(requests[0]).toEqual({ siteId, nasId, requestKey: expect.any(String) });
  expect(paths).not.toContain('/api/usage'); expect(paths).not.toContain('/api/network/credentials');
});

test('mixed account balances label fixed GB separately from queued unlimited time', async ({ page }) => {
  await mock(page, async (route, path) => {
    if (path === '/api/v2/usage') { await json(route, timedUsage(true)); return true; }
    if (path === '/api/v2/access') {
      await json(route, { customerId, entitlements: [
        { ...fixedProduct, id: fixedId, bundle_id: 'flex', consumed_bytes: '1000000000', activated_at: new Date().toISOString(), revoked_at: null, start_by: future() },
        { ...timedProduct, id: timedId, bundle_id: bundleId, consumed_bytes: '0', activated_at: null, revoked_at: null, start_by: future() },
      ], hasMore: false, nextOffset: null }); return true;
    }
    return false;
  });
  await openUsage(page);
  await expect(page.getByTestId('usage-remaining')).toHaveText('Unlimited data ready');
  await expect(page.getByRole('heading', { name: 'Fixed bundles · 4.000 GB remaining' })).toBeVisible();
  await expect(page.getByRole('progressbar', { name: 'Data allowance used' })).toHaveAttribute('aria-valuetext', '1.000 GB used of 5.000 GB (20%)');
  await expect(page.locator(`[data-entitlement-id="${timedId}"]`)).toContainText('Unlimited data');
  await expect(page.locator(`[data-entitlement-id="${timedId}"] .customer-bundle-row strong`)).not.toContainText('0 GB');
  // Every line on the blue card is light, the unlimited bundle's too.
  const card = page.getByTestId('live-usage');
  const dark = await card.locator('section p, section strong, section small, h4').evaluateAll(items => items.filter(item => {
    const [red, green, blue] = getComputedStyle(item).color.match(/\d+/g)!.map(Number);
    return (red! + green! + blue!) / 3 < 200;
  }).map(item => item.textContent));
  expect(dark).toEqual([]);
  // On a wide screen the amount used stays directly above its own bar, under its heading.
  await page.setViewportSize({ width: 1200, height: 900 });
  const [heading, label, bar] = await Promise.all([page.getByRole('heading', { name: 'Fixed bundles · 4.000 GB remaining' }), page.locator('.usage-meter-label'), page.getByRole('progressbar', { name: 'Data allowance used' })].map(async item => (await item.boundingBox())!));
  expect(heading.y).toBeLessThan(label.y); expect(bar.y - (label.y + label.height)).toBeGreaterThanOrEqual(0); expect(bar.y - (label.y + label.height)).toBeLessThan(40);
});

for (const [state, start] of [['one', 'after your other bundle'], ['none', 'when you first connect'], ['unknown', 'after any bundle you already have']] as const) test(`an unlimited bundle says when it starts: ${state} before it`, async ({ page }) => {
  await mock(page, async (route, path) => {
    const site = { id: siteId, name: 'Test site' };
    if (path === '/api/capabilities') { await json(route, { demo: true, paymentMode: 'sandbox', paymentCheckout: true, allowanceContractVersion: 2 }); return true; }
    if (path === '/api/sites') { await json(route, { sites: [site], purchaseContext: purchaseContext([site]) }); return true; }
    if (path === '/api/v2/payments/methods') { await json(route, { enabled: true, mode: 'sandbox', simulation: true, methods: [{ code: 'STRIPE_CARD', name: 'Card', currency: 'USD', minMinor: 50, maxMinor: 99999999 }] }); return true; }
    if (path === '/api/v2/usage') { await json(route, timedUsage()); return true; }
    if (path === '/api/v2/access' && state !== 'one') { await json(route, state === 'unknown' ? { error: 'temporarily_unavailable' } : { customerId, entitlements: [], hasMore: false, nextOffset: null }, state === 'unknown' ? 503 : 200); return true; }
    return false;
  });
  await page.goto(`/#checkout?bundle=${bundleId}`);
  await expect(page.locator('.customer-payment-card .summary-tile p')).toHaveText(`Starts ${start}, then runs without a break.`);
});

test('legacy upgrade refusal stops polling but preserves verified disconnect, invoices and account tools', async ({ page }) => {
  let usageReads = 0, invoiceReads = 0; const paths: string[] = [], disconnects: unknown[] = [];
  await page.clock.install();
  await mock(page, async (route, path) => {
    paths.push(path);
    if (path === '/api/access' || path === '/api/usage') { if (path === '/api/usage') usageReads++; await json(route, { error: 'upgrade_required' }, 426); return true; }
    if (path === '/api/network/session') { await json(route, { customerId, session: { id: timedId, state: 'active', disconnectRequested: false } }); return true; }
    if (path === '/api/network/disconnect') { disconnects.push(route.request().postDataJSON()); await json(route, { requested: true }); return true; }
    if (path === '/api/customer/invoices') { invoiceReads++; await json(route, { invoices: [], hasMore: false, nextOffset: null }); return true; }
    if (path === '/api/recovery/status') { await json(route, { configured: false, authentication: 'onesa', closure: 'in-app' }); return true; }
    return false;
  }, 1);
  await openUsage(page);
  await expect(page.getByRole('heading', { name: 'Update PasoFi to continue' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh data balance' })).toHaveCount(0);
  // The live balance and the list of past usage each ask once. The list opens a moment after the notice.
  await expect.poll(() => usageReads).toBe(2);
  const stoppedAt = usageReads; await page.clock.runFor(20_000);
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.runFor(5_000); expect(usageReads).toBe(stoppedAt);
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.getByText('Disconnect requested. Check again in a minute.')).toBeVisible();
  expect(disconnects).toEqual([{ grantId: timedId }]);
  await page.locator('summary').filter({ hasText: /^Paid invoices PDF copies$/ }).click();
  await expect(page.getByText('No invoices yet.')).toBeVisible(); expect(invoiceReads).toBe(1);
  await page.getByRole('button', { name: 'Open Account', exact: true }).click();
  await expect(page.locator('#customer-heading')).toHaveText('Your account');
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign out', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Delete account…', exact: true })).toBeEnabled();
  expect(paths.some(path => path.startsWith('/api/v2/'))).toBe(false);
  expect(paths.filter(path => path.endsWith('/network/credentials'))).toHaveLength(0);
});
