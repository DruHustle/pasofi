import { readFile } from 'node:fs/promises';
import { test, expect, type Locator, type Page } from '@playwright/test';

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

/** The page's own clock, which moves only when the test says so: a busy computer changes nothing. */
async function stopClock(page: Page) {
  await page.clock.install({ time: new Date('2026-01-05T08:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-05T08:00:01Z'));
}
/** Waits with a stopped clock: a screen that has just been loaded shows a moment later. */
const shown = (page: Page, what: Locator) => expect(async () => { await page.clock.runFor(100); expect(await what.isVisible()).toBe(true); }).toPass();
const accountEntry = (page: Page) => page.locator('.staff-entry').getByRole('button', { name: 'Staff sign-in', exact: true });
/** Holds every answer to `path` until it is let go. */
async function hold(page: Page, path: string) {
  let asked = 0, release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === path, async route => { asked++; await held; await route.fallback().catch(() => undefined); });
  return { release, asked: () => asked };
}

test('on a slow connection the entry comes once and stays while Account goes on loading', async ({ page }) => {
  await stopClock(page); await open(page, 'nobody');
  const service = await hold(page, '/api/capabilities'), session = await hold(page, '/api/session');
  await page.goto('/#account');
  const entry = accountEntry(page);
  await expect(page.getByText('Loading…', { exact: true })).toBeVisible();
  await page.clock.runFor(2_000); await expect(entry).toHaveCount(0);
  // Another press is not another visit.
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await page.clock.runFor(600); await expect(entry).toBeInViewport({ ratio: 1 });
  service.release();
  await shown(page, page.getByText('Checking your account…', { exact: true }));
  await expect(entry).toBeInViewport({ ratio: 1 });
  // It works while the account is still being checked.
  await entry.click(); await expect(page).toHaveURL(/\/admin$/);
  const close = page.getByRole('button', { name: 'Close staff workspace' }); await shown(page, close); await close.click();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await page.clock.runFor(2_600); await expect(entry).toBeInViewport({ ratio: 1 });
  session.release();
  await shown(page, account(page).getByRole('button', { name: 'Sign up or sign in' }));
  await expect(entry).toBeInViewport({ ratio: 1 });
});

test('staff find their sign-in under Account while the account check hangs', async ({ page }) => {
  await stopClock(page); await open(page, 'nobody');
  const session = await hold(page, '/api/session');
  await page.goto('/#account');
  await expect(account(page)).toBeVisible();
  await page.clock.runFor(2_000); await expect(accountEntry(page)).toHaveCount(0);
  await page.clock.runFor(600); await expect(accountEntry(page)).toBeInViewport({ ratio: 1 });
  await shown(page, page.getByText('Checking your account…', { exact: true })); expect(session.asked()).toBeGreaterThan(0);
  await expect(accountEntry(page)).toBeInViewport({ ratio: 1 });
  session.release();
});

test('a new check does not take the entry away from a page that has failed', async ({ page }) => {
  await open(page, 'nobody');
  let failing = true;
  await page.route('**/api/capabilities', route => failing ? route.fulfill({ status: 503, json: { error: 'unavailable' } }) : route.fallback());
  await page.goto('/#account');
  const entry = accountEntry(page);
  await expect(entry).toBeInViewport({ ratio: 1, timeout: 15_000 });
  await stopClock(page); failing = false;
  const service = await hold(page, '/api/capabilities');
  await page.getByRole('button', { name: 'Retry account connection' }).click();
  await expect(page.getByText('Loading…', { exact: true })).toBeVisible();
  // At once, not after another wait.
  expect(await entry.isVisible()).toBe(true);
  service.release();
  await shown(page, account(page).getByRole('button', { name: 'Sign up or sign in' }));
  await expect(entry).toBeInViewport({ ratio: 1 });
});

