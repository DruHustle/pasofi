import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Route } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';

// The real captive build, served from an isolated loopback preview. Every API,
// map tile and Stripe reply is synthetic; no test reaches an outside host.
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const capabilities = { demo: false, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: false,
  staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
const online = 'Works once you’re online';
let outDir: string, server: PreviewServer, origin: string;

test.beforeAll(async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  outDir = await mkdtemp(join(tmpdir(), 'pasofi-captive-launch-'));
  const previous = process.env.VITE_PASOFI_HOTSPOT_PORTAL;
  process.env.VITE_PASOFI_HOTSPOT_PORTAL = '1';
  try { await build({ root, logLevel: 'error', build: { outDir } }); }
  finally {
    if (previous === undefined) delete process.env.VITE_PASOFI_HOTSPOT_PORTAL;
    else process.env.VITE_PASOFI_HOTSPOT_PORTAL = previous;
  }
  server = await preview({ root, configFile: false, logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const address = server.httpServer.address();
  if (!address || typeof address === 'string') throw Error('Expected isolated loopback preview');
  origin = 'http://127.0.0.1:' + address.port;
});
test.afterAll(async () => {
  await server?.close();
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

// A handler returns a reply promise for paths it answers, or nothing to use the defaults.
type Handler = (route: Route, path: string) => Promise<void> | undefined;
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
async function portal(page: Page, { signedIn = false, handle }: { signedIn?: boolean; handle?: Handler } = {}) {
  const calls = { orders: 0 };
  await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X7sAAAAASUVORK5CYII=', 'base64') }));
  await page.route(url => url.origin === origin && url.pathname.startsWith('/portal-api/'), async route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace(/^\/portal-api\//, '/api/');
    const answered = handle?.(route, path);
    if (answered) return answered;
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/session') return signedIn ? json(route, { customerId }) : json(route, { error: 'not_authenticated' }, 401);
    if (path === '/api/onesa/availability') return json(route, { origin: 'https://pasofi.example.invalid' });
    if (path === '/api/bundles') return json(route, { candidate: false, products: [{ id: 'flex', price_minor: 500, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
    if (path === '/api/help' || path === '/api/help/chat/availability') return json(route, path === '/api/help' ? { articles: [] } : { available: false });
    if (path === '/api/sites') return json(route, { sites: [{ id: siteId, name: 'Synthetic payment site' }], purchaseContext: purchaseContext([{ id: siteId, name: 'Synthetic payment site' }]) });
    if (path === '/api/network/session') return json(route, { customerId, session: null, purchaseContext: purchaseContext([{ id: siteId, name: 'Synthetic payment site' }]) });
    if (path === '/api/usage') return json(route, usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/customer/invoices') return json(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === '/api/recovery/status') return json(route, { configured: false });
    if (path === '/api/payments/methods') return json(route, { enabled: true, mode: 'sandbox', simulation: true, methods: [{ code: 'STRIPE_CARD', name: 'Card or mobile wallet', currency: 'USD', minMinor: 50, maxMinor: 99999999 }] });
    if (path === '/api/orders' && request.method() === 'POST') { calls.orders++; return json(route, { error: 'unexpected_order' }, 500); }
    return json(route, { error: 'not_found' }, 404);
  });
  return calls;
}
const availabilityAnswered = (page: Page) => page.waitForResponse(response => response.url().endsWith('/portal-api/onesa/availability'));
async function expectNoSignInBox(page: Page) {
  // Let the page apply the availability answer before checking that nothing appeared.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 150))));
  await expect(page.getByText('Sign-in unavailable', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry sign-in', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
  await expect(page.locator('.pf-onesa-sign-in')).toHaveCount(0);
}

for (const failure of ['not set up', 'unreachable'] as const) test(`the welcome screen leaves out sign-in when it is ${failure}`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await portal(page, { handle: (route, path) => failure === 'unreachable' && path === '/api/onesa/availability' ? route.abort('failed') : undefined });
  const answered = failure === 'not set up' ? availabilityAnswered(page) : page.waitForEvent('requestfailed', request => request.url().endsWith('/portal-api/onesa/availability'));
  await page.goto(origin + '/connect');
  await answered;
  await expect(page.getByRole('heading', { name: 'Connect to PasoFi', exact: true })).toBeVisible();
  await expectNoSignInBox(page);
  // Guest paths stay, and nothing else asks for account details.
  const actions = page.getByRole('region', { name: 'Quick actions' });
  await expect(actions.getByRole('button', { name: 'Redeem voucher', exact: true })).toBeEnabled();
  await expect(actions.getByRole('button')).toHaveText(['Connect to Wi-Fi', 'Redeem voucher']);
  await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /recover/i })).toHaveCount(0);
});

for (const [screen, title] of [['account', 'Your account'], ['history', 'History'], ['wifi', 'Connect to Wi-Fi']]) test(`the ${screen} screen has no dead sign-in box on the hotspot, and vouchers stay one tap away`, async ({ page }) => {
  await portal(page);
  const answered = availabilityAnswered(page);
  await page.goto(origin + '/connect#' + screen);
  await answered;
  await expect(page.getByRole('main').getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(page.getByRole('main').getByRole('status')).toHaveCount(0);
  await expectNoSignInBox(page);
  await expect(page.getByRole('button', { name: 'Forgot password?', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /recover/i })).toHaveCount(0);
  // Account still leads somewhere for a visitor who cannot sign in here; nothing in it needs an account.
  const links = page.getByRole('navigation', { name: 'More from your account' });
  if (screen === 'account') await expect(links.getByRole('listitem')).toHaveText(['Help', 'Service terms', 'Privacy']);
  else await expect(links).toHaveCount(0);
  await expect(page.locator('.customer-profile-card')).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Voucher code' })).toBeVisible();
});

test('the voucher screen drops its account prompt when hotspot sign-in is unavailable', async ({ page }) => {
  await portal(page);
  const answered = availabilityAnswered(page);
  await page.goto(origin + '/connect#voucher');
  await answered;
  await expect(page.getByRole('textbox', { name: 'Voucher code' })).toBeVisible();
  await expectNoSignInBox(page);
  await expect(page.getByText('Want it on all your devices? Use an account before you redeem.', { exact: true })).toBeHidden();
});

test('the sign-in box still shows on the hotspot once it is available', async ({ page }) => {
  await portal(page, { handle: (route, path) => path === '/api/onesa/availability' ? json(route, { origin: 'https://pasofi.example.invalid', hotspotOrigin: origin }) : undefined });
  await page.goto(origin + '/connect');
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await page.goto(origin + '/connect#voucher');
  await expect(page.getByText('Want it on all your devices? Use an account before you redeem.', { exact: true })).toBeVisible();
  await expect(page.locator('.customer-voucher-account').getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('links to other sites open in place on the hotspot and say they need internet', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await portal(page, { signedIn: true, handle: (route, path) => path === '/api/recovery/status'
    ? json(route, { configured: true, authentication: 'onesa', closure: 'onesa-account', accountReference: 'PF-SYNTHETIC', version: 1 }) : undefined });

  await page.goto(origin + '/connect#help');
  const chat = page.getByRole('link', { name: `Chat on WhatsApp · ${online}`, exact: true });
  await expect(chat).toHaveAttribute('href', 'https://wa.me/263715092221');
  await expect(chat).not.toHaveAttribute('target', /.*/);
  await expect(chat).toContainText(online);

  await page.goto(origin + '/connect#home');
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  const map = page.getByRole('dialog', { name: 'Hotspot locations' }).getByRole('region', { name: 'Hotspot map' });
  await map.getByRole('button', { name: 'Kuwadzana', exact: true }).press('Enter');
  const details = map.locator('.pasofi-location-details');
  const directions = details.getByRole('link', { name: `Get Directions to Kuwadzana in Google Maps · ${online}`, exact: true });
  await expect(directions).toHaveAttribute('href', /^https:\/\/maps\.app\.goo\.gl\//);
  await expect(directions).not.toHaveAttribute('target', /.*/);
  await expect(directions).toContainText('Get Directions');
  const contact = details.getByRole('link', { name: `Contact Agent on WhatsApp · ${online}`, exact: true });
  await expect(contact).not.toHaveAttribute('target', /.*/);
  await expect(details.getByText(online, { exact: true })).toHaveCount(2);
  await page.screenshot({ path: test.info().outputPath('hotspot-location-links.png') });

  await page.goto(origin + '/connect#account');
  const closure = page.getByRole('link', { name: /^Delete account/ });
  await expect(closure).toHaveAttribute('href', 'https://account.onesa.eu/account/closure');
  await expect(closure).not.toHaveAttribute('target', /.*/);
  await expect(closure).toHaveText(`Delete account${online}`);

  await page.goto(origin + '/connect#terms');
  const complaint = page.locator('a[href="https://www.potraz.gov.zw/?page_id=987"]');
  await expect(complaint).not.toHaveAttribute('target', /.*/);
  await expect(complaint).toHaveText(`Submit a POTRAZ complaint${online}`);
});

test('card checkout on the hotspot explains it needs internet and creates no order', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const calls = await portal(page, { signedIn: true });
  await page.route('https://js.stripe.com/**', route => route.abort('failed'));
  await page.goto(origin + '/connect#checkout?bundle=flex');

  await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await expect(page.getByText('Card payment needs internet access. Pay during your free welcome time, switch to mobile data, or buy a voucher from a PasoFi agent. No order was created and nothing was charged.', { exact: true })).toBeVisible();
  expect(calls.orders).toBe(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('pamofi.operation:')))).toEqual([]);
});

test('Back from paying at the hotspot returns to the bundles, and from a voucher to the first page', async ({ page }) => {
  await portal(page, { handle: (route, path) => path === '/api/capabilities' ? json(route, { ...capabilities, receiptPairing: true, agentCashPairing: true, staffSales: true }) : undefined });
  await page.goto(origin + '/connect#bundles');
  for (const screen of ['Cash with an agent', 'Online payment']) {
    await page.getByRole('button', { name: /^Buy 5 GB for 7 days/ }).click();
    await page.getByRole('navigation', { name: 'Payment options' }).getByRole('button', { name: screen, exact: true }).click();
    const back = page.getByRole('button', { name: 'Back to bundles', exact: true });
    await expect(back).toHaveText('Bundles');
    await back.click();
    await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toBeVisible();
  }
  await page.goto(origin + '/connect');
  await page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Voucher code' })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Connect to PasoFi', exact: true })).toBeVisible();
});

test('the hotspot says how to bring a bundle that was bought elsewhere without an account', async ({ page }) => {
  await portal(page, { handle: (route, path) => path === '/api/onesa/availability' ? json(route, { origin: null, hotspotOrigin: origin, signup: true }) : undefined });
  await page.goto(origin + '/connect#wifi');
  const box = page.locator('.pf-onesa-sign-in');
  await expect(box.getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeEnabled();
  await expect(box.getByText('Bought on the website or in the app without an account? Turn on mobile data, open it there and sign up. Then turn mobile data off and sign in here.', { exact: true })).toBeVisible();
  await page.goto(origin + '/#account');
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await expect(page.getByText('Bought on the website or in the app', { exact: false })).toHaveCount(0);
});

test('the iPhone Wi-Fi window gives one way back to a bundle bought in Safari', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 568 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148' }), page = await context.newPage();
  await portal(page, { handle: (route, path) => path === '/api/onesa/availability' ? json(route, { origin: null, hotspotOrigin: origin, signup: true }) : undefined });
  await page.goto(origin + '/connect#wifi');
  await expect(page.getByRole('button', { name: 'Copy link for Safari', exact: true })).toBeVisible();
  await expect(page.locator('.pf-onesa-sign-in').getByText('Bought in the app without an account? Turn on mobile data, open it there and sign up. Then turn mobile data off and sign in here.', { exact: true })).toBeVisible();
  await expect(page.getByText('Bought on the website', { exact: false })).toHaveCount(0);
  await context.close();
});
