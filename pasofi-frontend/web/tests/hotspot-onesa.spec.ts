import { expect, test, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, preview, type PreviewServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const captive = 'https://hotspot.pasofi.example.invalid';
const canonical = 'https://pasofi.example.invalid';
const state = 'h'.repeat(43);
const authorize = 'https://auth.onesa.eu/authorize?state=' + state;
const signInCheck = 'https://auth.onesa.eu/test';
const customerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true,
  receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
let outDir: string;
let server: PreviewServer;
let fixture: string;

test.beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), 'pasofi-hotspot-web-'));
  const previous = process.env.VITE_PASOFI_HOTSPOT_PORTAL;
  process.env.VITE_PASOFI_HOTSPOT_PORTAL = '1';
  try { await build({ root, logLevel: 'error', build: { outDir } }); }
  finally {
    if (previous === undefined) delete process.env.VITE_PASOFI_HOTSPOT_PORTAL;
    else process.env.VITE_PASOFI_HOTSPOT_PORTAL = previous;
  }
  server = await preview({ root, configFile: false, logLevel: 'error', build: { outDir },
    preview: { host: '127.0.0.1', port: 0 } });
  const address = server.httpServer.address();
  if (!address || typeof address === 'string') throw Error('Expected isolated loopback preview');
  fixture = 'http://127.0.0.1:' + address.port;
});

