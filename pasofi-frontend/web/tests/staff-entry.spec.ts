import { test, expect, type Page } from '@playwright/test';

const capabilities = { demo: false, paymentMode: 'production', paymentCheckout: false, staffSales: true, networkAccess: true, vouchers: true, receiptPairing: true, deliverySms: false, mobileCookies: false };
const customer = { customerId: '30000000-0000-4000-8000-000000000001' };
const agent = { staffId: '20000000-0000-4000-8000-000000000001', email: 'agent@example.invalid', displayName: 'Agent One', role: 'agent', status: 'approved', siteIds: [], mfaVerified: true, version: 1 };

async function open(page: Page, session: 'nobody' | 'guest' | 'member', staff = false) {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return session === 'nobody' ? route.fulfill({ status: 401, json: { error: 'not_authenticated' } })
      : route.fulfill({ json: { ...customer, guest: session === 'guest', ...(session === 'member' ? { email: 'customer@example.invalid' } : {}) } });
    if (path === '/api/staff/session') return staff ? route.fulfill({ json: agent }) : route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
    if (path === '/api/capabilities') return route.fulfill({ json: capabilities });
    if (path.endsWith('/bundles')) return route.fulfill({ json: { products: [], candidate: false } });
    if (path.endsWith('/availability')) return route.fulfill({ json: { origin: new URL(route.request().url()).origin, signup: true } });
    return route.fulfill({ json: { access: [], entitlements: [], orders: [], items: [], sites: [], articles: [] } });
  });
}
const account = (page: Page) => page.getByRole('region', { name: 'Your account', exact: true });

for (const session of ['nobody', 'guest'] as const) test(`staff find their sign-in under Account on a phone that never saw staff (${session})`, async ({ page }) => {
  await open(page, session);
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  const entry = account(page).getByRole('button', { name: 'Staff sign-in', exact: true });
  await expect(entry).toBeInViewport({ ratio: 1 });
  expect((await entry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await entry.click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true })).toBeInViewport({ ratio: 1 });
  // Back from the staff page, the entry is still there: nothing has to be remembered for it.
  await page.getByRole('button', { name: 'Close staff workspace' }).click();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await expect(entry).toBeInViewport({ ratio: 1 });
});

test('a signed-in customer has no staff entry among the account things, and every page keeps the one at its end', async ({ page }) => {
  await open(page, 'member');
  await page.goto('/#account');
  await expect(account(page).getByText('customer@example.invalid')).toBeVisible();
  await expect(account(page).getByRole('button', { name: 'Staff sign-in' })).toHaveCount(0);
  for (const screen of ['home', 'bundles', 'history', 'usage', 'account', 'wifi', 'voucher', 'help', 'terms', 'privacy']) {
    await page.goto('/#' + screen);
    await expect(page.locator('footer').getByRole('button', { name: 'Staff sign-in', exact: true }), screen).toBeVisible();
  }
});

test('known staff get the bar above every page instead of a second entry', async ({ page }) => {
  await open(page, 'nobody', true);
  await page.addInitScript(() => localStorage.setItem('pasofi.staffHere', '1'));
  await page.goto('/#account');
  await expect(page.getByRole('region', { name: 'PasoFi staff', exact: true }).getByRole('button', { name: 'Staff workspace' })).toBeInViewport();
  await expect(account(page).getByRole('button', { name: 'Staff sign-in' })).toHaveCount(0);
});

for (const address of ['/admin/', '/Admin', '/staff', '/Staff/', '/agent', '/Agents']) test(`${address} opens the staff page`, async ({ page }) => {
  await open(page, 'nobody');
  await page.goto(address);
  await expect(page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/admin$/);
});

test('other addresses are left alone', async ({ page }) => {
  await open(page, 'nobody');
  await page.goto('/administration');
  await expect(page.getByRole('region', { name: 'Staff workspace' })).toHaveCount(0);
});

for (const check of ['fails', 'hangs'] as const) test(`staff find their sign-in under Account while the service check ${check}`, async ({ page }) => {
  await open(page, 'nobody');
  let answer!: () => void; const hanging = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/capabilities', async route => {
    if (check === 'hangs') await hanging;
    await route.fulfill({ status: 503, json: { error: 'unavailable' } }).catch(() => undefined);
  });
  await page.goto('/#account');
  const entry = page.getByRole('main').getByRole('button', { name: 'Staff sign-in', exact: true }).first();
  await expect(entry).toBeInViewport({ ratio: 1, timeout: 8_000 });
  await entry.click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  answer();
});

test('the entry does not flash up while Account loads', async ({ page }) => {
  await open(page, 'member');
  let answer!: () => void; const slow = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/capabilities', async route => { await slow; await route.fallback(); });
  await page.goto('/#account');
  await expect(page.getByText('Loading…', { exact: true })).toBeVisible();
  await expect(page.locator('.staff-entry')).toBeHidden();
  answer();
  await expect(account(page).getByText('customer@example.invalid')).toBeVisible();
  await expect(page.locator('.staff-entry')).toHaveCount(0);
});

test('the end of the page leaves the entry out where it would lead nowhere new', async ({ page }) => {
  await open(page, 'nobody', true);
  await page.addInitScript(() => localStorage.setItem('pasofi.staffHere', '1'));
  await page.goto('/#home');
  await expect(page.getByRole('region', { name: 'PasoFi staff', exact: true })).toContainText('Signed in as Agent One');
  await expect(page.locator('footer').getByRole('button', { name: 'Staff sign-in' })).toHaveCount(0);
  await open(page, 'nobody');
  await page.goto('/admin');
  await expect(page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.locator('footer').getByRole('button', { name: 'Staff sign-in' })).toHaveCount(0);
});

test('closing the staff page stops a sign-in that is still starting', async ({ page, baseURL }) => {
  await open(page, 'nobody');
  const site = 'https://pasofi-entry.example.invalid';
  // No request reaches the reserved example hostname.
  await page.route(url => url.origin === site && !url.pathname.startsWith('/api/'), async route => {
    const target = new URL(route.request().url()), local = new URL(baseURL!);
    target.protocol = local.protocol; target.host = local.host;
    await route.fulfill({ response: await page.request.get(target.href) });
  });
  let started = 0, visits = 0, answer!: () => void; const slow = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/staff/onesa/start', async route => { started++; await slow; await route.fulfill({ json: { authorizationUrl: 'https://auth.onesa.eu/authorize?state=test', expiresIn: 600 } }); });
  await page.route('https://auth.onesa.eu/**', route => { visits++; return route.fulfill({ contentType: 'text/html', body: '<h1>Synthetic sign-in</h1>' }); });
  await page.goto(site + '/admin');
  await page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.poll(() => started).toBe(1);
  await page.getByRole('button', { name: 'Close staff workspace' }).click();
  await expect(page).toHaveURL(/#home$/);
  const answered = page.waitForResponse('**/api/staff/onesa/start'); answer(); await answered;
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/#home$/); expect(visits).toBe(0);
});
