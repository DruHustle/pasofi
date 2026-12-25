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
  await page.locator('footer').getByRole('button', { name: 'Staff', exact: true }).click();
  await expectStaffSignIn(page);
  await expect(page.locator('.pf-service-status')).toHaveCount(0);
  expect(state.capabilityReads).toBe(previousReads + 1);
  expect(state.mutations).toEqual([]);
});

test('staff can recover a failed sign-in check without starting authentication or leaving the page', async ({ page }) => {
  const { state } = await fixture(page);
  state.mode = 'available';
  let recovered = false;
  await page.route('**/api/staff/onesa/availability', route => recovered
    ? route.fallback()
    : route.fulfill({ status: 503, json: { error: 'unavailable' } }));
  await page.locator('footer').getByRole('button', { name: 'Staff', exact: true }).click();
  const staff = page.getByRole('region', { name: 'Staff workspace' });
  const retry = staff.getByRole('button', { name: 'Retry staff sign-in check' });
  await expect(retry).toBeEnabled();
  await expect(staff.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
  await expect(staff.locator('input[type="password"]')).toHaveCount(0);
  recovered = true;
  await retry.click();
  await expectStaffSignIn(page);
  await expect(retry).toHaveCount(0);
  expect(state.mutations).toEqual([]);
});

test('continued service failure remains visible while Staff sign-in is checked separately', async ({ page }) => {
  const { state } = await fixture(page);
  const previousReads = state.capabilityReads;
  await page.locator('footer').getByRole('button', { name: 'Staff', exact: true }).click();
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
    await page.locator('footer').getByRole('button', { name: 'Staff', exact: true }).click();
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
