import { expect, test, type Page, type Route } from '@playwright/test';
import { usageCustomerId as customerId, usageSnapshot } from './usage-fixture';

// A new account works for seven days before its address is confirmed. The
// session names that address. Account reminds the customer with a card, Home with
// one line, and the screens for choosing, buying and connecting never. The hotspot's
// own site opens at Connect to Wi-Fi, so there that page has the line (hotspot-onesa.spec.ts).
const address = 'new.customer@example.com';
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body });
async function setup(page: Page, session: Record<string, unknown>, answers: { status: number; body: unknown }[] = []) {
  const sent: { body: unknown; url: string }[] = [], unexpected: string[] = [];
  await page.setViewportSize({ width: 360, height: 740 });
  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/session') return json(route, { customerId, ...session });
    if (path === '/api/bundles') return json(route, { candidate: false, products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/usage') return json(route, usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/network/sites') return json(route, { accessPoints: [] });
    if (path === '/api/payments/methods') return json(route, { enabled: true, methods: [] });
    if (path === '/api/recovery/status') return json(route, { configured: false, authentication: 'onesa', closure: 'in-app' });
    if (path === '/api/onesa/availability') return json(route, { origin: url.origin, signup: true });
    if (path === '/api/onesa/verification-email') {
      sent.push({ body: request.postDataJSON(), url: request.url() });
      const answer = answers.shift() ?? { status: 202, body: { accepted: true } };
      return json(route, answer.body, answer.status);
    }
    if (request.method() !== 'GET') unexpected.push(`${request.method()} ${path}`);
    return json(route, { error: 'not_found' }, 404);
  });
  return { sent, unexpected };
}
const line = (page: Page) => page.getByRole('complementary', { name: 'Confirm your email', exact: true });
const lineText = `Confirm your email within 7 days of signing up, or you cannot sign in any more. The link is in our email to ${address}.`;
const reminder = (page: Page) => page.getByRole('region', { name: 'Confirm your email', exact: true });

test('Account names the address to confirm and sends one new email', async ({ page }) => {
  const { sent, unexpected } = await setup(page, { guest: false, unconfirmedEmail: address });
  await page.goto('/#account');
  await expect(reminder(page)).toBeVisible();
  await expect(reminder(page).locator('p').first()).toHaveText(`We sent a link to ${address}. Open it within 7 days of signing up, or you cannot sign in any more.`);
  // The account works as before; the reminder asks for nothing first.
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await expect(page.getByText('Signed in', { exact: true })).toBeVisible();
  expect(sent).toEqual([]);
  const send = reminder(page).getByRole('button', { name: 'Send a new email', exact: true });
  await send.click();
  await expect(reminder(page).getByRole('status')).toHaveText('Sent. Look in your spam folder too.');
  // A pause stops repeated presses from sending a stream of emails.
  await expect(send).toBeDisabled();
  expect(sent.map(request => request.body)).toEqual([{ email: address }]);
  expect(sent[0].url).not.toContain('example.com');
  expect(unexpected).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // The address is never kept in this browser.
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain('example.com');
});

test('a new email that cannot be sent says so and can be tried again', async ({ page }) => {
  const { sent } = await setup(page, { guest: false, unconfirmedEmail: address }, [{ status: 503, body: { error: 'verification_resend_unavailable' } }, { status: 429, body: { error: 'rate_limited' } }]);
  await page.goto('/#account');
  const send = reminder(page).getByRole('button', { name: 'Send a new email', exact: true });
  await send.click();
  await expect(reminder(page).getByRole('status')).toHaveText('A new email could not be sent right now. Try again in a few minutes.');
  await expect(send).toBeEnabled();
  await send.click();
  await expect(reminder(page).getByRole('status')).toHaveText('Too many requests. Wait a few minutes, then try again.');
  await expect(send).toBeDisabled();
  expect(sent).toHaveLength(2);
});

