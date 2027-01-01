import { test, expect, type Page } from '@playwright/test';

const available = { demo: false, paymentMode: 'production', paymentCheckout: true,
  staffSales: true, networkAccess: true, vouchers: true, receiptPairing: true,
  deliverySms: false, mobileCookies: false };

async function fixture(page: Page) {
  let releaseCapability!: () => void;
  const capabilityGate = new Promise<void>(resolve => { releaseCapability = resolve; });
  const state = { capabilityReads: 0, mode: 'unavailable' as 'unavailable' | 'available' | 'held', mutations: [] as string[] };
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (request.method() !== 'GET') {
      state.mutations.push(request.method() + ' ' + path);
      return route.fulfill({ status: 405, json: { error: 'unexpected_mutation' } });
    }
    if (path === '/api/capabilities') {
      state.capabilityReads++;
      const mode = state.mode;
      if (mode === 'held') await capabilityGate;
      return route.fulfill(mode === 'unavailable'
        ? { status: 503, json: { error: 'unavailable' } }
        : { json: available });
    }
    if (path === '/api/bundles') return route.fulfill({ json: { products: [
      { id: 'daily', price_minor: 50, currency: 'USD', byte_limit: '1000000000', validity_seconds: 86400 },
    ], candidate: false } });
    if (path === '/api/help') return route.fulfill({ json: { articles: [] } });
    if (path === '/api/staff/password-reset/availability') return route.fulfill({ json: { enabled: false } });
    // Staff federation accepts only HTTPS origins; the local test server is HTTP.
    if (path === '/api/staff/onesa/availability') return route.fulfill({ json: { origin: 'https://pasofi-staff.example.invalid' } });
    if (path === '/api/onesa/availability') return route.fulfill({ json: { origin: url.origin } });
    return route.fulfill({ status: 401, json: { error: 'not_authenticated' } });
  });
  await page.goto('/');
  await expect(page.locator('.pf-service-status')).toHaveAttribute('data-status', 'unavailable');
  await expect(page.locator('.pf-service-status')).toContainText('Purchases and connection status cannot be confirmed.');
  return { state, releaseCapability };
}

async function expectStaffSignIn(page: Page) {
  await expect(page).toHaveURL(/\/admin$/);
  const staff = page.getByRole('region', { name: 'Staff workspace' });
  await expect(staff.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  await expect(staff.locator('input[type="password"]')).toHaveCount(0);
}

test('explicit Staff entry refreshes a prior service failure once without starting authentication', async ({ page }) => {
  const { state } = await fixture(page);
  const previousReads = state.capabilityReads;
  state.mode = 'available';
  await page.locator('footer').getByRole('button', { name: 'Staff sign-in', exact: true }).click();
  await expectStaffSignIn(page);
  await expect(page.locator('.pf-service-status')).toHaveCount(0);
  expect(state.capabilityReads).toBe(previousReads + 1);
  expect(state.mutations).toEqual([]);
});

test('Sign in stays on the staff page when the sign-in check fails, and works once it answers', async ({ page }) => {
  const { state } = await fixture(page);
  state.mode = 'available';
  let recovered = false;
  await page.route('**/api/staff/onesa/availability', route => recovered
    ? route.fallback()
    : route.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await page.route('https://pasofi-staff.example.invalid/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Staff site</h1>' }));
  await page.locator('footer').getByRole('button', { name: 'Staff sign-in', exact: true }).click();
  const staff = page.getByRole('region', { name: 'Staff workspace' }), signIn = staff.getByRole('button', { name: 'Sign in', exact: true });
  await expect(signIn).toBeEnabled();
  await expect(staff.locator('input[type="password"]')).toHaveCount(0);
  await signIn.click();
  await expect(staff.getByRole('status')).toHaveText('Staff sign-in is unavailable right now. Please try again in a moment.');
  await expect(signIn).toBeEnabled();
  expect(state.mutations).toEqual([]);
  recovered = true;
  await signIn.click();
  await expect(page).toHaveURL('https://pasofi-staff.example.invalid/admin#sign-in');
  expect(state.mutations).toEqual([]);
});

