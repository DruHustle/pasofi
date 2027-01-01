import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { test, expect, type Page, type Route } from '@playwright/test';
import { usageSnapshot, usageCustomerId as customerId, usageEntitlementId as entitlementId } from './usage-fixture';
import { voucherField } from './voucher-field';

const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const pairingId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const products = [
  { id: 'day', price_minor: 25, currency: 'USD', byte_limit: '1000000000', validity_seconds: 86400 },
  { id: 'mini', price_minor: 50, currency: 'USD', byte_limit: '2000000000', validity_seconds: 259200 },
  { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 },
  { id: 'fortnight', price_minor: 500, currency: 'USD', byte_limit: '35000000000', validity_seconds: 1209600 },
  { id: 'month', price_minor: 1000, currency: 'USD', byte_limit: '75000000000', validity_seconds: 2592000 },
];
const capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** Isolated API responses. No paid provider, public account, or router is contacted. */
async function fixture(page: Page, options: { guest?: boolean; queued?: boolean; pending?: boolean; products?: typeof products } = {}) {
  const state = { signedIn: !options.guest, queued: !!options.queued, sessionCreates: 0, pairings: 0, redemptions: 0, mutations: [] as string[] };
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') state.mutations.push(`${request.method()} ${path}`);
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/bundles') return json(route, { products: options.products ?? products, candidate: false });
    if (path === '/api/help') return json(route, { articles: [{ question: 'When does bundle time start?', answer: 'Bundle validity starts after a successful hotspot connection.' }] });
    if (path === '/api/sites') return json(route, { sites: [{ id: siteId, name: 'Kuwadzana test hotspot' }], purchaseContext: purchaseContext([{ id: siteId, name: 'Kuwadzana test hotspot' }]) });
    if (path === '/api/network/session') return json(route, { customerId: customerId, session: null, purchaseContext: purchaseContext([{ id: siteId, name: 'Kuwadzana test hotspot' }]) });
    if (path === '/api/network/sites') return json(route, { accessPoints: [{ siteId, nasId: '11111111-1111-4111-8111-111111111111', siteName: 'Kuwadzana test site', name: 'Kuwadzana test hotspot', loginUrl: 'https://hotspot.example.test/login' }] });
    if (path === '/api/session') {
      if (request.method() === 'POST') { state.sessionCreates++; state.signedIn = true; }
      return json(route, state.signedIn ? { customerId } : { error: 'not_authenticated' }, state.signedIn ? 200 : 401);
    }
    if (path === '/api/access') return json(route, { customerId, entitlements: [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: state.queued ? '0' : '1000000000', validity_seconds: 604800, activated_at: state.queued ? null : new Date(Date.now() - (7 * 24 - 18) * 3600000).toISOString(), revoked_at: null, start_by: new Date(Date.now() + 86400000).toISOString() }], hasMore: false, nextOffset: null });
    if (path === '/api/usage' && new URL(route.request().url()).searchParams.get('view') === 'activity') return json(route, accountActivity(customerId));
    if (path === '/api/usage') {
      const snapshot = usageSnapshot(state.queued ? '0' : '1000000000', { queuedBytes: state.queued ? '5000000000' : '0' });
      if (!state.queued) snapshot.entitlementUpdates[0].expires_at = new Date(Date.now() + 18 * 3600000).toISOString();
      if (options.pending) {
        snapshot.connectivity = 'pending';
        snapshot.session = { grantId: entitlementId, entitlementId, siteId, state: 'pending', connected: false, issuedAt: new Date().toISOString(), deadline: new Date(Date.now() + 900000).toISOString(), lastAccountingAt: null, reservedBytes: '4000000000', chargedBytes: '0', reservationOutstandingBytes: '4000000000', disconnectRequested: false, accountingStale: false, accountingAnomaly: false };
      }
      return json(route, snapshot);
    }
    if (path === '/api/recovery/status') return json(route, { configured: false });
    if (path === '/api/orders') return json(route, { customerId, orders: [] });
    if (path === '/api/receipt-pairings' && request.method() === 'POST') {
      state.pairings++;
      const selection = request.postDataJSON(); expect(products.some(item => item.id === selection.bundleId)).toBe(true); expect(selection).toEqual({ bundleId: selection.bundleId });
      return json(route, { pairing: { id: pairingId, code: 'ABCD234567', expiresAt: new Date(Date.now() + 600000).toISOString() } }, 201);
    }
    if (path === `/api/receipt-pairings/${pairingId}`) return json(route, { status: 'pending' });
    if (path === '/api/vouchers/redeem') {
      expect(request.postDataJSON()).toEqual({ code: 'TESTACDE23456789', reopen: true });
      state.queued = true; state.redemptions++;
      return json(route, { entitlementId, replayed: false });
    }
    return json(route, { error: 'unexpected_test_request' }, 500);
  });
  return state;
}

