import { expect, test, type Page, type Route } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot, usageCustomerId as customerId } from './usage-fixture';
import { voucherField } from './voucher-field';

// A customer who taps Buy goes straight to buying: no account notices first, and
// no refusal while the page is still asking what it can offer. All replies are synthetic.
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', site = { id: siteId, name: 'Synthetic payment site' };
const captiveSheet = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const capabilities = { demo: false, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true,
  staffSales: true, deliverySms: false, networkAccess: false, mobileCookies: false };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const refusal = /no online payment method|unavailable|could not|couldn’t|cannot|not enabled|paused/i;

async function shop(page: Page, { guest = false, connects = false, invoices = false, delay = 0, dropOnce = [] as string[], status = 0, only = '', account = 'sign-in' as 'sign-up' | 'sign-in' | 'unavailable' } = {}) {
  const calls: string[] = [], dropped = new Set<string>();
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    calls.push(`${request.method()} ${path}`);
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (status && path === only) return json(route, { error: 'synthetic_failure' }, status);
    if (dropOnce.includes(path) && !dropped.has(path)) { dropped.add(path); return route.abort('connectionreset'); }
    if (path === '/api/capabilities') return json(route, { ...capabilities, networkAccess: connects, invoices });
    if (path === '/api/session') return guest ? json(route, { customerId, guest: true }) : json(route, { error: 'not_authenticated' }, 401);
    if (path === '/api/bundles') return json(route, { candidate: false, products: [{ id: 'flex', price_minor: 500, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/onesa/availability') return json(route, { origin: account === 'unavailable' ? null : new URL(request.url()).origin, ...(account === 'sign-up' ? { signup: true } : {}) });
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
  // The sign-in window of an iPhone has no camera for a page; this browser has one.
  await page.addInitScript(() => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined }));
  await shop(page);
  for (const [address, ready] of [['/#receipt?bundle=flex', 'Get a code for the agent'], ['/#checkout?bundle=flex', 'Continue to pay $5.00'], ['/#voucher', 'Redeem voucher']]) {
    await page.goto('about:blank'); await page.goto(address);
    const action = page.getByRole('button', { name: ready, exact: true });
    await expect(action).toBeEnabled();
    await expect(page.getByText('You can buy without signing in.', { exact: false })).toHaveCount(0);
    await expect(page.getByText(/Keep your bundle/)).toHaveCount(0);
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

// The reminder offers what the service offers: Sign up, else Sign in, else nothing at all.
for (const account of ['sign-up', 'sign-in', 'unavailable'] as const) test(`a guest in the Wi-Fi sign-in window ${account === 'unavailable' ? 'sees no reminder' : 'is told to save the bundle once it exists'} (${account})`, async ({ browser }) => {
  const context = await browser.newContext({ userAgent: captiveSheet, viewport: { width: 390, height: 844 } }), page = await context.newPage();
  const calls = await shop(page, { guest: true, account });
  const starts: unknown[] = [];
  await page.route('**/api/onesa/start', route => {
    starts.push(route.request().postDataJSON());
    if (starts.length === 1) return json(route, { error: 'unavailable' }, 503);
    return json(route, { authorizationUrl: 'https://auth.example.invalid/authorize?state=' + 'w'.repeat(43) });
  });
  await page.route('https://auth.example.invalid/**', route => route.fulfill({ body: 'Synthetic sign-in page' }));
  await page.goto('/#voucher');
  await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR');
  await expect(page.getByText('The bundle is saved on this device and starts when you first connect.', { exact: false })).toBeVisible();
  const reminder = page.locator('.customer-recovery-reminder'), asked = () => calls.filter(call => call === 'GET /api/onesa/availability').length;
  await expect(reminder).toHaveCount(0);
  const before = asked();
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page).toHaveURL(/\/#usage$/);
  const balance = page.getByTestId('live-usage');
  await expect(balance).toBeVisible();
  if (account === 'unavailable') {
    // The reminder asked whether an account can be opened, and then stayed away.
    await expect.poll(asked).toBeGreaterThan(before);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 150))));
    await expect(reminder).toHaveCount(0);
    await expect(page.getByText('Sign-in unavailable', { exact: true })).toHaveCount(0);
    expect((await seen(page)).filter(text => /Keep your bundle/.test(text))).toEqual([]);
    await context.close();
    return;
  }
  await expect(reminder.getByText('Keep your bundle if this window closes.', { exact: true })).toBeVisible();
  // It comes straight after the balance it is about.
  expect(await balance.evaluate(element => element.nextElementSibling?.classList.contains('customer-recovery-reminder'))).toBe(true);
  // One button saves it, and it takes the bundle along. A failed start says so in place.
  const name = account === 'sign-up' ? 'Sign up' : 'Sign in', save = reminder.getByRole('button', { name, exact: true });
  await expect(reminder.getByRole('button')).toHaveText([name]);
  await save.click();
  await expect(reminder.getByRole('alert')).toHaveText(`${account === 'sign-up' ? 'Sign-up' : 'Sign-in'} is temporarily unavailable. Please try again.`);
  await save.click();
  await expect(page).toHaveURL(/^https:\/\/auth\.example\.invalid\/authorize/);
  const kept = { returnTo: '/#usage', claimGuest: true, ...(account === 'sign-up' ? { signup: true } : {}) };
  expect(starts).toEqual([kept, kept]);
  await context.close();
});

