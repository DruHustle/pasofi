import { expect, test, type Page } from '@playwright/test';
import { purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';

// Every way to pay is in view at once, and a wallet is offered only where this
// service takes it, this browser can open it and a card is in it. No request here pays anything.
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Synthetic site' };
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
const android = 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';
const card = { code: 'STRIPE_CARD', name: 'Card or mobile wallet', currency: 'USD', minMinor: 50, maxMinor: 99999999 };
const send = { code: 'ECOCASH_MANUAL', name: 'EcoCash', currency: 'USD', minMinor: 50, maxMinor: 50000 };

const setup = { publishableKey: 'pk_test_SYNTHETICPUBLISHABLE', testMode: true, merchantCountryCode: 'DE', applePayMerchantId: null, googlePay: false };

// `inWallet` is what the wallet itself answers through Stripe: a card is in it, none is, or no answer comes.
async function checkout(page: Page, options: { web?: boolean; applePay?: boolean; ecocash?: boolean; review?: boolean; inWallet?: 'card' | 'nothing' | 'unknown' } = {}) {
  const mutations: string[] = [];
  await page.addInitScript(inWallet => {
    const runtime = window as any; runtime.walletAsked = [];
    runtime.Stripe = (key: string) => ({ _registerWrapper() {}, registerAppInfo() {}, elements: (terms: { mode: string }) => ({ create: (kind: string) => {
      const heard: Record<string, (event?: unknown) => void> = {};
      return { on: (name: string, listener: (event?: unknown) => void) => { heard[name] = listener; }, destroy() {},
        mount: () => { runtime.walletAsked.push(`${key} ${terms.mode} ${kind}`); queueMicrotask(() => inWallet === 'unknown' ? heard.loaderror({}) : heard.ready({ availablePaymentMethods: inWallet === 'card' ? { applePay: !!runtime.ApplePaySession, googlePay: !runtime.ApplePaySession } : undefined })); } };
    } }) });
  }, options.inWallet ?? 'card');
  if (options.applePay !== undefined) await page.addInitScript(ready => { (window as any).ApplePaySession = { canMakePayments: () => ready }; }, options.applePay);
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (route.request().method() !== 'GET') { mutations.push(path); return json({ error: 'no_mutation_allowed' }, 405); }
    if (path === '/api/capabilities') return json({ demo: true, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: false, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: false, ecocashManual: options.ecocash === true, ecocashManualReview: options.review === true });
    if (path === '/api/session') return json({ customerId });
    if (path === '/api/bundles') return json({ products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
    if (path === '/api/sites') return json({ sites: [site], purchaseContext: purchaseContext([site]) });
    if (path === '/api/network/session') return json({ customerId, session: null, purchaseContext: purchaseContext([site]) });
    if (path === '/api/usage') return json(usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/access') return json({ customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/payments/methods') return json({ enabled: true, mode: 'sandbox', simulation: true, methods: [card], ...(options.ecocash ? { manualMethods: [send] } : {}), cardWallets: { web: options.web === true, appleApp: false, googleApp: false, ...(options.web ? { setup } : {}) } });
    if (path === '/api/recovery/status') return json({ configured: false });
    return json({ error: 'not_found' }, 404);
  });
  await page.goto('/#checkout?bundle=flex');
  const payment = page.getByRole('group', { name: 'Payment method', exact: true });
  await expect(payment.getByRole('radio', { name: 'Card', exact: true })).toBeChecked();
  return { payment, mutations };
}
const names = (payment: Awaited<ReturnType<typeof checkout>>['payment']) => payment.locator('label').allTextContents();
const asked = (page: Page) => page.evaluate(() => (window as any).walletAsked as string[]);

test.describe('on an iPhone', () => {
  test.use({ userAgent: iphone, viewport: { width: 390, height: 844 } });
  test('Apple Pay stands next to Card and EcoCash, and each can be chosen', async ({ page }) => {
    const { payment, mutations } = await checkout(page, { web: true, applePay: true, ecocash: true, review: true });
    await expect(payment.locator('label')).toHaveText(['Card', 'Apple Pay', 'EcoCash']);
    await expect(payment.getByText('Coming soon')).toHaveCount(0);
    for (const choice of ['Apple Pay', 'EcoCash', 'Card']) {
      await payment.getByText(choice, { exact: true }).click();
      await expect(payment.getByRole('radio', { name: choice, exact: true })).toBeChecked();
      await expect(payment.locator('input:checked')).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Continue to pay $1.00', exact: true })).toBeEnabled();
    }
    expect(await payment.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(mutations).toEqual([]);
  });
  test('Apple Pay is not promised before the website is set up for it or where the phone cannot use it', async ({ page, context }) => {
    expect(await names((await checkout(page, { web: false, applePay: true })).payment)).toEqual(['Card']);
    expect(await asked(page)).toEqual([]);
    const without = await context.newPage();
    expect(await names((await checkout(without, { web: true, applePay: false })).payment)).toEqual(['Card']);
    expect(await asked(without)).toEqual([]);
  });
  for (const inWallet of ['nothing', 'unknown'] as const) test(`Apple Pay is not offered when its wallet answers: ${inWallet}`, async ({ page }) => {
    const { payment, mutations } = await checkout(page, { web: true, applePay: true, inWallet });
    await expect.poll(() => asked(page)).toEqual([`${setup.publishableKey} payment expressCheckout`]);
    await expect(page.getByRole('button', { name: 'Continue to pay $1.00', exact: true })).toBeEnabled();
    expect(await names(payment)).toEqual(['Card']);
    expect(mutations).toEqual([]);
  });
});

test.describe('on an Android phone', () => {
  test.use({ userAgent: android, viewport: { width: 412, height: 915 } });
  test('Google Pay stands next to Card, and EcoCash is announced until it is live', async ({ page }) => {
    const { payment } = await checkout(page, { web: true });
    await expect(payment.locator('label')).toHaveText(['Card', 'Google Pay']);
    await expect(payment.getByText('Coming soon', { exact: true })).toBeVisible();
    await expect(payment.getByRole('radio', { name: /EcoCash/ })).toHaveCount(0);
  });
});

test('a computer without a wallet shows Card alone, and paused EcoCash is not called coming soon', async ({ page }) => {
  const { payment } = await checkout(page, { web: true, review: true });
  expect(await names(payment)).toEqual(['Card']);
  await expect(payment.getByText('Coming soon')).toHaveCount(0);
});
