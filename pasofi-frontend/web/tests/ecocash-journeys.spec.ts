import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { test, expect, type Route } from '@playwright/test';

// The provider has not yet issued a verified merchant identity or incoming-credit
// contract. The page says so in one line, without a number to pay to and without
// opening an unqualified payment route.
const product = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const base = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: false,
  receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false };
function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

for (const mode of ['paused', 'card_available'] as const) {
  test(`EcoCash Pay Merchant and checkout stay pending, shown only without a working card checkout (${mode})`, async ({ page }) => {
    const mutations: string[] = [];
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() !== 'GET') {
        mutations.push(path);
        return json(route, { error: 'no_mutation_allowed' }, 405);
      }
      if (path === '/api/capabilities') return json(route, { ...base,
        paymentCheckout: mode === 'card_available', paymentMode: mode === 'card_available' ? 'sandbox' : 'disabled' });
      if (path === '/api/bundles') return json(route, { products: [product], candidate: false });
      if (path === '/api/sites') return json(route, { sites: [{ id: siteId, name: 'Kuwadzana' }], purchaseContext: purchaseContext([{ id: siteId, name: 'Kuwadzana' }]) });
      if (path === '/api/payments/methods') return json(route, { enabled: true, methods: [{code: 'STRIPE_CARD', name: 'Card',currency: 'USD', minMinor: 50,maxMinor: 50000}] });
      if (path === '/api/help') return json(route, { articles: [] });
      if (['/api/session', '/api/access', '/api/usage', '/api/orders'].includes(path))
        return json(route, { error: 'not_authenticated' }, 401);
      return json(route, { error: 'unavailable' }, 404);
    });
    await page.goto('/#checkout');
    if (mode === 'card_available') {
      // EcoCash is announced in one line; it cannot be chosen before it is live.
      const payment = page.getByRole('group', { name: 'Payment method', exact: true });
      await expect(payment.getByRole('radio')).toHaveCount(1);
      await expect(payment.getByRole('radio', { name: 'Card', exact: true })).toBeChecked();
      await expect(payment.getByText('Coming soon', { exact: true })).toBeVisible();
      await expect(page.getByText('Do not send EcoCash money.', { exact: false })).toHaveCount(0);
      expect(mutations).toEqual([]);
      return;
    }
    await expect(page.getByText('You cannot pay online here yet. Do not send EcoCash money.', { exact: true })).toBeVisible();
    await expect(page.getByRole('main').getByText(/\*151#|07\d{8}/)).toHaveCount(0);
    expect(mutations).toEqual([]);
  });
}
