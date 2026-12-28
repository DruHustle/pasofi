import { expect, test, type Page, type Route } from '@playwright/test';
import type { Staff } from '../src/business';

// Synthetic staff only. Closing the staff workspace is not signing out: every
// page then says who is signed in and leads back, until they sign out.
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [], version: 1, mfaVerified: true, mfaEnrolled: true };
const capabilities = { demo: false, paymentMode: 'production', paymentCheckout: true, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function start(page: Page, path = '/admin', options: { signedIn?: boolean; staff?: Staff } = {}) {
  const state = { signedIn: options.signedIn ?? true, down: false, sessionReads: 0, signOuts: 0 };
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/staff/session' && request.method() === 'DELETE') { state.signOuts++; state.signedIn = false; return json(route, {}); }
    if (path === '/api/staff/session') {
      state.sessionReads++;
      if (state.down) return json(route, { error: 'service_unavailable' }, 503);
      return state.signedIn ? json(route, options.staff ?? agent) : json(route, { error: 'staff_session_required' }, 401);
    }
    if (path === '/api/staff/onesa/availability') return json(route, { origin: 'https://pasofi-staff.example.invalid' });
    if (path === '/api/onesa/availability') return json(route, { origin: url.origin, signup: true });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/bundles') return json(route, { products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }], candidate: false });
    if (path === '/api/staff/inventory') return json(route, { inventory: [] });
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: [], currencies: ['USD'] });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [] });
    if (path === '/api/staff/sales') return json(route, { sales: [], hasMore: false, nextOffset: null });
    if (path === '/api/help') return json(route, { articles: [] });
    return json(route, { error: 'not_authenticated' }, 401);
  });
  await page.goto(path);
  return state;
}
const workspace = (page: Page) => page.getByRole('region', { name: 'Staff workspace' });
const bar = (page: Page) => page.getByRole('region', { name: 'PasoFi staff' });
const closeWorkspace = (page: Page) => page.getByRole('button', { name: 'Close staff workspace', exact: true }).click();
const signedInAgent = 'Signed in as Tendai · Agent';

for (const width of [320, 390, 820, 1280]) test(`closing the workspace at ${width}px keeps the agent signed in, with the way back on every page`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const state = await start(page);
  await expect(workspace(page).getByText('Tendai')).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  await closeWorkspace(page);
  await expect(bar(page)).toContainText(signedInAgent);
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  for (const name of ['Bundles', 'History', 'Account', 'Home']) {
    await navigation.getByRole('button', { name, exact: true }).click();
    await expect(bar(page)).toContainText(signedInAgent);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await bar(page).getByRole('button', { name: 'Staff workspace' }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(workspace(page).getByText('Tendai')).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  expect(state.signOuts).toBe(0);
});

test('the account menu knows the agent instead of offering sign-up', async ({ page }) => {
  await start(page);
  await expect(workspace(page).getByText('Tendai')).toBeVisible();
  const trigger = page.getByRole('button', { name: 'Your account', exact: true }), menu = page.getByRole('menu');
  await trigger.click();
  await expect(menu.getByRole('status')).toHaveText('Signed in');
  await expect(menu).toContainText('Tendai · Agent');
  await expect(menu.getByRole('menuitem')).toHaveText(['Staff workspace', 'Help']);
  await page.keyboard.press('Escape');
  await closeWorkspace(page);
  await trigger.click();
  await menu.getByRole('menuitem', { name: 'Staff workspace' }).click();
  await expect(workspace(page).getByText('Tendai')).toBeVisible();
});

test('after a new page load the agent is still shown as signed in', async ({ page }) => {
  await start(page);
  await expect(workspace(page).getByText('Tendai')).toBeVisible();
  await page.goto('/');
  await expect(bar(page)).toContainText(signedInAgent);
  // Only the flag is kept: no name, email or staff number.
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toMatch(/Tendai|agent@staff|bbbbbbbb/);
});

test('signing out removes the way back and offers customers their sign-in again', async ({ page }) => {
  const state = await start(page);
  await workspace(page).getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(workspace(page)).toContainText('Signed out.');
  expect(state.signOuts).toBe(1);
  await closeWorkspace(page);
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Your account', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Sign up or sign in' })).toBeVisible();
  await page.goto('/#account');
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
});

test('a sign-in that has run out says so and leads to signing in again', async ({ page }) => {
  const state = await start(page);
  await expect(workspace(page).getByText('Tendai')).toBeVisible();
  state.signedIn = false;
  await page.goto('/');
  await expect(bar(page)).toContainText('Your staff sign-in has ended.');
  await page.getByRole('button', { name: 'Your account', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Sign up or sign in' })).toBeVisible();
  await page.keyboard.press('Escape');
  await bar(page).getByRole('button', { name: 'Sign in again' }).click();
  await expect(workspace(page).getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
});

test('when the sign-in cannot be checked the way back stays', async ({ page }) => {
  const state = await start(page);
  await expect(workspace(page).getByText('Tendai')).toBeVisible();
  state.down = true;
  await page.goto('/');
  await expect(bar(page)).toHaveText(/^PasoFi staff\s*Staff workspace$/);
});

test('signing out in another tab removes the way back here too', async ({ page, context }) => {
  await start(page);
  await expect(workspace(page).getByText('Tendai')).toBeVisible();
  await closeWorkspace(page);
  await expect(bar(page)).toContainText(signedInAgent);
  const other = await context.newPage();
  await start(other);
  await workspace(other).getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(workspace(other)).toContainText('Signed out.');
  await expect(bar(page)).toHaveCount(0);
});

test('someone whose access was taken away can put the staff line away for good', async ({ page }) => {
  const state = await start(page);
  await expect(workspace(page).getByText('Tendai')).toBeVisible();
  // The service answers removed access and a sign-in that ran out alike.
  state.signedIn = false; await page.goto('/');
  await expect(bar(page)).toContainText('Your staff sign-in has ended.');
  await bar(page).getByRole('button', { name: 'Not staff? Hide this' }).click();
  await expect(bar(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible(); await expect(bar(page)).toHaveCount(0);
});

for (const answer of ['done', 'lost'] as const) test(`closing the page while signing out ${answer === 'done' ? 'leaves nobody signed in' : 'asks who is still signed in when the answer is lost'}`, async ({ page }) => {
  const state = await start(page); let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/staff/session', async route => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    await held; return answer === 'done' ? route.fallback() : route.abort('connectionreset');
  });
  await workspace(page).getByRole('button', { name: 'Sign out', exact: true }).click();
  await closeWorkspace(page);
  await expect(bar(page)).toContainText(signedInAgent);
  const reads = state.sessionReads; release();
  if (answer === 'done') { await expect(bar(page)).toHaveCount(0); expect(state.signOuts).toBe(1); }
  else { await expect.poll(() => state.sessionReads).toBeGreaterThan(reads); await expect(bar(page)).toContainText(signedInAgent); }
});

test('customers never meet the staff line or a staff session check', async ({ page }) => {
  const state = await start(page, '/', { signedIn: false });
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign up or sign in' })).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  expect(state.sessionReads).toBe(0);
});