test('Sign in does not wait for a slow check, and the first press counts', async ({ page }) => {
  const { state } = await fixture(page);
  state.mode = 'available';
  let release!: () => void; const slow = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/staff/onesa/availability', async route => { await slow; await route.fallback(); });
  await page.route('https://pasofi-staff.example.invalid/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Staff site</h1>' }));
  await page.goto('/admin');
  const staff = page.getByRole('region', { name: 'Staff workspace' });
  await staff.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(staff.getByRole('button', { name: 'Opening…', exact: true })).toBeDisabled();
  release();
  await expect(page).toHaveURL('https://pasofi-staff.example.invalid/admin#sign-in');
  expect(state.mutations).toEqual([]);
});

test('continued service failure remains visible while Staff sign-in is checked separately', async ({ page }) => {
  const { state } = await fixture(page);
  const previousReads = state.capabilityReads;
  await page.locator('footer').getByRole('button', { name: 'Staff sign-in', exact: true }).click();
  await expectStaffSignIn(page);
  // One check: a first read and two quiet repeats before the failure is shown.
  await expect.poll(() => state.capabilityReads).toBe(previousReads + 3);
  const status = page.locator('.pf-service-status');
  await expect(status).toHaveAttribute('data-status', 'unavailable');
  await expect(status).toContainText('SERVICE STATUS UNAVAILABLE');
  await expect(status).toContainText('Service availability could not be checked. Staff sign-in is checked separately. Retry to check availability.');
  await expect(status.getByRole('button', { name: 'Retry service status', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close staff workspace', exact: true }).click();
  await expect(page).toHaveURL(/#home$/);
  await expect(status).toContainText('Purchases and connection status cannot be confirmed. Retry to check availability.');
  expect(state.capabilityReads).toBe(previousReads + 3);
  expect(state.mutations).toEqual([]);
});

test('Staff entry does not duplicate a service check already in flight or start authentication', async ({ page }) => {
  const { state, releaseCapability } = await fixture(page);
  const previousReads = state.capabilityReads;
  state.mode = 'held';
  try {
    await page.getByRole('button', { name: 'Retry service status', exact: true }).click();
    await expect.poll(() => state.capabilityReads).toBe(previousReads + 1);
    await page.locator('footer').getByRole('button', { name: 'Staff sign-in', exact: true }).click();
    await expectStaffSignIn(page);
    await expect(page.locator('.pf-service-status')).toHaveAttribute('data-status', 'checking');
    expect(state.capabilityReads).toBe(previousReads + 1);
    expect(state.mutations).toEqual([]);
  } finally {
    releaseCapability();
  }
  await expect(page.locator('.pf-service-status')).toHaveCount(0);
  expect(state.capabilityReads).toBe(previousReads + 1);
  expect(state.mutations).toEqual([]);
});

test('a failed service check repeats by itself, quietly, and one at a time', async ({ page }) => {
  await page.clock.install();
  const { state, releaseCapability } = await fixture(page);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1_000));
  const status = page.locator('.pf-service-status'), visible = (hidden: boolean) => page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value }); document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  let reads = state.capabilityReads;
  // While nobody looks, nothing is asked.
  await visible(true); await page.clock.runFor(95_000); expect(state.capabilityReads).toBe(reads);
  // Back on the page: at once, three reads as always, and the page keeps saying what is wrong meanwhile.
  await visible(false); await expect.poll(() => state.capabilityReads).toBe(reads + 1);
  await expect(status).toHaveAttribute('data-status', 'unavailable');
  await page.clock.runFor(600); await expect.poll(() => state.capabilityReads).toBe(reads + 2);
  await page.clock.runFor(1_500); await expect.poll(() => state.capabilityReads).toBe(reads + 3);
  await expect(status).toHaveAttribute('data-status', 'unavailable');
  // The connection is back while an answer is still on its way: no second question.
  state.mode = 'held'; reads = state.capabilityReads;
  await page.evaluate(() => window.dispatchEvent(new Event('online'))); await expect.poll(() => state.capabilityReads).toBe(reads + 1);
  await page.evaluate(() => window.dispatchEvent(new Event('online'))); await visible(false);
  await expect(status.getByRole('button', { name: 'Retry service status', exact: true })).toBeVisible();
  releaseCapability();
  await expect(status).toHaveCount(0); expect(state.capabilityReads).toBe(reads + 1);
  // All is well, so nothing repeats any more.
  await page.clock.runFor(95_000); expect(state.capabilityReads).toBe(reads + 1); expect(state.mutations).toEqual([]);
});