function navigation(page: Page) { return page.getByRole('navigation', { name: 'Main navigation' }); }
async function noOverflow(page: Page) { expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true); }

for (const width of [320, 390, 430, 1280]) {
  test(`primary navigation and customer screens remain usable at ${width}px`, async ({ page }, testInfo) => {
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width, height: 844 }); await fixture(page); await page.goto('/');
    await page.getByRole('button', { name: 'Check usage', exact: true }).click();
    await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB');
    const nav = navigation(page);
    for (const name of ['Home', 'Bundles', 'History', 'Account']) {
      const button = nav.getByRole('button', { name, exact: true });
      await expect(button).toBeVisible();
      const box = await button.boundingBox(); expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44); expect(box!.height).toBeGreaterThanOrEqual(44);
    }
    await noOverflow(page);
    await page.screenshot({ path: testInfo.outputPath(`home-${width}.png`), fullPage: width > 600 });
    await nav.getByRole('button', { name: 'Bundles', exact: true }).click();
    await expect(nav.getByRole('button', { name: 'Bundles', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: 'Find your fit.' })).toBeVisible();
    await noOverflow(page);
    await page.screenshot({ path: testInfo.outputPath(`bundles-${width}.png`), fullPage: width > 600 });
    await nav.getByRole('button', { name: 'History', exact: true }).click();
    await expect(nav.getByRole('button', { name: 'History', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('[data-entitlement-id]')).toHaveCount(1); await noOverflow(page);
    await nav.getByRole('button', { name: 'Account', exact: true }).click();
    await expect(nav.getByRole('button', { name: 'Account', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible(); await noOverflow(page);
    expect(errors).toEqual([]);
  });
}

test('account settings explain deletion before linking to account closure', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/recovery/status', route => json(route, { authentication: 'onesa', configured: false }));
  await page.goto('/#account');
  const closure = page.getByRole('region', { name: 'Delete your account' });
  await expect(closure).toContainText('Use any remaining bundles first');
  await expect(closure.getByRole('link', { name: 'Delete account' })).toHaveAttribute('href', 'https://account.onesa.eu/account/closure');
});

test('shared duration filters keep fixed offers exact and planned unlimited offers non-purchasable', async ({ page }) => {
  const state = await fixture(page); await page.goto('/#bundles');
  const filters = page.getByRole('group', { name: 'Bundle duration' });
  await filters.getByRole('button', { name: 'Daily', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Buy 1 GB for 1 day from an agent', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent', exact: true })).toHaveCount(0);
  await filters.getByRole('button', { name: 'Weekly', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Buy 1 GB for 1 day from an agent', exact: true })).toHaveCount(0);
  await filters.getByRole('button', { name: 'Monthly', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Buy 75 GB for 30 days from an agent', exact: true })).toBeVisible();
  await filters.getByRole('button', { name: 'All bundles', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Buy .+ GB for .+ days? from an agent$/ })).toHaveCount(5);
  await expect(filters.getByRole('button', { name: /unlimited/i })).toHaveCount(0);
  const weeklyOnly = await fixture(page, { products: products.filter(product => product.id === 'flex') }); await page.reload();
  await expect(filters.getByRole('button')).toHaveCount(4);
  for (const name of ['All bundles', 'Daily', 'Weekly', 'Monthly']) {
    await expect(filters.getByRole('button', { name, exact: true })).toBeEnabled();
  }
  const fixed = page.getByRole('tabpanel', { name: 'Fixed Bundles', exact: true });
  const unlimited = page.getByRole('tabpanel', { name: 'Unlimited Bundles', exact: true });
  for (const [name, plannedCount] of [['Daily', 4], ['Monthly', 1]] as const) {
    await filters.getByRole('button', { name, exact: true }).click();
    await expect(fixed.locator('.pf-bundle-card')).toHaveCount(0);
    await expect(fixed.getByRole('heading', { name: 'No bundles match this duration.', exact: true })).toBeVisible();
    await expect(page.locator('.pf-result-count')).toHaveText('Showing 0 of 1 bundle');
    await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
    await expect(filters.getByRole('button')).toHaveCount(4);
    await expect(filters.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(unlimited.getByRole('listitem')).toHaveCount(plannedCount);
    await expect(unlimited.getByText('Coming soon', { exact: true })).toHaveCount(plannedCount);
    await expect(unlimited.getByRole('button')).toHaveCount(0);
    await page.getByRole('tab', { name: 'Fixed Bundles', exact: true }).click();
    await expect(filters.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(fixed.locator('.pf-bundle-card')).toHaveCount(0);
    await expect(fixed.getByRole('heading', { name: 'No bundles match this duration.', exact: true })).toBeVisible();
  }
  await filters.getByRole('button', { name: 'All bundles', exact: true }).click();
  await expect(fixed.locator('.pf-bundle-card')).toHaveCount(1);
  await expect(fixed.locator('.pf-bundle-card')).toHaveAttribute('data-bundle-id', 'flex');
  await expect(fixed.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent', exact: true })).toBeEnabled();
  expect(state.mutations).toEqual([]); expect(weeklyOnly.mutations).toEqual([]);
});

test('signed-out Connect to Wi-Fi says "New to PasoFi" once and offers bundles, and Usage only offers sign-in', async ({ page }) => {
  await fixture(page, { guest: true });
  // Sign-in is available, so its "New to PasoFi" hint is shown.
  await page.route('**/api/onesa/availability', route => json(route, { origin: new URL(route.request().url()).origin }));
  await page.goto('/#usage');
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByText(/New to PasoFi/)).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Browse bundles', exact: true })).toHaveCount(0);
  await page.goto('/#wifi');
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
  await expect(page.getByText(/New to PasoFi/)).toHaveCount(1);
  await page.getByRole('button', { name: 'Browse bundles', exact: true }).click();
  await expect(page).toHaveURL(/#bundles$/);
});

test('fixed cards put the exact validity above the allowance and keep its unit with the figure', async ({ page }) => {
  await fixture(page, { products: [...products, { id: 'month-100gb-v2', price_minor: 1000, currency: 'USD', byte_limit: '100000000000', validity_seconds: 2592000 }] });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(width > 700 ? '/#bundles' : '/#home');
    const card = page.locator('.pf-bundle-card', { has: page.getByRole('button', { name: 'Buy 100 GB for 30 days from an agent', exact: true }) }).last();
    await expect(card).toHaveAccessibleName('100 GB 30 days');
    await expect(card.locator('.pf-plan-name')).toHaveText('30 days');
    await expect(card.locator('.pf-duration-pill')).toHaveCount(0);
    const kicker = (await card.locator('.pf-plan-name').boundingBox())!;
    const figure = (await card.getByRole('heading').boundingBox())!;
    expect(kicker.y + kicker.height).toBeLessThanOrEqual(figure.y + 1);
    const colours = await card.getByRole('heading').evaluate(figure => [getComputedStyle(figure).color, getComputedStyle(figure.querySelector('span')!).color]);
    expect(colours[1]).toBe(colours[0]);
  }
});

test('a one-day bundle reads as one day in the cash purchase summary', async ({ page }) => {
  await fixture(page, { guest: true }); await page.goto('/#bundles');
  await page.getByRole('button', { name: 'Buy 1 GB for 1 day from an agent', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Buy with an agent' })).toBeVisible();
  await expect(page.getByText('1 day after connection', { exact: true })).toBeVisible();
  await expect(page.getByText(/\b1 days\b/)).toHaveCount(0);
});

test('guest cash purchase creates an account only after explicit receipt pairing', async ({ page }, testInfo) => {
  const state = await fixture(page, { guest: true });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/#bundles');
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Buy with an agent' })).toBeVisible();
  expect(state.sessionCreates).toBe(0); expect(state.mutations).toEqual([]);
  await expect(page.getByRole('textbox', { name: /email|password/i })).toHaveCount(0);
  await page.getByRole('button', { name: 'Get a code for the agent', exact: true }).click();
  await expect(page.getByText('ABCD234567', { exact: true })).toBeVisible();
  expect(state.sessionCreates).toBe(1); expect(state.pairings).toBe(1);
  await expect(page.getByText(/Waiting for the agent/)).toBeVisible();
  await expect(page.getByText('Connected', { exact: true })).toHaveCount(0);
  const checkoutUrl = page.url(), mutationsBeforeSkip = [...state.mutations];
  const skipLink = page.getByRole('link', { name: 'Skip to main content', exact: true });
  await skipLink.focus(); await skipLink.click();
  await expect(page.locator('#main-content')).toBeFocused();
  await expect(page).toHaveURL(checkoutUrl);
  await expect(page.getByText('ABCD234567', { exact: true })).toBeVisible();
  expect(state.mutations).toEqual(mutationsBeforeSkip);
  await noOverflow(page); await page.screenshot({ path: testInfo.outputPath('cash-checkout-390.png'), fullPage: true });
});

test('cross-tab sign-out returns private History to usable Home without silently restoring an account', async ({ page }) => {
  await page.clock.install();
  const state = await fixture(page);
  const capabilitiesReady = Promise.withResolvers<void>();
  const workspaceReady = Promise.withResolvers<void>();
  await page.route('**/api/capabilities', async route => {
    await capabilitiesReady.promise;
    await json(route, capabilities);
  });
  await page.route('**/src/CustomerAccess.tsx*', async route => {
    await workspaceReady.promise;
    await route.continue();
  });
  await page.goto('/#history');
  await expect(page.locator('.customer-workspace')).toBeVisible();
  const workspaceRequest = page.waitForRequest('**/src/CustomerAccess.tsx*');
  capabilitiesReady.resolve();
  await workspaceRequest;
  await page.clock.runFor(500);
  await expect(page.locator('.customer-workspace')).toBeVisible();
  workspaceReady.resolve();
  await expect(page.locator(`[data-entitlement-id="${entitlementId}"]`)).toBeVisible();
  await page.evaluate(() => {
    const channel = new BroadcastChannel('pamofi.session');
    channel.postMessage('signed_out'); channel.close();
  });
  await expect(page.getByText('Signed out in another tab. Account details have been cleared from this view.', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/#home$/);
  await expect(navigation(page).getByRole('button', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toBeVisible();
  await expect(page.locator('.customer-workspace')).toHaveCount(0);
  // The fixture deliberately still returns a valid session. A broadcast must
  // require explicit user navigation before any account is shown again.
  expect(state.signedIn).toBe(true);
  await page.clock.runFor(5000);
  await expect(page.locator('.customer-workspace')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toBeVisible();
  expect(state.sessionCreates).toBe(0); expect(state.mutations).toEqual([]);
});

test('the captive entry is lightweight and reaches voucher redemption without registration', async ({ page }, testInfo) => {
  const state = await fixture(page, { guest: true, queued: true });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/connect');
  await expect(page.getByRole('heading', { name: 'Connect to PasoFi' })).toBeVisible();
  await expect(page.locator('img[src*="pamofi-everyday-connection"]')).toHaveCount(0);
  expect(state.sessionCreates).toBe(0); await noOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('captive-390.png'), fullPage: true });
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  const voucher = await voucherField(page);
  for (const invalid of ['  ----  ', 'ABCD-EFGH 2345', 'ABCD-EFGH-2345-678O']) {
    await voucher.fill(invalid);
    await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
    await expect(voucher).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Enter the 16 characters on your voucher.', { exact: false })).toBeVisible();
    expect(state.sessionCreates).toBe(0);
    expect(state.redemptions).toBe(0);
  }
  await voucher.fill('test-acde 2345-6789');
  await expect(voucher).toHaveAttribute('aria-invalid', 'false');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('Voucher redeemed. Your bundle is ready;', { exact: false })).toBeVisible();
  await expect(page).toHaveURL(/#wifi$/);
  await expect(page.getByText('Connected', { exact: true })).toHaveCount(0); await noOverflow(page);
  await page.goto('/#usage');
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  await expect(page.getByText('Ready · time starts when you connect', { exact: true })).toBeVisible();
  expect(state.sessionCreates).toBe(1); expect(state.redemptions).toBe(1);
  await expect(page.getByText('Connected', { exact: true })).toHaveCount(0); await noOverflow(page);
});

test('dashboard shows bundle validity independently of a shorter pending connection grant', async ({ page }, testInfo) => {
  await page.clock.install(); await fixture(page, { pending: true });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/');
  await page.goto('/#usage');
  await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB');
  await expect(page.getByTestId('usage-bundle-time')).toContainText(/18h|18 h|18 hours/);
  await expect(page.getByText('Finish connecting', { exact: false })).toHaveCount(0);
  await noOverflow(page); await page.screenshot({ path: testInfo.outputPath('dashboard-pending-390.png'), fullPage: true });
  await page.goto('/#wifi');
  await expect(page.getByRole('status').filter({ hasText: 'Finish connecting' })).toBeVisible();
  await noOverflow(page);
});

test('offline dashboard retains its confirmed balance and visibly withdraws connection certainty', async ({ page, context }) => {
  await fixture(page, { pending: true }); await page.goto('/');
  await page.goto('/#usage');
  await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB');
  await context.setOffline(true);
  await expect(page.getByText('Offline · showing the last confirmed balance', { exact: true })).toBeVisible();
  await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB');
  await page.goto('/#wifi');
  await expect(page.getByText('Checking your connection', { exact: true })).toBeVisible();
  await expect(page.getByText('Connected', { exact: true })).toHaveCount(0);
});

test('cash reference keeps the selected terms through a lost response, reload and cancellation', async ({ page }) => {
  await fixture(page);
  const requests: { key: string; body: unknown }[] = [];
  let cancelled = false;
  await page.route('**/api/receipt-pairings**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path.endsWith('/cancel')) { cancelled = true; return json(route, { status: 'cancelled' }); }
    if (req.method() === 'GET') return json(route, { status: cancelled ? 'cancelled' : 'pending' });
    const body = req.postDataJSON(); requests.push({ key: req.headers()['idempotency-key'], body });
    if (requests.length === 1) return route.abort();
    return json(route, { pairing: { id: pairingId, code: 'ABCD234567', expiresAt: new Date(Date.now() + 300000).toISOString(), status: 'pending', quote: { bundleId: body.bundleId, siteId: null, siteName: null, priceMinor: 100, currency: 'USD', byteLimit: '5000000000', validitySeconds: 604800 } }, replayed: true });
  });
  await page.goto('/#bundles'); await page.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent' }).click();
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText('We could not get your code. Do not pay yet. Check your connection and try again.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Cash bundle')).toBeDisabled();
  await page.reload();
  await expect(page.getByText('ABCD234567', { exact: true })).toBeVisible();
  expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]); expect(requests[0].body).toEqual({ bundleId: 'flex' });
  // The code card names the bundle by its terms, never by an internal plan code.
  await expect(page.locator('.pairing-card')).toContainText('$1.00'); await expect(page.locator('.pairing-card')).toContainText('5 GB · 7 days');
  await expect(page.locator('.pairing-card')).not.toContainText('FLEX');
  await expect(page.locator('.pairing-card')).not.toContainText('Kuwadzana');
  await page.getByRole('button', { name: 'Cancel this code' }).click();
  await expect(page.getByLabel('Cash bundle')).toBeEnabled();
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':receipt-pairing')))).toEqual([]);
});

for (const fault of ['one failed bundle read', 'a lasting fault and a read-only retry'] as const) test(`confirmed voucher redemption survives ${fault}`, async ({ page }) => {
  const state = await fixture(page, { guest: true });
  let failing = true;
  await page.route('**/api/access', async route => {
    if (state.redemptions && failing) {
      failing = fault !== 'one failed bundle read';
      return json(route, { error: 'service_unavailable' }, 503);
    }
    return route.fallback();
  });
  await page.goto('/#voucher');
  await (await voucherField(page)).fill('TESTACDE23456789');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('Voucher redeemed. Your bundle is ready;', { exact: false })).toBeVisible();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Usage', exact: true }).click();
  // After one failure the list is read again by itself, because the balance already counts the bundle.
  if (fault !== 'one failed bundle read') {
    await expect(page.getByText('Your bundle list could not be refreshed.', { exact: false })).toBeVisible();
    failing = false; await page.getByRole('button', { name: 'Refresh bundles', exact: true }).click();
  }
  await expect(page.getByText('Ready · time starts when you connect', { exact: true })).toBeVisible();
  await expect(page.getByText('Your bundle list could not be refreshed.', { exact: false })).toHaveCount(0);
  expect(state.redemptions).toBe(1);
});

test('a cancelled cash reference cannot overwrite a replacement when its status arrives late', async ({ page }) => {
  await fixture(page);
  let oldPoll: Route | undefined;
  let created = 0;
  const replacement = 'ffffffff-ffff-4fff-8fff-fffffffffffe';
  await page.route('**/api/receipt-pairings**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/cancel')) return json(route, { status: 'cancelled' });
    if (path.endsWith(pairingId)) { oldPoll = route; return; }
    if (path.endsWith(replacement)) return json(route, { status: 'pending' });
    created++;
    return json(route, { pairing: { id: created === 1 ? pairingId : replacement, code: created === 1 ? 'ABCD234567' : 'JKLM234567', expiresAt: new Date(Date.now() + 300000).toISOString() } }, 201);
  });
  await page.goto('/#receipt?bundle=flex');
  const create = page.getByRole('button', { name: 'Get a code for the agent' });
  await create.click();
  await expect.poll(() => !!oldPoll).toBe(true);
  await page.getByRole('button', { name: 'Cancel this code' }).click();
  await expect(page.getByText('Your code was cancelled. You can choose another bundle.', { exact: true })).toBeVisible();
  // Nobody can read out a code that no longer works.
  await expect(page.locator('.pairing-card')).toHaveCount(0); await expect(page.getByText('ABCD234567', { exact: true })).toHaveCount(0);
  await create.click();
  await expect(page.getByText('JKLM234567', { exact: true })).toBeVisible();
  const delivered = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(pairingId));
  await json(oldPoll!, { status: 'cancelled' });
  await (await delivered).finished();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByText(/Waiting for the agent/)).toBeVisible();
  await expect(page.getByLabel('Cash bundle')).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.endsWith(':receipt-pairing')))).toBe(true);
  expect(created).toBe(2);
});