test('staff find their sign-in under Account when its screen cannot be loaded', async ({ page }) => {
  await open(page, 'nobody');
  await page.route('**/src/CustomerAccess.tsx*', route => route.abort('failed'));
  await page.goto('/#account');
  await expect(page.getByRole('heading', { name: 'Let’s get you back on track.', exact: true })).toBeVisible();
  await accountEntry(page).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('staff find their sign-in in Help, also by searching for themselves', async ({ page }) => {
  await open(page, 'nobody');
  await page.goto('/#help');
  const main = page.getByRole('main'), row = main.getByRole('button', { name: 'Staff sign-in For PasoFi agents and administrators', exact: true });
  // It comes before the answers, as in the app.
  const first = main.getByRole('group').first(); await expect(first).toBeVisible();
  expect((await row.boundingBox())!.y).toBeLessThan((await first.boundingBox())!.y);
  expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const search = page.getByLabel('Find a quick answer');
  const nothing = page.getByText(/No reviewed answer matches/);
  for (const word of ['staff', 'admin', 'staff login', 'administrator']) {
    await search.fill(word); await expect(row, word).toBeVisible();
    await expect(nothing, word).toHaveCount(0);
  }
  for (const word of ['login', 'log in', 'sign in']) { await search.fill(word); await expect(row, word).toBeVisible(); }
  // A customer who looks for an agent is also told that no answer matches.
  for (const word of ['agents near me', 'nearest agent', 'agent phone number']) {
    await search.fill(word); await expect(row, word).toBeVisible(); await expect(nothing, word).toBeVisible();
  }
  // Someone who looks for anything else is not shown it.
  await search.fill('bundle'); await expect(main.getByText('When does my bundle start?')).toBeVisible(); await expect(row).toHaveCount(0);
  await search.fill('zebra'); await expect(page.getByText(/No reviewed answer matches/)).toBeVisible();
  await search.fill('staff'); await row.click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('signed-in staff are not offered a second sign-in in Help', async ({ page }) => {
  await open(page, 'nobody', true);
  await page.addInitScript(() => localStorage.setItem('pasofi.staffHere', '1'));
  await page.goto('/#help');
  await expect(page.getByRole('region', { name: 'PasoFi staff', exact: true })).toContainText('Signed in as Agent One');
  await expect(page.getByText('When does my bundle start?')).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: /Staff sign-in/ })).toHaveCount(0);
});

test('staff whose sign-in is still being checked are not shown a sign-in row in Help that goes again', async ({ page }) => {
  await open(page, 'nobody', true);
  await page.addInitScript(() => localStorage.setItem('pasofi.staffHere', '1'));
  const check = await hold(page, '/api/staff/session');
  await page.goto('/#help');
  await expect(page.getByText('When does my bundle start?')).toBeVisible(); await expect.poll(check.asked).toBeGreaterThan(0);
  const row = page.getByRole('main').getByRole('button', { name: 'Staff sign-in For PasoFi agents and administrators', exact: true });
  await expect(row).toHaveCount(0);
  check.release();
  await expect(page.getByRole('region', { name: 'PasoFi staff', exact: true })).toContainText('Signed in as Agent One'); await expect(row).toHaveCount(0);
});

test('staff whose sign-in has ended find the row in Help', async ({ page }) => {
  await open(page, 'nobody');
  await page.addInitScript(() => localStorage.setItem('pasofi.staffHere', '1'));
  await page.goto('/#help');
  await expect(page.getByRole('region', { name: 'PasoFi staff', exact: true })).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: 'Staff sign-in For PasoFi agents and administrators', exact: true })).toBeVisible();
});

