import { expect, test, type Page, type Route } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot, usageCustomerId as customerId } from './usage-fixture';

// A customer who taps Buy goes straight to buying: no account notices first, and
// no refusal while the page is still asking what it can offer. All replies are synthetic.
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', site = { id: siteId, name: 'Synthetic payment site' };
const captiveSheet = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const capabilities = { demo: false, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true,
  staffSales: true, deliverySms: false, networkAccess: false, mobileCookies: false };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const refusal = /no online payment method|unavailable|could not|couldn’t|cannot|not enabled|paused/i;

async function shop(page: Page, { guest = false, delay = 0, dropOnce = [] as string[], status = 0, only = '' } = {}) {
  const calls: string[] = [], dropped = new Set<string>();
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    calls.push(`${request.method()} ${path}`);
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (status && path === only) return json(route, { error: 'synthetic_failure' }, status);
    if (dropOnce.includes(path) && !dropped.has(path)) { dropped.add(path); return route.abort('connectionreset'); }
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/session') return guest ? json(route, { customerId, guest: true }) : json(route, { error: 'not_authenticated' }, 401);
    if (path === '/api/bundles') return json(route, { candidate: false, products: [{ id: 'flex', price_minor: 500, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/onesa/availability') return json(route, { origin: new URL(request.url()).origin });
    if (path === '/api/sites') return json(route, { sites: [site], purchaseContext: purchaseContext([site]) });
    if (path === '/api/network/session') return json(route, { customerId, session: null, purchaseContext: purchaseContext([site]) });
    if (path === '/api/payments/methods') return json(route, { enabled: true, mode: 'sandbox', simulation: true, methods: [{ code: 'STRIPE_CARD', name: 'Card', currency: 'USD', minMinor: 50, maxMinor: 99999999 }] });
    if (path === '/api/usage') return json(route, usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/recovery/status') return json(route, { configured: false });
    if (path === '/api/vouchers/redeem') return json(route, { entitlementId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', replayed: false });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.route('https://js.stripe.com/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
  // Record every notice the page ever renders, even one that is replaced before the next frame.
  await page.addInitScript(() => {
    const seen = new Set<string>(); (window as unknown as { seenNotices: () => string[] }).seenNotices = () => [...seen];
    new MutationObserver(() => {
      for (const node of document.querySelectorAll('.notice,.feedback,[role=status],[role=alert]')) { const text = node.textContent?.replace(/\s+/g, ' ').trim(); if (text) seen.add(text); }
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  return calls;
}
const seen = (page: Page) => page.evaluate(() => (window as unknown as { seenNotices: () => string[] }).seenNotices());
const refusals = async (page: Page) => (await seen(page)).filter(text => refusal.test(text));
const payReady = (page: Page) => expect(page.getByRole('button', { name: 'Continue to pay $5.00', exact: true })).toBeEnabled({ timeout: 15_000 });

for (const guest of [false, true]) test(`a ${guest ? 'returning guest' : 'new customer'} goes from Buy to paying without a refusal on a slow connection`, async ({ page }) => {
  await shop(page, { guest, delay: 250 });
  await page.goto('/#bundles');
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Get a code for the agent', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Online payment', exact: true }).click();
  await payReady(page);
  expect(await refusals(page)).toEqual([]);
});

test('buying and redeeming in the Wi-Fi sign-in window start without account notices', async ({ browser }) => {
  const context = await browser.newContext({ userAgent: captiveSheet, viewport: { width: 390, height: 844 } }), page = await context.newPage();
  await shop(page);
  for (const [address, ready] of [['/#receipt?bundle=flex', 'Get a code for the agent'], ['/#checkout?bundle=flex', 'Continue to pay $5.00'], ['/#voucher', 'Redeem voucher']]) {
    await page.goto('about:blank'); await page.goto(address);
    const action = page.getByRole('button', { name: ready, exact: true });
    await expect(action).toBeEnabled();
    await expect(page.getByText('You can buy without signing in.', { exact: false })).toHaveCount(0);
    await expect(page.getByText('Keep your bundle when this window closes.', { exact: false })).toHaveCount(0);
    await expect(page.locator('.customer-workspace .notice')).toHaveCount(0);
    // Reachable on the first screen, above the bottom navigation.
    const box = (await action.boundingBox())!, bar = (await page.getByRole('navigation', { name: 'Main navigation' }).boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
  }
  // A customer who already has an account signs in from Account; nothing else is asked there.
  await page.goto('/#account');
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await expect(page.getByRole('link', { name: 'Sign up', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Forgot password?', exact: true })).toBeEnabled();
  await expect(page.getByText(/recover|account reference/i)).toHaveCount(0);
  await context.close();
});

test('a guest in the Wi-Fi sign-in window is told to save the bundle once it exists', async ({ browser }) => {
  const context = await browser.newContext({ userAgent: captiveSheet, viewport: { width: 390, height: 844 } }), page = await context.newPage();
  await shop(page, { guest: true });
  const starts: unknown[] = [];
  await page.route('**/api/onesa/start', route => {
    starts.push(route.request().postDataJSON());
    return json(route, { authorizationUrl: 'https://auth.example.invalid/authorize?state=' + 'w'.repeat(43) });
  });
  await page.route('https://auth.example.invalid/**', route => route.fulfill({ body: 'Synthetic sign-in page' }));
  await page.goto('/#voucher');
  await page.getByLabel('Voucher code', { exact: true }).fill('ABCD-EFGH-JKLM-NPQR');
  const reminder = page.locator('.customer-recovery-reminder');
  await expect(reminder).toHaveCount(0);
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(reminder.getByText('Keep your bundle if this window closes.', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/#usage$/);
  // Signing in is the one way to save it, and it takes the bundle along.
  await expect(reminder.getByRole('button')).toHaveText(['Sign in']);
  await reminder.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  expect(starts).toEqual([{ returnTo: '/#usage', claimGuest: true }]);
  await context.close();
});

for (const path of ['/api/capabilities', '/api/bundles', '/api/sites', '/api/payments/methods']) test(`one dropped ${path} request does not show the buyer an error`, async ({ page }) => {
  const calls = await shop(page, { dropOnce: [path] });
  await page.goto('/#checkout?bundle=flex');
  await payReady(page);
  expect(await refusals(page)).toEqual([]);
  expect(calls.filter(call => call === `GET ${path}`).length).toBeGreaterThan(1);
});

test('a lasting fault is still shown, and a clear answer is not asked for again', async ({ page }) => {
  const calls = await shop(page, { only: '/api/payments/methods', status: 503 });
  await page.goto('/#checkout?bundle=flex');
  await expect(page.getByText('Payment methods could not be loaded.', { exact: true })).toBeVisible({ timeout: 10_000 });
  expect(calls.filter(call => call.endsWith('/api/payments/methods'))).toHaveLength(3);
  await page.unroute('**/api/**');
  const refused = await shop(page, { only: '/api/payments/methods', status: 409 });
  await page.getByRole('button', { name: 'Retry payment methods', exact: true }).click();
  await expect(page.getByText('Payment methods could not be loaded.', { exact: true })).toBeVisible();
  expect(refused.filter(call => call.endsWith('/api/payments/methods'))).toHaveLength(1);
});
