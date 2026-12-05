// Real Onesa sign-in journeys, run by pasofi-backend/local-tools/onesa-signin-lab/run.mjs.
// Identity routes reach the real identity service, which signs people in
// against a local fake of the managed Onesa issuer. Everything else the
// screens read (bundles, usage, orders…) is answered here, so no other
// service, payment provider or router is involved.
import { randomBytes } from 'node:crypto';
import { test, expect, type Page, type Route } from '@playwright/test';
import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';

const issuer = process.env.PAMOFI_ONESA_LAB_ISSUER!;
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const identityRoute = /^\/api\/(?:session|onesa\/|recovery|handoff|staff\/)/;
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

test.beforeAll(() => { if (!issuer) throw Error('Run through pasofi-backend/local-tools/onesa-signin-lab/run.mjs'); });

async function services(page: Page) {
  const seen = { customerId: '' };
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === '/api/session') {
      const response = await route.fetch();
      if (route.request().method() === 'GET' && response.ok()) seen.customerId = (await response.json()).customerId ?? seen.customerId;
      return route.fulfill({ response });
    }
    if (identityRoute.test(path)) return route.fallback();
    const sites = [{ id: siteId, name: 'Lab hotspot' }];
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }], candidate: false });
    if (path === '/api/sites') return json(route, { sites, purchaseContext: purchaseContext(sites) });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/network/session') return json(route, { customerId: seen.customerId, session: null, purchaseContext: purchaseContext(sites) });
    if (path === '/api/network/sites') return json(route, { accessPoints: [] });
    if (path === '/api/access') return json(route, { customerId: seen.customerId, entitlements: [] });
    if (path === '/api/usage' && url.searchParams.get('view') === 'activity') return json(route, accountActivity(seen.customerId));
    if (path === '/api/usage') return json(route, usageSnapshot('0', { customerId: seen.customerId }));
    if (path === '/api/orders') return json(route, { customerId: seen.customerId, orders: [] });
    return json(route, { error: 'not_in_lab' }, 404);
  });
  return seen;
}
const session = async (page: Page) => {
  const response = await page.request.get('/api/session');
  return { status: response.status(), customerId: response.ok() ? (await response.json()).customerId as string : null };
};
async function chooseAtOnesa(page: Page, persona: string) {
  await page.waitForURL(url => url.href.startsWith(issuer + 'authorize'));
  await expect(page.getByRole('heading', { name: 'Fake Onesa sign-in' })).toBeVisible();
  await page.getByRole('button', { name: persona, exact: true }).click();
}
async function signIn(page: Page, persona: string) {
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await chooseAtOnesa(page, persona);
  await page.waitForURL(url => url.hash === '#account');
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
}
async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  // Signing out returns to Home with no account open.
  await page.waitForURL(url => url.hash === '#home' || url.hash === '');
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
  expect((await session(page)).status).toBe(401);
}

test('a first-time Onesa customer signs in to Account and signs out', async ({ page }) => {
  await services(page);
  await page.goto('/#account');
  expect((await session(page)).status).toBe(401);
  await signIn(page, 'New customer (first sign-in)');
  const signedIn = await session(page);
  expect(signedIn.status).toBe(200);
  expect(signedIn.customerId).toMatch(/^[0-9a-f-]{36}$/);
  await signOut(page);
});

test('a returning customer reaches the same PasoFi account each time', async ({ page }) => {
  await services(page);
  await signIn(page, 'Returning customer');
  const first = (await session(page)).customerId;
  await signOut(page);
  await signIn(page, 'Returning customer');
  expect((await session(page)).customerId).toBe(first);
  await signOut(page);
});

test('a guest keeps this browser\'s purchases by signing in', async ({ page }) => {
  await services(page);
  await page.goto('/#account');
  // The same guest session the app makes before a guest purchase.
  const created = await page.request.post('/api/session', { headers: { origin: new URL(page.url()).origin, 'Idempotency-Key': randomBytes(32).toString('base64url') } });
  expect(created.ok(), await created.text()).toBe(true);
  const guest = (await session(page)).customerId;
  await page.reload();
  await page.getByRole('button', { name: 'Keep these purchases', exact: true }).click();
  await chooseAtOnesa(page, 'New customer (first sign-in)');
  await page.waitForURL(url => url.hash === '#account');
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  expect((await session(page)).customerId).toBe(guest);
  await signOut(page);
});

test('an Onesa account without PasoFi access is not signed in', async ({ page }) => {
  await services(page);
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await chooseAtOnesa(page, 'Onesa account without PasoFi access');
  await expect(page.locator('body[data-state="failed"]')).toBeAttached();
  expect((await session(page)).status).toBe(401);
});

test('cancelling at Onesa returns without signing in', async ({ page }) => {
  await services(page);
  await page.goto('/#account');
  await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  await chooseAtOnesa(page, 'Cancel sign-in');
  await expect(page.locator('body[data-state="failed"]')).toBeAttached();
  expect((await session(page)).status).toBe(401);
});

for (const [persona, role] of [['PasoFi administrator', 'admin'], ['PasoFi agent', 'agent']] as const) {
  test(`a bound ${role} signs in to PasoFi Staff through Onesa`, async ({ page }) => {
    await services(page);
    await page.goto('/admin');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await chooseAtOnesa(page, persona);
    await page.waitForURL(url => url.pathname === '/admin');
    const staff = await page.request.get('/api/staff/session');
    expect(staff.status(), await staff.text()).toBe(200);
    expect(JSON.stringify(await staff.json())).toContain(`"${role}"`);
  });
}

test('an agent without a PasoFi staff record does not get staff access', async ({ page }) => {
  await services(page);
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await chooseAtOnesa(page, 'Agent without a PasoFi staff record');
  await page.waitForURL(url => url.pathname === '/admin' || url.pathname === '/onesa-callback.html');
  const staff = await page.request.get('/api/staff/session');
  const body = staff.ok() ? JSON.stringify(await staff.json()) : '';
  expect(body).not.toMatch(/"status":"approved"/);
});