// The live website answers an address it does not know with 404.html; the test server opens the start page instead.
async function unknownAddresses(page: Page) {
  const notFound = await readFile(new URL('../public/404.html', import.meta.url), 'utf8');
  await page.route(url => !['/', '/admin'].includes(url.pathname), route => route.request().isNavigationRequest()
    ? route.fulfill({ status: 404, contentType: 'text/html', body: notFound }) : route.fallback());
}
for (const address of ['/administrator', '/admin/login', '/Staff-Login', '/staff/', '/agents/', '/agentlogin']) test(`${address}, which the website does not know, leads to the staff page`, async ({ page }) => {
  await open(page, 'nobody'); await unknownAddresses(page);
  await page.goto(address, { waitUntil: 'commit' });
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('the page for unknown addresses has the staff sign-in at its end', async ({ page }) => {
  await open(page, 'nobody'); await unknownAddresses(page);
  await page.goto('/pasofi-login');
  await expect(page.getByRole('heading', { name: 'We can’t find that page.' })).toBeVisible();
  await expect(page.getByRole('link').last()).toHaveText('Staff sign-in');
  await page.getByRole('link', { name: 'Staff sign-in', exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('the entry does not flash up while Account loads', async ({ page }) => {
  await stopClock(page); await open(page, 'member');
  let answer!: () => void; const slow = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/capabilities', async route => { await slow; await route.fallback(); });
  await page.goto('/#account');
  await expect(page.getByText('Loading…', { exact: true })).toBeVisible();
  await page.clock.runFor(2_000); await expect(page.locator('.staff-entry')).toHaveCount(0);
  answer();
  await shown(page, account(page).getByText('customer@example.invalid'));
  await expect(page.locator('.staff-entry')).toHaveCount(0);
  // Nor on the next visit, however long the check of a known customer takes.
  const session = await hold(page, '/api/session'), menu = page.getByRole('navigation', { name: 'Main navigation' });
  await menu.getByRole('button', { name: 'Home', exact: true }).click();
  await menu.getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByText('Checking your account…', { exact: true })).toBeVisible();
  await page.clock.runFor(3_000); await expect(page.locator('.staff-entry')).toHaveCount(0);
  session.release();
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

// Staff who press Sign in on the Wi-Fi page arrive at /admin#sign-in. That press counts here, and only once.
async function staffPage(page: Page, baseURL: string, signedIn: () => boolean, fails = false) {
  await open(page, 'nobody');
  const site = 'https://pasofi-entry.example.invalid', state = { site, started: 0, visits: 0 };
  await page.route(url => url.origin === site && !url.pathname.startsWith('/api/'), async route => {
    const target = new URL(route.request().url()), local = new URL(baseURL);
    target.protocol = local.protocol; target.host = local.host;
    await route.fulfill({ response: await page.request.get(target.href) });
  });
  // The workspace is drawn again once these have answered, so they have to be complete.
  const empty = { inventory: { inventory: [] }, sales: { sales: [], hasMore: false, nextOffset: null }, 'cash-shifts': { shifts: [], currencies: ['USD'], nextCursor: null }, 'cash-refunds': { refunds: [], nextCursor: null } };
  for (const [path, json] of Object.entries(empty)) await page.route(`**/api/staff/${path}**`, route => route.fulfill({ json }));
  await page.route('**/api/staff/session', route => signedIn() ? route.fulfill({ json: agent }) : route.fulfill({ status: 401, json: { error: 'not_authenticated' } }));
  await page.route('**/api/staff/onesa/start', route => { state.started++; return fails ? route.fulfill({ status: 503, json: { error: 'service_unavailable' } }) : route.fulfill({ json: { authorizationUrl: 'https://auth.onesa.eu/authorize?state=test', expiresIn: 600 } }); });
  await page.route('https://auth.onesa.eu/**', route => { state.visits++; return route.fulfill({ contentType: 'text/html', body: '<h1>Synthetic sign-in</h1>' }); });
  return state;
}
const staffSignIn = (page: Page) => page.getByRole('region', { name: 'Staff workspace' }).getByRole('button', { name: 'Sign in', exact: true });

test('a press on the Wi-Fi page opens the sign-in page, and a cancelled sign-in does not start it again', async ({ page, baseURL }) => {
  const state = await staffPage(page, baseURL!, () => false);
  await page.goto(state.site + '/admin#sign-in');
  await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible();
  expect(state.started).toBe(1); expect(state.visits).toBe(1);
  // Cancelled: back on the staff page, whose address no longer asks for anything, also after a reload.
  await page.goBack(); await expect(staffSignIn(page)).toBeEnabled(); expect(page.url()).toBe(state.site + '/admin');
  await page.reload(); await expect(staffSignIn(page)).toBeEnabled(); await page.waitForTimeout(1_000);
  expect(state.started).toBe(1); expect(state.visits).toBe(1);
});

test('a sign-in that cannot start says so once and leaves the button', async ({ page, baseURL }) => {
  const state = await staffPage(page, baseURL!, () => false, true);
  await page.goto(state.site + '/admin#sign-in');
  await expect(page.getByText('Staff sign-in is unavailable right now. Please try again in a moment.', { exact: true })).toBeVisible();
  await expect(staffSignIn(page)).toBeEnabled(); await page.waitForTimeout(1_500);
  expect(state.started).toBe(1); expect(state.visits).toBe(0); expect(page.url()).toBe(state.site + '/admin');
});

test('staff who are signed in already just see their workspace', async ({ page, baseURL }) => {
  let here = true; const state = await staffPage(page, baseURL!, () => here);
  await page.goto(state.site + '/admin#sign-in');
  await expect(page.getByRole('region', { name: 'Staff workspace' })).toContainText('Agent One'); await page.waitForTimeout(1_000);
  await expect(page.getByRole('region', { name: 'Staff workspace' })).toContainText('Agent One'); await expect(staffSignIn(page)).toHaveCount(0);
  expect(page.url()).toBe(state.site + '/admin');
  // The wish is over: signing out does not open the sign-in page.
  here = false; await page.reload(); await expect(staffSignIn(page)).toBeEnabled(); await page.waitForTimeout(1_000);
  expect(state.started).toBe(0); expect(state.visits).toBe(0);
});