test('a first visit to Account keeps the loading screen steady while its styles arrive', async ({ page }) => {
  await fixture(page);
  // Hold the customer chunk back so the placeholder is drawn before its styles exist.
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/src\/CustomerAccess\.tsx/, async route => { await held; await route.continue(); });
  await page.goto('/#home');
  await expect(navigation(page).getByRole('button', { name: 'Account', exact: true })).toBeVisible();
  await page.evaluate(() => {
    const shifts: number[] = [];
    (window as unknown as { __shifts: number[] }).__shifts = shifts;
    new PerformanceObserver(list => { for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!entry.hadRecentInput) shifts.push(entry.value); }).observe({ type: 'layout-shift' });
  });
  await navigation(page).getByRole('button', { name: 'Account', exact: true }).click();
  const placeholder = page.locator('section.customer-workspace[aria-busy="true"]');
  await expect(placeholder).toBeVisible();
  const before = await placeholder.boundingBox();
  const viewport = page.viewportSize()!;
  expect(before!.y + before!.height).toBeGreaterThanOrEqual(viewport.height - 1);
  release();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  const after = await page.locator('section.customer-workspace').first().boundingBox();
  expect(Math.abs(after!.y - before!.y)).toBeLessThanOrEqual(1);
  const total = await page.evaluate(() => (window as unknown as { __shifts: number[] }).__shifts.reduce((sum, value) => sum + value, 0));
  expect(total).toBeLessThan(0.05);
});