test('Account and the bundles open by themselves once the service answers again', async ({ page }) => {
  await page.clock.install();
  const { state } = await fixture(page);
  let bundles = 0; page.on('request', request => { if (new URL(request.url()).pathname === '/api/bundles') bundles++; });
  await page.goto('/#account');
  await expect(page.getByRole('button', { name: 'Retry account connection', exact: true })).toBeVisible();
  state.mode = 'available';
  await page.clock.runFor(31_000);
  await expect(page.getByRole('region', { name: 'Your account', exact: true }).getByRole('button', { name: /^Sign/ }).first()).toBeVisible();
  await expect(page.locator('.pf-service-status')).toHaveCount(0);
  await expect.poll(() => bundles).toBeGreaterThan(0);
});

test('Sign in is offered while the check of an earlier sign-in hangs, and its late answer changes nothing', async ({ page }) => {
  const { state } = await fixture(page);
  state.mode = 'available';
  let answer!: () => void; const hanging = new Promise<void>(resolve => { answer = resolve; });
  let open!: () => void; const opening = new Promise<void>(resolve => { open = resolve; });
  await page.route('**/api/staff/session', async route => { await hanging; await route.fulfill({ status: 503, json: { error: 'unavailable' } }).catch(() => undefined); });
  await page.route('**/api/staff/onesa/availability', async route => { await opening; await route.fallback(); });
  await page.route('https://pasofi-staff.example.invalid/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Staff site</h1>' }));
  await page.goto('/admin');
  const staff = page.getByRole('region', { name: 'Staff workspace' });
  await staff.getByRole('button', { name: 'Sign in', exact: true }).click({ timeout: 5_000 });
  await expect(staff.getByRole('button', { name: 'Opening…', exact: true })).toBeDisabled();
  answer();
  await page.waitForTimeout(300);
  await expect(staff.getByRole('button', { name: 'Opening…', exact: true })).toBeDisabled();
  await expect(staff.getByRole('button', { name: 'Retry staff connection' })).toHaveCount(0);
  open();
  await expect(page).toHaveURL('https://pasofi-staff.example.invalid/admin#sign-in');
});

test('after a failed check Sign in comes first, and the two buttons do not touch', async ({ page }) => {
  const { state } = await fixture(page);
  state.mode = 'available';
  await page.route('**/api/staff/session', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await page.goto('/admin');
  const staff = page.getByRole('region', { name: 'Staff workspace' });
  for (const width of [320, 375, 412]) {
    await page.setViewportSize({ width, height: 700 });
    const first = (await staff.getByRole('button', { name: 'Sign in', exact: true }).boundingBox())!;
    const second = (await staff.getByRole('button', { name: 'Retry staff connection', exact: true }).boundingBox())!;
    expect(second.y > first.y || second.x > first.x, String(width)).toBe(true);
    expect(Math.max(second.y - first.y - first.height, second.x - first.x - first.width), String(width)).toBeGreaterThanOrEqual(8);
  }
});
