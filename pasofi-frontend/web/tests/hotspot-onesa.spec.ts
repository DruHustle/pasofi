import { expect, test } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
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
  let accountVisits = 0;
  await page.route(url => url.hostname === 'account.onesa.eu', route => { accountVisits++; return route.abort(); });

  await page.goto(captive + '/connect');
  await expect(page.getByRole('button', { name: 'Retry sign-in' })).toBeVisible();
  expect(returns).toEqual([]);
  enabled = true;
  await page.getByRole('button', { name: 'Retry sign-in' }).click();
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
  // A hash-only navigation keeps the previous session in the mounted app.
  await page.goto('about:blank');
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
  await page.goto('about:blank');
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

test('a fresh portal browser recovers a guest bundle instead of redeeming the voucher again', async ({ page }) => {
  const writes: string[] = [];
  const reference = 'R'.repeat(14), recoveryKey = 'K'.repeat(43);
  // Use a real same-origin response so both Chromium and WebKit process Set-Cookie.
  const origin = createServer(async (req, res) => {
    const path = new URL(req.url!, fixture).pathname;
    try {
      if (!path.startsWith('/portal-api/')) {
        const asset = await fetch(fixture + path);
        res.writeHead(asset.status, { 'Content-Type': asset.headers.get('content-type') ?? 'application/octet-stream' });
        res.end(Buffer.from(await asset.arrayBuffer())); return;
      }
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'POST') writes.push(path);
      const restored = req.headers.cookie?.includes('fixture_customer=restored');
      switch (path) {
        case '/portal-api/recovery': {
          let body = ''; for await (const chunk of req) body += chunk;
          const input = JSON.parse(body);
          if (input.accountReference !== reference || input.recoveryKey !== recoveryKey) return json(401, {});
          res.setHeader('Set-Cookie', 'fixture_customer=restored; Path=/; HttpOnly; SameSite=Lax');
          return json(200, { customerId });
        }
        case '/portal-api/session':
          return restored ? json(200, { customerId, guest: true }) : json(401, { error: 'not_authenticated' });
        case '/portal-api/access':
          return restored ? json(200, { customerId, entitlements: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800,
            activated_at: null, revoked_at: null, start_by: new Date(Date.now() + 86400000).toISOString() }], hasMore: false, nextOffset: null }) : json(401, {});
        case '/portal-api/capabilities': return json(200, capabilities);
        case '/portal-api/bundles': return json(200, { products: [], candidate: false });
        default: return json(404, { error: 'not_found' });
      }
    } catch {
      res.destroy();
    }
  });
  origin.listen(0, '127.0.0.1');
  try {
    await once(origin, 'listening');
    const address = origin.address();
    if (!address || typeof address === 'string') throw Error('Expected a loopback port');
    const voucher = 'http://127.0.0.1:' + address.port + '/connect#voucher';
    await page.goto(voucher);
    await page.getByRole('button', { name: 'Recover an existing account' }).click();
    await page.getByLabel('Account reference').fill(reference);
    await page.getByLabel('Recovery key').fill(recoveryKey);
    await page.getByRole('button', { name: 'Recover access' }).click();
    await expect(page.getByRole('heading', { name: 'Your internet', exact: true })).toBeVisible();
    await page.goto(voucher);
    await expect(page.getByRole('button', { name: 'Recover an existing account' })).toBeVisible();
    await page.getByRole('button', { name: 'View my bundles' }).click();
    await expect(page.locator('.customer-bundles-panel')).toContainText('5 GB');
    expect(writes).toEqual(['/portal-api/recovery']);
  } finally {
    origin.closeAllConnections();
    await new Promise<void>(resolve => origin.close(() => resolve()));
  }
});