test.afterAll(async () => {
  await server?.close();
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

test('dedicated Connect signs in directly from every entry and returns to the same screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'onLine', { get: () => false }));
  let enabled = false;
  let signupEnabled = false;
  let completed = false;
  const returns: string[] = [];
  const signupRequests: boolean[] = [];
  await page.route(captive + '/**', async route => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/portal-api/onesa/availability':
        return route.fulfill({ json: { origin: canonical, ...(enabled ? { hotspotOrigin: captive } : {}), ...(signupEnabled ? { signup: true } : {}) } });
      case '/portal-api/onesa/start':
        expect(route.request().method()).toBe('POST');
        returns.push(route.request().postDataJSON().returnTo);
        signupRequests.push(route.request().postDataJSON().signup === true);
        return route.fulfill({ json: { authorizationUrl: authorize } });
      case '/portal-api/onesa/complete':
        expect(route.request().postDataJSON()).toEqual({ code: 'isolated-code', state });
        completed = true;
        return route.fulfill({ json: { authenticated: true, customerId, returnTo: returns.at(-1) } });
      case '/portal-api/session':
        return completed ? route.fulfill({ json: { customerId } }) : route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
      case '/portal-api/capabilities': return route.fulfill({ json: capabilities });
      case '/portal-api/bundles': return route.fulfill({ json: { candidate: false, products: [
        { id: 'day', label: 'Day pass', price_minor: 100, currency: 'USD', byte_limit: '1000000000', validity_seconds: 86400 },
      ] } });
      case '/portal-api/help': return route.fulfill({ json: { articles: [] } });
      case '/onesa-callback.html':
        return route.fulfill({ response: await page.request.get(fixture + '/hotspot-onesa-callback.html') });
      default:
        if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/portal-api/'))
          return route.fulfill({ status: 404, json: { error: 'not_found' } });
        return route.fulfill({ response: await page.request.get(fixture + url.pathname) });
    }
  });
  await page.route(url => url.origin === 'https://auth.onesa.eu' && url.pathname === '/authorize', route => route.fulfill({ contentType: 'text/html',
    body: '<a href="' + captive + '/onesa-callback.html?code=isolated-code&amp;state=' + state + '">Continue fixture sign-in</a>' }));
  await page.route(signInCheck, route => route.fulfill({ json: {} }));
  let accountVisits = 0;
  await page.route(url => url.hostname === 'account.onesa.eu', route => { accountVisits++; return route.abort(); });

  // Without the captive callback the sign-in box is left out; guest choices stay.
  const unavailable = page.waitForResponse(response => response.url().endsWith('/portal-api/onesa/availability'));
  await page.goto(captive + '/connect');
  await unavailable;
  await expect(page.getByRole('heading', { name: 'Connect to PasoFi' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'View bundles' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry sign-in' })).toHaveCount(0);
  await expect(page.getByText('Sign-in unavailable')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
  expect(returns).toEqual([]);
  enabled = true;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Connect to PasoFi' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign up' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign up', exact: true })).toHaveCount(0);
  await expect(page.getByText(/New to PasoFi/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'View bundles' })).toBeVisible();
  await expect(page.getByText('You appear to be offline.', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(authorize);
  expect(returns).toEqual(['/connect']);
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/connect');
  expect(completed).toBe(true);

  completed = false;
  await page.goto(captive + '/connect#bundles');
  await expect(page.getByRole('heading', { name: 'Find your fit.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByText('You appear to be offline.', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(authorize);
  expect(returns).toEqual(['/connect', '/connect#bundles']);
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/connect#bundles');
  expect(completed).toBe(true);

  completed = false;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(captive + '/connect');
  await page.getByRole('region', { name: 'Have a voucher?' }).getByRole('button', { name: 'Redeem voucher' }).click();
  await expect(page).toHaveURL(captive + '/connect#voucher');
  await expect(page.getByRole('textbox', { name: 'Voucher code' })).toBeVisible();
  // The voucher form comes first; signing in is optional and stays beside it.
  const field = await page.getByRole('textbox', { name: 'Voucher code' }).boundingBox();
  const voucherSignIn = page.getByRole('button', { name: 'Sign in', exact: true });
  expect((await voucherSignIn.boundingBox())!.y).toBeGreaterThan(field!.y);
  await voucherSignIn.click();
  await expect(page).toHaveURL(authorize);
  expect(returns).toEqual(['/connect', '/connect#bundles', '/connect#voucher']);
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/connect#voucher');
  expect(completed).toBe(true);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL(captive + '/connect');

  completed = false;
  await page.goto(captive + '/onesa-callback.html?error=access_denied&state=' + state);
  await expect(page.getByRole('heading', { name: 'Check your PasoFi access' })).toBeVisible();
  await expect(page).toHaveURL(captive + '/onesa-callback.html');
  await page.getByRole('link', { name: 'Return to PasoFi Wi-Fi' }).click();
  await page.getByRole('button', { name: 'Sign in with a different account' }).click();
  await expect(page).toHaveURL(authorize + '&prompt=login');
  expect(returns.at(-1)).toBe('/connect');
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/connect');
  expect(completed).toBe(true);
  expect(signupRequests.every(value => !value)).toBe(true);
  completed = false;
  signupEnabled = true;
  await page.goto(captive + '/connect#bundles');
  await expect(page.getByRole('heading', { name: 'Find your fit.' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign up' })).toHaveCount(0);
  await expect(page.getByText('New to PasoFi? Sign up.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Sign up', exact: true }).click();
  await expect(page).toHaveURL(authorize);
  expect(signupRequests.at(-1)).toBe(true);
  expect(returns.at(-1)).toBe('/connect#bundles');
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/connect#bundles');
  expect(completed).toBe(true);
  expect(accountVisits).toBe(0);
  // Static assets may still be in flight through the fixture route.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// The captive portal keeps the same promise as the website: what a guest bought is
// kept, two accounts are never merged, and the customer stays on the portal.
test('a guest on the Wi-Fi portal opens an existing account only when no bundle is left behind', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const guestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const starts: Record<string, unknown>[] = [], completions: Record<string, unknown>[] = [];
  let signedIn = false, startBy = Date.now() + 86400_000;
  await page.route(captive + '/**', async route => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/portal-api/onesa/availability': return route.fulfill({ json: { origin: canonical, hotspotOrigin: captive, signup: true } });
      case '/portal-api/onesa/start':
        starts.push(route.request().postDataJSON());
        return route.fulfill({ json: { authorizationUrl: authorize } });
      case '/portal-api/onesa/complete': {
        const body = route.request().postDataJSON();
        completions.push(body);
        if (starts.at(-1)!.claimGuest === true && body.openExisting !== true) return route.fulfill({ status: 409, json: { error: 'guest_transfer_requires_review' } });
        signedIn = true;
        return route.fulfill({ json: { authenticated: true, customerId, returnTo: '/connect' } });
      }
      case '/portal-api/session': return route.fulfill({ json: { customerId: signedIn ? customerId : guestId, guest: !signedIn } });
      case '/portal-api/access': return route.fulfill({ json: { customerId: guestId, entitlements: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', bundle_id: 'day', byte_limit: '1000000000',
        consumed_bytes: '0', validity_seconds: 86400, activated_at: null, revoked_at: null, start_by: new Date(startBy).toISOString() }], hasMore: false, nextOffset: null } });
      case '/portal-api/orders': return route.fulfill({ json: { customerId: guestId, orders: [] } });
      case '/portal-api/capabilities': return route.fulfill({ json: capabilities });
      case '/portal-api/bundles': return route.fulfill({ json: { candidate: false, products: [] } });
      case '/portal-api/help': return route.fulfill({ json: { articles: [] } });
      case '/onesa-callback.html': return route.fulfill({ response: await page.request.get(fixture + '/hotspot-onesa-callback.html') });
      default:
        if (url.pathname.startsWith('/portal-api/')) return route.fulfill({ status: 404, json: { error: 'not_found' } });
        return route.fulfill({ response: await page.request.get(fixture + url.pathname) });
    }
  });
  await page.route(url => url.origin === 'https://auth.onesa.eu' && url.pathname === '/authorize', route => route.fulfill({ contentType: 'text/html',
    body: '<a href="' + captive + '/onesa-callback.html?code=isolated-code&amp;state=' + state + '">Continue fixture sign-in</a>' }));
  await page.route(signInCheck, route => route.fulfill({ json: {} }));
  const signIn = async () => {
    await page.goto(captive + '/connect');
    await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  };

  // An unused bundle: the return page asks, and going back stays on the portal.
  await signIn();
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('link')).toHaveText(['Back to my bundle', 'Sign in anyway']);
  await expect(page.getByRole('link', { name: 'Back to my bundle', exact: true })).toHaveAttribute('href', '/connect');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', { name: 'Sign in anyway', exact: true }).click();
  await expect(page).toHaveURL(authorize);
  expect(starts).toEqual([{ returnTo: '/connect', claimGuest: true }, { returnTo: '/connect' }]);
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/connect');
  expect(signedIn).toBe(true);

  // The bundle can no longer be started: the account opens without a question.
  signedIn = false; startBy = Date.now() - 3600_000;
  await signIn();
  await expect(page).toHaveURL(captive + '/connect');
  expect(signedIn).toBe(true);
  expect(starts.at(-1)).toEqual({ returnTo: '/connect', claimGuest: true });
  expect(completions).toEqual([{ code: 'isolated-code', state }, { code: 'isolated-code', state }, { code: 'isolated-code', state, openExisting: true }]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// Before login, and once the free welcome time ends, the router refuses every
// host except the portal. Sign in must then keep the customer on PasoFi.
async function signedOutPortal(page: Page, headers: Record<string, string> = {}) {
  const calls = { starts: 0, visits: 0 };
  await page.route(captive + '/**', async route => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/portal-api/onesa/availability': return route.fulfill({ json: { origin: canonical, hotspotOrigin: captive, signup: true } });
      case '/portal-api/onesa/start': calls.starts++; return route.fulfill({ json: { authorizationUrl: authorize } });
      case '/portal-api/session': return route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
      case '/portal-api/capabilities': return route.fulfill({ json: capabilities });
      case '/portal-api/bundles': return route.fulfill({ json: { candidate: false, products: [] } });
      case '/portal-api/help': return route.fulfill({ json: { articles: [] } });
      default: {
        if (url.pathname.startsWith('/portal-api/')) return route.fulfill({ status: 404, json: { error: 'not_found' } });
        const response = await page.request.get(fixture + url.pathname);
        return route.fulfill({ response, headers: { ...response.headers(), ...headers } });
      }
    }
  });
  await page.route(url => url.origin === 'https://auth.onesa.eu' && url.pathname === '/authorize', route => { calls.visits++; return route.fulfill({ contentType: 'text/html', body: '<h1>Synthetic sign-in</h1>' }); });
  return calls;
}
const needsInternet = 'Sign-in needs internet, and this phone isn’t online yet. Turn off Wi-Fi, open hotspot.pasofi.example.invalid in your browser with mobile data and sign in, then join PasoFi again. Vouchers work here without signing in.';

test('Sign in and Sign up stay on PasoFi with a way forward while the router blocks the sign-in page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const calls = await signedOutPortal(page);
  let blocked = true;
  await page.route(signInCheck, route => blocked ? route.abort('connectionrefused') : route.fulfill({ json: {} }));
  await page.goto(captive + '/connect#wifi');
  for (const name of ['Sign in', 'Sign up']) {
    await page.getByRole('main').getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Sign-in needs internet' })).toHaveText(needsInternet);
    await expect(page.getByRole('main').getByRole('button', { name, exact: true })).toBeEnabled();
    await expect(page).toHaveURL(captive + '/connect#wifi');
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(calls).toEqual({ starts: 0, visits: 0 });
  // The same button works as soon as the phone is online.
  blocked = false;
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible();
  expect(calls).toEqual({ starts: 1, visits: 1 });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a slow sign-in host or an older security policy never stops sign-in', async ({ page }) => {
  const slow = await signedOutPortal(page);
  await page.route(signInCheck, () => { /* A slow link: no answer within the check. */ });
  await page.goto(captive + '/connect#wifi');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible({ timeout: 10_000 });
  expect(slow.starts).toBe(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const older = await signedOutPortal(page, { 'content-security-policy': "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'" });
  await page.goto(captive + '/connect#wifi');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible({ timeout: 10_000 });
  expect(older.starts).toBe(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
