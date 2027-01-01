import { expect, test, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, preview, type PreviewServer } from 'vite';
import { usageSnapshot } from './usage-fixture';
import { voucherField } from './voucher-field';

const root = fileURLToPath(new URL('../', import.meta.url));
const captive = 'https://hotspot.pasofi.example.invalid';
const canonical = 'https://pasofi.example.invalid';
const state = 'h'.repeat(43);
const authorize = 'https://auth.onesa.eu/authorize?state=' + state;
const signInCheck = 'https://auth.onesa.eu/test';
const guestNeedsInternet = 'Sign-in needs internet, and this phone isn’t online yet. Connect first, then sign in here to keep what you bought.';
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
  // A test can pause for longer than Node keeps an idle connection. Without this the next file read may use one that is just closing.
  (server.httpServer as Server).keepAliveTimeout = 60_000;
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
  const guestAnswers: unknown[] = [];
  await page.route(captive + '/**', async route => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/portal-api/onesa/availability':
        return route.fulfill({ json: { origin: canonical, ...(enabled ? { hotspotOrigin: captive } : {}), ...(signupEnabled ? { signup: true } : {}) } });
      case '/portal-api/onesa/start':
        expect(route.request().method()).toBe('POST');
        returns.push(route.request().postDataJSON().returnTo);
        signupRequests.push(route.request().postDataJSON().signup === true);
        guestAnswers.push([route.request().postDataJSON().claimGuest, route.request().postDataJSON().leaveGuest]);
        return route.fulfill({ json: { authorizationUrl: authorize } });
      case '/portal-api/onesa/complete':
        expect(route.request().postDataJSON()).toEqual({ code: 'isolated-code', state });
        completed = true;
        return route.fulfill({ json: { authenticated: true, customerId, returnTo: returns.at(-1) } });
      case '/portal-api/session':
        return completed ? route.fulfill({ json: { customerId, guest: false } }) : route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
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
  await expect(page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Redeem voucher', exact: true })).toBeEnabled();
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
  await expect(page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Redeem voucher', exact: true })).toBeEnabled();
  await expect(page.getByText('You appear to be offline.', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(authorize);
  expect(returns).toEqual(['/connect']);
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/connect');
  expect(completed).toBe(true);

  completed = false;
  await page.goto('about:blank'); await page.goto(captive + '/connect#bundles');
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
  await page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Redeem voucher' }).click();
  await expect(page).toHaveURL(captive + '/connect#voucher');
  await expect(await voucherField(page)).toBeVisible();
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
  const enter = page.getByRole('button', { name: 'Sign up or sign in', exact: true });
  await page.goto('about:blank'); await page.goto(captive + '/connect#bundles');
  await expect(page.getByRole('heading', { name: 'Find your fit.' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign up' })).toHaveCount(0);
  await expect(page.getByText(/New to PasoFi/)).toHaveCount(0);
  // An account was open in this browser, so the one button goes to sign-in.
  await enter.click();
  await expect(page).toHaveURL(authorize);
  expect(signupRequests.at(-1)).toBe(false);
  // For a new customer it opens sign-up.
  await page.goto(captive + '/connect');
  await page.evaluate(() => localStorage.clear());
  await page.goto('about:blank'); await page.goto(captive + '/connect#bundles');
  await enter.click();
  await expect(page).toHaveURL(authorize);
  expect(signupRequests.at(-1)).toBe(true);
  expect(returns.at(-1)).toBe('/connect#bundles');
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/connect#bundles');
  expect(completed).toBe(true);
  // Without a known guest every sign-in and sign-up leaves that to the service, and never gives one up.
  expect(guestAnswers).toEqual(returns.map(() => [undefined, false]));
  expect(accountVisits).toBe(0);
  // Static assets may still be in flight through the fixture route.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// The captive portal keeps the same promise as the website: what a guest bought is
// kept, two accounts are never merged, and the customer stays on the portal.
const guestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', entitlementId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
async function guestPortal(page: Page, { left = '0', signIn = true } = {}) {
  // `left` is the data the server says this guest can still use. `account` is who a sign-in opens.
  // `existing` is a login that has an account already, whichever page the button opened.
  const portal = { left, signedIn: false, existing: false, account: customerId, startBy: Date.now() + 86400_000, starts: [] as Record<string, unknown>[], completions: [] as Record<string, unknown>[], redeemed: 0, checks: 0 };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(captive + '/**', async route => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/portal-api/onesa/availability': portal.checks++; return route.fulfill({ json: { origin: canonical, ...(signIn ? { hotspotOrigin: captive, signup: true } : {}) } });
      case '/portal-api/onesa/start':
        portal.starts.push(route.request().postDataJSON());
        return route.fulfill({ json: { authorizationUrl: authorize } });
      case '/portal-api/onesa/complete': {
        const body = route.request().postDataJSON();
        portal.completions.push(body);
        // As the identity service decides: a sign-in that keeps the guest either turns the
        // guest into the new account, or is refused when the login has an account already.
        const start = portal.starts.at(-1)!, keeps = start.leaveGuest !== true && (start.claimGuest === true || start.leaveGuest === false);
        const existing = portal.existing || !start.signup;
        if (keeps && existing && body.openExisting !== true) return route.fulfill({ status: 409, json: { error: 'guest_transfer_requires_review' } });
        portal.account = keeps && !existing ? guestId : customerId;
        portal.signedIn = true;
        return route.fulfill({ json: { authenticated: true, customerId: portal.account, returnTo: start.returnTo } });
      }
      case '/portal-api/vouchers/redeem': portal.redeemed++; portal.left = '1000000000'; return route.fulfill({ json: { entitlementId, replayed: false } });
      case '/portal-api/session': return route.fulfill({ json: { customerId: portal.signedIn ? portal.account : guestId, guest: !portal.signedIn } });
      case '/portal-api/usage': {
        const owner = portal.signedIn ? portal.account : guestId;
        return route.fulfill({ json: usageSnapshot('0', { customerId: owner, allowanceBytes: owner === guestId ? portal.left : '0', entitlementId }) });
      }
      case '/portal-api/access': return route.fulfill({ json: { customerId: guestId, entitlements: [{ id: entitlementId, bundle_id: 'day', byte_limit: '1000000000',
        consumed_bytes: '0', validity_seconds: 86400, activated_at: null, revoked_at: null, start_by: new Date(portal.startBy).toISOString() }], hasMore: false, nextOffset: null } });
      case '/portal-api/orders': return route.fulfill({ json: { customerId: guestId, orders: [] } });
      case '/portal-api/customer/invoices': return route.fulfill({ json: { invoices: [], hasMore: false, nextOffset: null } });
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
  return portal;
}
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

// "Sign in or sign up" on the router page after the free minutes. The router lets the
// phone reach the sign-in page then, but nothing else.
const routerLogin = 'https://login.pasofi.mobile.onesa.eu/login', nasId = '11111111-1111-4111-8111-111111111111', siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const routerLink = captive + '/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=' + nasId;
async function afterFreeTime(page: Page, { guest = false, left = '0', viewport = { width: 414, height: 896 }, unconfirmedEmail = '' } = {}) {
  const calls = { starts: [] as Record<string, unknown>[], credentials: [] as unknown[], router: [] as string[] };
  let signedIn = false;
  await page.setViewportSize(viewport);
  await page.route(captive + '/**', async route => {
    const request = route.request(), url = new URL(request.url()), json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    switch (url.pathname) {
      case '/portal-api/onesa/availability': return json({ origin: canonical, hotspotOrigin: captive, signup: true });
      case '/portal-api/onesa/start': calls.starts.push(request.postDataJSON()); return json({ authorizationUrl: authorize });
      case '/portal-api/onesa/complete': signedIn = true; return json({ authenticated: true, customerId, returnTo: calls.starts.at(-1)!.returnTo });
      case '/portal-api/session': return signedIn ? json({ customerId, guest: false, ...(unconfirmedEmail ? { unconfirmedEmail } : {}) }) : guest ? json({ customerId: guestId, guest: true }) : json({ error: 'not_authenticated' }, 401);
      case '/portal-api/capabilities': return json({ ...capabilities, networkAccess: true });
      case '/portal-api/bundles': return json({ candidate: false, products: [] });
      case '/portal-api/help': return json({ articles: [] });
      case '/portal-api/sites': return json({ sites: [] });
      case '/portal-api/orders': return json({ customerId: guestId, orders: [] });
      case '/portal-api/access': return json({ customerId: signedIn ? customerId : guestId, entitlements: [], hasMore: false, nextOffset: null });
      case '/portal-api/usage': return json(usageSnapshot('0', { customerId: signedIn ? customerId : guestId, allowanceBytes: signedIn ? left : '0', queuedBytes: signedIn ? left : '0', entitlementId }));
      case '/portal-api/network/sites': return json({ accessPoints: [{ nasId, siteId, siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: routerLogin }] });
      case '/portal-api/network/credentials': calls.credentials.push(request.postDataJSON());
        return json({ siteId, nasId, username: 'private-hotspot-user', password: 'private-hotspot-password', expiresAt: new Date(Date.now() + 3600_000).toISOString(), loginUrl: routerLogin, accessContractVersion: 1 });
      case '/onesa-callback.html': return route.fulfill({ response: await page.request.get(fixture + '/hotspot-onesa-callback.html') });
      default:
        if (url.pathname.startsWith('/portal-api/')) return json({ error: 'not_found' }, 404);
        return route.fulfill({ response: await page.request.get(fixture + url.pathname) });
    }
  });
  await page.route(routerLogin, route => { calls.router.push(route.request().method()); return route.fulfill({ contentType: 'text/html', body: '<h1>Router sign-in</h1>' }); });
  await page.route(url => url.origin === 'https://auth.onesa.eu' && url.pathname === '/authorize', route => route.fulfill({ contentType: 'text/html',
    body: '<a href="' + captive + '/onesa-callback.html?code=isolated-code&amp;state=' + state + '">Continue fixture sign-in</a>' }));
  await page.route(signInCheck, route => route.fulfill({ json: {} }));
  return calls;
}
const entry = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Sign up or sign in', exact: true });

for (const viewport of [{ width: 414, height: 896 }, { width: 360, height: 740 }]) test(`the router page’s button shows one way in, and signing in connects the phone (${viewport.width}x${viewport.height})`, async ({ page }) => {
  const calls = await afterFreeTime(page, { left: '5000000000', viewport });
  await page.goto(routerLink);
  await expect(page).toHaveURL(captive + '/connect#wifi');
  await expect(entry(page)).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Sign up if you are new, or sign in to use your bundle on this phone.', { exact: true })).toBeVisible();
  expect(await fits(page)).toBe(true);
  await entry(page).click();
  // Only the hotspot is remembered in this tab for the way back.
  await expect(page).toHaveURL(authorize);
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(calls.starts).toEqual([{ returnTo: '/#wifi', leaveGuest: false, signup: true }]);
  expect(calls.credentials).toEqual([{ siteId, nasId, requestKey: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
  expect(calls.router).toEqual(['POST']);

  // Used once: opening Connect to Wi-Fi again waits for a tap.
  await page.goto(captive + '/#wifi');
  await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.includes('pendingReconnect')))).toEqual([]);
  expect(calls.credentials).toHaveLength(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a new customer who signs up from the router page comes back to choose a bundle', async ({ page }) => {
  const calls = await afterFreeTime(page);
  await page.goto(routerLink);
  await entry(page).click();
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/#wifi');
  await expect(page.getByRole('main').getByRole('button', { name: 'Browse bundles', exact: true })).toBeVisible();
  await expect(entry(page)).toHaveCount(0);
  expect(calls.starts).toEqual([{ returnTo: '/#wifi', leaveGuest: false, signup: true }]);
  expect([calls.credentials, calls.router]).toEqual([[], []]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a guest with nothing left finds one way in behind the router page’s button, and signing in connects the phone', async ({ page }) => {
  const calls = await afterFreeTime(page, { guest: true, left: '5000000000' });
  await page.goto(routerLink);
  await expect(entry(page)).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Sign up if you are new, or sign in to use your bundle on this phone.', { exact: true })).toBeVisible();
  await expect(page.getByText('Buy a bundle to get back online.', { exact: false })).toBeVisible();
  // The guest has nothing to connect with, so nothing is tried and the hotspot keeps waiting.
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…')).toHaveCount(0);
  expect(calls).toEqual({ starts: [], credentials: [], router: [] });
  await entry(page).click();
  await expect(page).toHaveURL(authorize);
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(calls.credentials).toEqual([{ siteId, nasId, requestKey: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
  expect(calls.router).toEqual(['POST']);
  // Used once.
  await page.goto(captive + '/#wifi');
  await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.includes('pendingReconnect')))).toEqual([]);
  expect(calls.credentials).toHaveLength(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a sign-in that is refused after the router page’s button leads back to Connect to Wi-Fi, and the next one connects the phone', async ({ page }) => {
  const calls = await afterFreeTime(page, { left: '5000000000' });
  await page.goto(routerLink);
  await entry(page).click();
  await expect(page).toHaveURL(authorize);
  // The seven days for confirming the email are over, or the sign-in was interrupted.
  for (const refusal of ['error=access_denied&error_description=' + encodeURIComponent('PasoFi email verification is required.'), 'error=login_required']) {
    await page.goto(captive + '/onesa-callback.html?' + refusal + '&state=' + state);
    await page.getByRole('link', { name: 'Return to PasoFi Wi-Fi', exact: true }).click();
    await expect(page).toHaveURL(captive + '/#wifi');
    await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
    await expect(entry(page)).toBeInViewport({ ratio: 1 });
  }
  await entry(page).click();
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(calls.credentials).toHaveLength(1);
  // The hotspot has been used, so the way back is the start page again.
  await page.goto(captive + '/onesa-callback.html?error=login_required&state=' + state);
  await expect(page.getByRole('link', { name: 'Return to PasoFi Wi-Fi', exact: true })).toHaveAttribute('href', '/connect');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const pending = (page: Page) => page.evaluate(() => sessionStorage.getItem('pasofi.pendingReconnect.v1'));
test('a slow check of the balance leaves the button and the saved hotspot as they are', async ({ page }) => {
  const calls = await afterFreeTime(page, { guest: true });
  await page.goto(routerLink);
  await expect(entry(page)).toBeInViewport({ ratio: 1 });
  let asked = 0;
  await page.route(captive + '/portal-api/usage*', () => { asked++; /* The answer does not come. */ });
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await expect.poll(() => asked).toBeGreaterThan(0);
  await expect(page.getByText('Checking your connection', { exact: true })).toBeVisible();
  await expect(entry(page)).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…')).toHaveCount(0);
  expect(await pending(page)).toContain(nasId);
  expect([calls.starts, calls.credentials]).toEqual([[], []]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a voucher added after the free minutes connects the phone, without offering Sign in while it is being added', async ({ page }) => {
  const calls = await afterFreeTime(page, { guest: true });
  await page.goto(routerLink);
  await expect(entry(page)).toBeVisible();
  let release = () => {}, redeemed = false;
  const answer = new Promise<void>(resolve => { release = resolve; });
  await page.route(captive + '/portal-api/vouchers/redeem', route => { redeemed = true; return route.fulfill({ json: { entitlementId, replayed: false } }); });
  await page.route(captive + '/portal-api/usage*', async route => {
    if (!redeemed) return route.fallback();
    await answer;
    return route.fulfill({ json: usageSnapshot('0', { customerId: guestId, allowanceBytes: '1000000000', queuedBytes: '1000000000', entitlementId }) });
  });
  await page.evaluate(() => { location.hash = '#voucher'; });
  await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR');
  await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('Voucher redeemed.', { exact: false })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
  await expect(page.getByText('Sign up if you are new', { exact: false })).toHaveCount(0);
  await expect(entry(page)).toHaveCount(0);
  release();
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(calls.credentials).toHaveLength(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('the saved hotspot waits while the list of hotspots cannot be loaded, and connects once it can', async ({ page }) => {
  const calls = await afterFreeTime(page, { left: '5000000000' });
  let down = true, asked = 0;
  await page.route(captive + '/portal-api/network/sites', route => { asked++; return down ? route.fulfill({ status: 503, json: { error: 'network_unavailable' } }) : route.fallback(); });
  await page.goto(routerLink);
  await entry(page).click();
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page.getByRole('alert')).toHaveText('Hotspot locations could not be loaded. Try again to choose where to connect.');
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…')).toHaveCount(0);
  expect(await pending(page)).toContain(nasId);
  // The button asks at once, and the page goes on asking by itself.
  const before = asked;
  await page.getByRole('button', { name: 'Retry locations', exact: true }).click();
  await expect.poll(() => asked).toBeGreaterThan(before);
  await expect(page.getByRole('alert')).toBeVisible();
  expect(await pending(page)).toContain(nasId);
  down = false;
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await expect(page.getByRole('heading', { name: 'Router sign-in' })).toBeVisible({ timeout: 15_000 });
  expect(calls.credentials).toHaveLength(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

for (const viewport of [{ width: 390, height: 844 }, { width: 360, height: 740 }]) test(`right after signing up the seven days for the email are on the first screen (${viewport.width}x${viewport.height})`, async ({ page }, testInfo) => {
  await afterFreeTime(page, { viewport, unconfirmedEmail: 'new.customer@example.com' });
  await page.goto(routerLink);
  await entry(page).click();
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/#wifi');
  const line = page.getByRole('complementary', { name: 'Confirm your email', exact: true });
  await expect(page.getByRole('main').getByRole('button', { name: 'Browse bundles', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(line).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => scrollY)).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('signed-up.png') });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('with a bundle to connect, connecting comes before the line about the email', async ({ page }) => {
  await afterFreeTime(page, { left: '5000000000', unconfirmedEmail: 'new.customer@example.com' });
  await page.goto(captive + '/#wifi');
  await entry(page).click();
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
  await expect(connect).toBeEnabled();
  const line = page.getByRole('complementary', { name: 'Confirm your email', exact: true });
  expect((await connect.boundingBox())!.y).toBeLessThan((await line.boundingBox())!.y);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

for (const [name, saved] of [
  ['an old', { via: null, nas: nasId, at: Date.now() - 31 * 60_000 }],
  ['a malformed', { via: 'https://elsewhere.example', nas: nasId, at: Date.now() }],
] as const) test(`${name} saved hotspot never connects by itself`, async ({ page }) => {
  const calls = await afterFreeTime(page, { left: '5000000000' });
  await page.goto(captive + '/#wifi');
  await entry(page).click();
  await expect(page).toHaveURL(authorize);
  await page.goto(captive + '/connect');
  await page.evaluate(value => sessionStorage.setItem('pasofi.pendingReconnect.v1', value), JSON.stringify(saved));
  await page.goto(authorize);
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled();
  expect(await page.evaluate(() => sessionStorage.getItem('pasofi.pendingReconnect.v1'))).toBeNull();
  expect([calls.credentials, calls.router]).toEqual([[], []]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a guest on the Wi-Fi portal opens an existing account only when no bundle is left behind', async ({ page }) => {
  const portal = await guestPortal(page, { left: '1000000000' });
  portal.existing = true;
  const signIn = async () => {
    await page.goto(captive + '/connect');
    await entry(page).click();
    await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  };

  // An unused bundle: the return page asks, and going back opens that bundle on the portal.
  await signIn();
  await expect(page.getByRole('heading', { name: 'You already have a PasoFi account' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('You may still have something here that you bought without signing in. It cannot be moved to that account. Use it first, then sign in. If you sign in now, you lose it.');
  await expect(page.getByRole('main').getByRole('link')).toHaveText(['Back to my purchase', 'Sign in anyway']);
  await expect(page.getByRole('link', { name: 'Back to my purchase', exact: true })).toHaveAttribute('href', '/connect#wifi');
  expect(await fits(page)).toBe(true);
  await page.getByRole('link', { name: 'Back to my purchase', exact: true }).click();
  await expect(page).toHaveURL(captive + '/connect#wifi');
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
  await page.evaluate(() => { location.hash = '#usage'; });
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect(page.getByTestId('usage-remaining')).toHaveText('1.000 GB');
  await expect(page.locator('[data-entitlement-id="' + entitlementId + '"]')).toBeVisible();
  expect(portal.signedIn).toBe(false);

  await signIn();
  await page.getByRole('link', { name: 'Sign in anyway', exact: true }).click();
  await expect(page).toHaveURL(authorize);
  // The first sign-in showed that there is an account, so the second opens sign-in.
  expect(portal.starts).toEqual([{ returnTo: '/connect', claimGuest: true, signup: true }, { returnTo: '/connect', claimGuest: true }, { returnTo: '/connect', leaveGuest: true }]);
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/connect');
  expect(portal.signedIn).toBe(true);

  // The bundle can no longer be started: the account opens without a question.
  portal.signedIn = false; portal.startBy = Date.now() - 3600_000; portal.left = '0';
  await signIn();
  await expect(page).toHaveURL(captive + '/connect');
  expect(portal.signedIn).toBe(true);
  expect(portal.starts.at(-1)).toEqual({ returnTo: '/connect', claimGuest: true });
  const plain = { code: 'isolated-code', state };
  expect(portal.completions).toEqual([plain, plain, plain, { ...plain, openExisting: true }]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

type Portal = Awaited<ReturnType<typeof guestPortal>>;
async function redeem(page: Page, portal: Portal) {
  await page.goto(captive + '/connect');
  await page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Redeem voucher' }).click();
  await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR');
  // The welcome and voucher screens have both asked whether sign-in works here.
  await expect.poll(() => portal.checks).toBeGreaterThanOrEqual(2);
  await expect(page.locator('.customer-recovery-reminder')).toHaveCount(0);
  const checks = portal.checks;
  await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page).toHaveURL(captive + '/#usage');
  await expect(page.getByTestId('usage-remaining')).toHaveText('1.000 GB');
  // The reminder itself asks again before it shows anything.
  await expect.poll(() => portal.checks).toBeGreaterThan(checks);
}

test('a guest who redeems on the Wi-Fi portal can keep the bundle by signing up, once the phone is online', async ({ page }) => {
  const portal = await guestPortal(page);
  let online = false;
  await page.route(signInCheck, route => online ? route.fulfill({ json: {} }) : route.abort('connectionrefused'));
  await redeem(page, portal);
  // One reminder, straight under the balance, with one way to act on it.
  const reminder = page.locator('.live-usage + .customer-recovery-reminder');
  await expect(reminder.getByText('Keep your bundle on any device.', { exact: true })).toBeVisible();
  await expect(page.locator('.customer-recovery-reminder')).toHaveCount(1);
  await expect(reminder.getByRole('button')).toHaveText(['Sign up']);
  expect(await fits(page)).toBe(true);

  // Before login the router refuses the sign-in page. The bundle is in this window,
  // so the guest is told to connect here first, never to change to another browser.
  const signUp = reminder.getByRole('button', { name: 'Sign up', exact: true });
  await signUp.click();
  await expect(reminder.getByRole('alert')).toHaveText(guestNeedsInternet);
  await expect(signUp).toBeEnabled();
  await expect(page.getByText('Turn off Wi-Fi', { exact: false })).toHaveCount(0);
  await expect(page).toHaveURL(captive + '/#usage');
  expect(portal.starts).toEqual([]);
  expect(await fits(page)).toBe(true);

  // Online, the same reminder starts a sign-up that takes the bundle along.
  online = true;
  await signUp.click();
  await expect(page).toHaveURL(authorize);
  expect(portal.starts).toEqual([{ returnTo: '/#usage', claimGuest: true, signup: true }]);
  expect(portal.redeemed).toBe(1);

  // Offline again, Account and its menu say the same to a guest.
  online = false;
  await page.goto(captive + '/#account');
  const account = page.getByRole('main');
  await expect(account.getByText('If you bought something here, sign up to keep it.', { exact: true })).toBeVisible();
  await expect(page.locator('.customer-recovery-reminder')).toHaveCount(0);
  for (const name of ['Sign up or sign in', 'Forgot password?']) {
    await account.getByRole('button', { name, exact: true }).click();
    await expect(account.getByRole('alert')).toHaveText(guestNeedsInternet);
    await expect(account.getByRole('button', { name, exact: true })).toBeEnabled();
  }
  await page.getByRole('banner').getByRole('button', { name: 'Your account', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Your account' });
  await menu.getByRole('menuitem', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page.getByRole('banner').getByRole('alert')).toHaveText(guestNeedsInternet);
  expect(portal.starts).toHaveLength(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('signing up from the reminder on the Wi-Fi portal returns to the balance with the bundle', async ({ page }) => {
  const portal = await guestPortal(page);
  await redeem(page, portal);
  const reminder = page.locator('.customer-recovery-reminder');
  await reminder.getByRole('button', { name: 'Sign up', exact: true }).click();
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  // Back on the screen the customer came from, on the portal, with the same bundle.
  await expect(page).toHaveURL(captive + '/#usage');
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect(page.getByTestId('usage-remaining')).toHaveText('1.000 GB');
  await expect(page.locator('[data-entitlement-id="' + entitlementId + '"]')).toBeVisible();
  // The bundle is safe in the account now, so nothing asks to keep it.
  await expect(reminder).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  expect(portal.starts).toEqual([{ returnTo: '/#usage', claimGuest: true, signup: true }]);
  expect(portal.completions).toEqual([{ code: 'isolated-code', state }]);
  expect([portal.signedIn, portal.account, portal.redeemed]).toEqual([true, guestId, 1]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('signing up from Account on the Wi-Fi portal returns to Account', async ({ page }) => {
  const portal = await guestPortal(page);
  await page.goto(captive + '/#account');
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await page.getByRole('link', { name: 'Continue fixture sign-in' }).click();
  await expect(page).toHaveURL(captive + '/#account');
  await expect(main.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  expect(portal.starts).toEqual([{ returnTo: '/#account', claimGuest: true, signup: true }]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('the reminder stays away on the Wi-Fi portal when nobody can sign in there', async ({ page }) => {
  await redeem(page, await guestPortal(page, { signIn: false }));
  // The bundle can be used, and nothing asks for a sign-in that cannot happen.
  await expect(page.getByText('Voucher redeemed. Your bundle is ready; its time starts when you first connect.', { exact: true })).toBeVisible();
  await expect(page.locator('.customer-recovery-reminder')).toHaveCount(0);
  await expect(page.getByText('Keep your bundle', { exact: false })).toHaveCount(0);
  await expect(page.getByText('Sign-in unavailable', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('button', { name: /^Sign (?:in|up)/ })).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

// Before login, and once the free welcome time ends, the router refuses every
// host except the portal. Sign in must then keep the customer on PasoFi.
async function signedOutPortal(page: Page, headers: Record<string, string> = {}, signIn = true) {
  const calls = { starts: 0, visits: 0 };
  await page.route(captive + '/**', async route => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/portal-api/onesa/availability': return route.fulfill({ json: { origin: canonical, ...(signIn ? { hotspotOrigin: captive, signup: true } : {}) } });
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
// For somebody who bought nothing here. A guest reads the other message: the purchase is in this window.
const needsInternet = 'Sign-in needs internet, and this phone isn’t online yet. Turn off Wi-Fi, open hotspot.pasofi.example.invalid in your browser with mobile data and sign in, then join PasoFi again. Vouchers work here without signing in.';

test('the account button stays on PasoFi with a way forward while the router blocks the sign-in page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const calls = await signedOutPortal(page);
  let blocked = true;
  await page.route(signInCheck, route => blocked ? route.abort('connectionrefused') : route.fulfill({ json: {} }));
  await page.goto(captive + '/connect#wifi');
  await entry(page).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Sign-in needs internet' })).toHaveText(needsInternet);
  await expect(entry(page)).toBeEnabled();
  await expect(page).toHaveURL(captive + '/connect#wifi');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(calls).toEqual({ starts: 0, visits: 0 });
  // The same button works as soon as the phone is online.
  blocked = false;
  await entry(page).click();
  await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible();
  expect(calls).toEqual({ starts: 1, visits: 1 });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('Sign in for staff can be pressed again when the staff page cannot be opened from the Wi-Fi page', async ({ page }) => {
  await signedOutPortal(page);
  await page.route(captive + '/portal-api/staff/onesa/availability', route => route.fulfill({ json: { origin: canonical } }));
  let tries = 0;
  // The browser gives up and stays where it is, like a sign-in window that refuses the address.
  await page.route(url => url.origin === canonical && url.pathname === '/admin', route => { tries++; return route.abort('aborted'); });
  await page.goto(captive + '/connect');
  await page.locator('footer').getByRole('button', { name: 'Staff sign-in', exact: true }).click();
  const staff = page.getByRole('region', { name: 'Staff workspace' }), signIn = staff.getByRole('button', { name: 'Sign in', exact: true });
  await signIn.click(); await expect.poll(() => tries).toBe(1);
  await expect(signIn).toBeEnabled({ timeout: 8_000 });
  await signIn.click(); await expect.poll(() => tries).toBe(2);
});

test('Sign in for staff on the Wi-Fi page hands the wish over, so that it is pressed only once', async ({ page }) => {
  await signedOutPortal(page);
  await page.route(captive + '/portal-api/staff/onesa/availability', route => route.fulfill({ json: { origin: canonical } }));
  await page.route(url => url.origin === canonical && url.pathname === '/admin', route => route.fulfill({ contentType: 'text/html', body: '<h1>Synthetic staff page</h1>' }));
  await page.goto(captive + '/connect#staff');
  await page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Synthetic staff page' })).toBeVisible();
  expect(page.url()).toBe(canonical + '/admin#sign-in');
});

test('a slow sign-in host or an older security policy never stops sign-in', async ({ page }) => {
  const slow = await signedOutPortal(page);
  await page.route(signInCheck, () => { /* A slow link: no answer within the check. */ });
  await page.goto(captive + '/connect#wifi');
  await entry(page).click();
  await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible({ timeout: 10_000 });
  expect(slow.starts).toBe(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const older = await signedOutPortal(page, { 'content-security-policy': "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'" });
  await page.goto(captive + '/connect#wifi');
  await entry(page).click();
  await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible({ timeout: 10_000 });
  expect(older.starts).toBe(1);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('Account on the Wi-Fi portal shows a signed-out visitor only how customers and staff sign in', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedOutPortal(page);
  await page.route(signInCheck, route => route.fulfill({ json: {} }));
  await page.goto(captive + '/connect');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page).toHaveURL(captive + '/#account');
  const account = page.getByRole('main').locator('.customer-workspace');
  await expect(account.getByRole('button')).toHaveText(['Sign up or sign in', 'Forgot password?', 'Staff sign-in']);
  await expect(account.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'More from your account' })).toHaveCount(0);
  await expect(account.getByText('If you bought something here, sign up to keep it.', { exact: true })).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  // The rest is one tap away in the menu and at the foot of every page.
  await page.locator('.pf-footer').getByRole('link', { name: 'Privacy', exact: true }).click();
  await expect(page.getByRole('main').getByRole('heading', { name: 'Privacy information', exact: true })).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('Account on the Wi-Fi portal still leads somewhere when nobody can sign in there', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signedOutPortal(page, {}, false);
  await page.goto(captive + '/connect');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page).toHaveURL(captive + '/#account');
  const main = page.getByRole('main'), links = main.getByRole('navigation', { name: 'More from your account' });
  await expect(links.getByRole('listitem')).toHaveText(['Help', 'Service terms', 'Privacy']);
  // Nothing on it belongs to an account.
  await expect(main.getByRole('button', { name: /^(?:Sign in|Sign up|Sign up or sign in|Forgot password\?|Sign out|Delete account…|Purchases and receipts)$/ })).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  for (const [name, heading] of [['Help', 'Here to help.'], ['Service terms', 'Service terms'], ['Privacy', 'Privacy information']]) {
    await links.getByRole('link', { name, exact: true }).click();
    await expect(main.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(captive + '/#account');
  }
  // A voucher is entered from Home, one tap away.
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
  await main.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page).toHaveURL(captive + '/connect#voucher');
  await expect(await voucherField(main)).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