// The hotspot's own window does not know this bundle, and only a new account can take it along.
for (const known of [false, true]) test(`on the website the reminder is about the hotspot, and it follows the customer (${known ? 'an account is known here' : 'nobody has signed in here'})`, async ({ page }) => {
  await shop(page, { guest: true, account: 'sign-up' });
  if (known) await page.addInitScript(() => localStorage.setItem('pasofi.accountKnown', '1'));
  await page.goto('/#voucher');
  await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  const reminder = page.locator('.customer-recovery-reminder');
  await expect(reminder.getByText(known ? 'This bundle works only here, where you bought it. Next time, sign in before you buy.'
    : 'Sign up now, so this bundle also works at the hotspot when your free minutes are over.', { exact: true })).toBeVisible();
  // Another person on the same phone can still open an account, without being pushed to.
  await expect(reminder.getByRole('button', { name: 'Sign up', exact: true })).toHaveClass(known ? 'text-button' : 'secondary');
  // Once where bundles are bought and redeemed, but not on Account or History, which have their own way in.
  await page.goto('/#voucher');
  await expect(page).toHaveURL(/\/#voucher$/);
  await expect(reminder).toHaveCount(1);
  await expect(reminder.getByRole('button')).toHaveText(['Sign up']);
  for (const screen of ['Account', 'History']) {
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: screen, exact: true }).click();
    await expect(page.getByRole('main').getByRole('button', { name: 'Sign up or sign in', exact: true })).toHaveCount(1);
    await expect(reminder).toHaveCount(0);
  }
});

test('after redeeming, connecting comes first and the reminder is right under it', async ({ page }) => {
  await shop(page, { guest: true, account: 'sign-up', connects: true });
  await page.goto('/#voucher');
  await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page).toHaveURL(/#wifi$/);
  const reminder = page.locator('.customer-recovery-reminder');
  await expect(reminder).toHaveCount(1);
  expect(await reminder.evaluate(element => element.previousElementSibling?.classList.contains('customer-detail-grid') && element.previousElementSibling.textContent?.includes('Connection'))).toBe(true);
});

for (const known of [false, true]) test(`checkout promises only what a purchase without an account gets (${known ? 'an account is known here' : 'nobody has signed in here'})`, async ({ page }) => {
  await shop(page, { guest: true, invoices: true });
  if (known) await page.addInitScript(() => localStorage.setItem('pasofi.accountKnown', '1'));
  await page.goto('/#checkout?bundle=flex');
  await payReady(page);
  await expect(page.locator('.customer-payment-card .summary-tile span')).toHaveText(`5 GB · 7 days · Works on this device. ${known ? 'Sign in first' : 'Sign up'} to use it on all your devices.`);
  await expect(page.getByText('Download your invoice after paying.', { exact: true })).toBeVisible();
  await expect(page.getByText(/History/).and(page.locator('.customer-payment-card *'))).toHaveCount(0);
});

for (const [width, height] of [[360, 640], [375, 667], [390, 844], [1280, 900]]) test(`the button for a cash code is on the first screen at ${width} × ${height}, and the bundle is described once`, async ({ page }) => {
  await shop(page); await page.setViewportSize({ width, height });
  await page.goto('/#bundles');
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days from an agent', exact: true }).click();
  const code = page.getByRole('button', { name: 'Get a code for the agent', exact: true });
  await expect(code).toBeEnabled();
  const box = (await code.boundingBox())!;
  const bar = page.getByRole('navigation', { name: 'Main navigation' });
  expect(box.y + box.height).toBeLessThanOrEqual(width < 760 ? (await bar.boundingBox())!.y : height);
  await expect(page.getByRole('combobox', { name: 'Cash bundle' })).toHaveValue('flex');
  // On a phone the chosen entry already says it all; the wide page keeps its summary.
  await expect(page.locator('.customer-order-summary')).toBeVisible({ visible: width > 760 });
  await expect(page.locator('.customer-order-summary')).toContainText('$5.00');
  await expect(page.getByText('Your bundle time starts when you first connect.', { exact: true })).toHaveCount(1);
  expect(await code.evaluate(button => button.nextElementSibling?.textContent)).toBe('Your bundle time starts when you first connect.');
  // The steps are written once.
  await page.getByText('How paying with cash works', { exact: true }).click();
  await expect(page.locator('.customer-how .customer-steps li')).toHaveCount(3);
  await expect(page.locator('.customer-how > p')).toHaveCount(0);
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