// Many customers never open Account.
test('Home names the seven days in one line and can send a new email', async ({ page }, testInfo) => {
  const { sent, unexpected } = await setup(page, { guest: false, unconfirmedEmail: address });
  await page.goto('/#home');
  await expect(line(page).locator('p').first()).toHaveText(lineText);
  await expect(reminder(page)).toHaveCount(0);
  expect(sent).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await line(page).scrollIntoViewIfNeeded(); await page.screenshot({ path: testInfo.outputPath('home.png') });
  const send = line(page).getByRole('button', { name: 'Send a new email', exact: true });
  await send.click();
  await expect(line(page).getByRole('status')).toHaveText('Sent. Look in your spam folder too.');
  await expect(send).toBeDisabled();
  expect(sent.map(request => request.body)).toEqual([{ email: address }]);
  expect(unexpected).toEqual([]);
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain('example.com');
});

test('Connect to Wi-Fi is about connecting, and says nothing about the email', async ({ page }) => {
  await setup(page, { guest: false, unconfirmedEmail: address });
  await page.goto('/#wifi'); await expect(page.locator('.connection-state')).toBeVisible(); await page.waitForLoadState('networkidle');
  await expect(line(page)).toHaveCount(0); await expect(page.getByText(address, { exact: false })).toHaveCount(0);
});

test('Home keeps the line without asking for the session again, and loses it with the account', async ({ page }) => {
  await setup(page, { guest: false, unconfirmedEmail: address });
  let reads = 0, signedOut = false;
  await page.route('**/api/session*', route => { reads++; return signedOut ? json(route, { error: 'unauthorized' }, 401) : route.fallback(); });
  await page.goto('/#usage');
  await expect(page.getByRole('main').getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect(page.getByText('Checking your account…', { exact: false })).toHaveCount(0);
  await page.waitForLoadState('networkidle');
  const before = reads;
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
  await expect(line(page).locator('p').first()).toHaveText(lineText);
  expect(reads).toBe(before);
  // The next check finds no session: the address goes with it.
  signedOut = true;
  await page.getByRole('button', { name: /^Account/ }).first().click();
  await expect(line(page)).toHaveCount(0);
});

test('nothing about the email appears while choosing, buying or redeeming', async ({ page }) => {
  const { sent } = await setup(page, { guest: false, unconfirmedEmail: address });
  for (const [screen, heading] of [['bundles', 'Find your fit.'], ['voucher', 'Redeem a voucher'], ['checkout?bundle=flex', 'Checkout'], ['receipt?bundle=flex', 'Buy with an agent'], ['usage', 'Your usage']]) {
    await page.goto('about:blank'); await page.goto('/#' + screen);
    await expect(page.getByRole('main').getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(page.getByText('Checking your account…', { exact: false })).toHaveCount(0);
    await expect(page.getByText(/Confirm your email|new\.customer@example\.com/)).toHaveCount(0);
    // The last words before paying say what the bundle list says: every device, one at a time.
    if (heading === 'Checkout') await expect(page.locator('.customer-payment-card .summary-tile span')).toHaveText('5 GB · 7 days · Works on all your devices, one at a time');
  }
  expect(sent).toEqual([]);
});

for (const [who, session] of [
  ['a confirmed customer', { guest: false, email: 'customer@example.com' }],
  ['a guest', { guest: true, unconfirmedEmail: address }],
  ['an address that is not one', { guest: false, unconfirmedEmail: 'not an address' }],
] as const) test(`${who} sees no reminder in Account, on Home or on Connect to Wi-Fi`, async ({ page }) => {
  await setup(page, session);
  for (const screen of ['home', 'wifi']) {
    const checked = page.waitForResponse('**/api/session*');
    await page.goto('about:blank'); await page.goto('/#' + screen); await checked;
    await page.waitForLoadState('networkidle');
    await expect(line(page)).toHaveCount(0);
  }
  await page.goto('about:blank');
  await page.goto('/#account');
  await expect(page.getByRole('main').getByRole('button', { name: 'guest' in session && session.guest ? /^Sign (?:in|up)/ : 'Sign out', exact: true })).toBeVisible();
  await expect(reminder(page)).toHaveCount(0);
  await expect(page.getByText('not an address')).toHaveCount(0);
});
