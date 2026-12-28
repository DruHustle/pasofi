import { test, expect, type Page } from '@playwright/test';
import { codeEntry, openAgentSection } from './agent-menu';

// UI contract tests use synthetic staff/API evidence. Only server verification
// may mark a payment paid or a commission earned; these tests never contact Stripe.
const staffId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', otherStaff = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', checkoutId = '11111111-1111-4111-8111-111111111111';
const orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff', token = 'S'.repeat(43);
const handoff = { code: token, url: `https://pasofi.mobile.onesa.eu/#checkout?agentCheckout=${checkoutId}.${token}` };
const product = { id: 'flex', price_minor: 500, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const defaultSite = { id: siteId, name: 'Synthetic agent site', cashSalesApproved: true };
const staff = { staffId, email: 'synthetic-agent@example.invalid', displayName: 'Synthetic agent', status: 'approved', role: 'agent', siteIds: [siteId], version: 1, mfaEnrolled: true, mfaVerified: true };
const capabilities = { demo: false, paymentMode: 'sandbox', paymentCheckout: true, staffSales: false, agentDigitalSales: true, agentCheckoutRecovery: true,
  vouchers: false, receiptPairing: false, cashReceiptRecovery: false, deliverySms: false, networkAccess: false, mobileCookies: false };
const newCheckout = () => ({
  id: checkoutId, orderId: null as string | null, quote: { bundleId: 'flex', siteId, siteName: 'Synthetic agent site', priceMinor: 500, currency: 'USD', byteLimit: product.byte_limit, validitySeconds: product.validity_seconds },
  createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(), paidAt: null as string | null,
  simulation: true, stockState: 'none', status: 'unclaimed', commission: { basisPoints: 1000, amountMinor: 50, currency: 'USD', state: 'unearned' },
});
async function fixture(page: Page, sites = [defaultSite], cashSales = false) {
  const state = { staff: { ...staff, siteIds: sites.map(site => site.id) }, created: false, loseReply: false, selling: true, checkout: newCheckout() };
  const calls = { creates: [] as { key: string; body: unknown }[], details: [] as string[], mutations: [] as string[], inventory: 0 };
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (request.method() !== 'GET') calls.mutations.push(path);
    if (path === '/api/capabilities') return json({ ...capabilities, agentDigitalSales: state.selling, staffSales: cashSales });
    if (path === '/api/help') return json({ articles: [] });
    if (path === '/api/session') return json({ error: 'not_authenticated' }, 401);
    if (path === '/api/staff/session') return json(state.staff);
    if (path === '/api/staff/onesa/availability') return json({ origin: null });
    if (path === '/api/staff/password-reset/availability') return json({ enabled: false });
    if (path === '/api/bundles') return json({ products: [product], candidate: false });
    if (path === '/api/sites' || path === '/api/staff/sites') return json({ sites });
    if (path === '/api/staff/inventory') { calls.inventory++; return json({ inventory: sites.map(site => ({ agentId: staffId, siteId: site.id, siteName: site.name, bundleId: 'flex', quantity: state.checkout.stockState === 'none' ? 5 : 4 })) }); }
    if (path === '/api/staff/sales') return json({ sales: [], hasMore: false, nextOffset: null });
    if (path === '/api/staff/cash-shifts') return json({ shifts: [], currencies: ['USD'] });
    if (path === '/api/staff/cash-refunds') return json({ refunds: [] });
    if (path === '/api/staff/agent-checkouts') {
      if (request.method() === 'GET') return json({ checkouts: state.created ? [state.checkout] : [], hasMore: false, nextOffset: null });
      expect(request.method()).toBe('POST');
      const body = request.postDataJSON() as { siteId: string };
      calls.creates.push({ key: request.headers()['idempotency-key'], body });
      const replayed = state.created; state.created = true;
      const location = sites.find(site => site.id === body.siteId);
      if (!replayed && location) state.checkout.quote = { ...state.checkout.quote, siteId: location.id, siteName: location.name };
      if (state.loseReply) { state.loseReply = false; return route.abort('failed'); }
      return json({ checkout: state.checkout, handoff: state.checkout.status === 'unclaimed' ? handoff : null, replayed });
    }
    if (path === `/api/staff/agent-checkouts/${checkoutId}`) {
      expect(request.method()).toBe('GET'); calls.details.push(checkoutId);
      return json({ checkout: state.checkout, handoff: state.checkout.status === 'unclaimed' ? handoff : null });
    }
    return json({ error: 'unexpected_request' }, 500);
  });
  await page.goto('/admin');
  await openPaymentLinks(page);
  if (sites.length === 1) await expect(page.getByRole('button', { name: 'Create payment link', exact: true })).toBeEnabled();
  return { state, calls };
}
async function openPaymentLinks(page: Page) {
  // The section stays loaded while hidden; its form is enabled once its
  // history read has finished, so a click cannot land while it is busy.
  await openAgentSection(page, 'Payment links');
  await expect(page.getByRole('region', { name: 'Payment links', exact: true })).toBeVisible();
  await expect(page.locator('.agent-digital-sales')).toHaveAttribute('aria-busy', 'false');
}
const selected = (page: Page) => page.locator('[aria-label="Selected card or wallet sale"]');
async function create(page: Page) {
  await page.getByRole('button', { name: 'Create payment link', exact: true }).click();
  await expect(page.getByLabel('Customer payment link', { exact: true })).toHaveValue(handoff.url);
}

for (const minutes of [20, -20]) test(`a phone clock that is ${Math.abs(minutes)} minutes ${minutes > 0 ? 'fast' : 'slow'} neither hides nor extends a payment link`, async ({ page }) => {
  await page.clock.setSystemTime(new Date(Date.now() + minutes * 60_000));
  const { state } = await fixture(page);
  await create(page);
  await expect(page.getByText('Payment link ready.', { exact: false })).toBeVisible();
  await expect(page.getByText('The customer opens it on their own phone. It works for 10 minutes after it was made.', { exact: true })).toBeVisible();
  // Only the service ends it.
  state.checkout.status = 'expired';
  await page.getByRole('button', { name: 'Check this payment' }).click();
  await expect(page.getByLabel('Customer payment link', { exact: true })).toHaveCount(0);
  await expect(selected(page).getByText('Unused link expired', { exact: true })).toBeVisible();
});

test('multi-site agents choose the location for shifts, cash sales and payment links', async ({ page }) => {
  const goromonzi = { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', name: 'Goromonzi', cashSalesApproved: true };
  const { calls } = await fixture(page, [{ ...defaultSite, name: 'Kuwadzana' }, goromonzi], true);
  const cash = page.locator('.sale-card').getByLabel('Selling at'), digital = page.locator('.agent-digital-sales').getByLabel('Selling at');
  const shift = page.getByRole('combobox', { name: 'Site', exact: true });
  const unchosen = async (picker: typeof cash) => { await expect(picker.locator('option')).toHaveCount(3); await expect(picker).toHaveValue(''); };
  await openAgentSection(page, 'Sell');
  await unchosen(cash);
  // A code can be scanned or typed before the agent says where they are.
  await expect(codeEntry(page)).toBeEnabled();
  await cash.selectOption(goromonzi.id);
  await page.getByRole('button', { name: 'Refresh inventory and sales' }).click();
  await expect(cash).toHaveValue(goromonzi.id);
  // One choice covers selling, shifts and payment links.
  await openAgentSection(page, 'Cash shifts');
  await expect(shift).toHaveValue(goromonzi.id);
  await shift.selectOption('');
  await unchosen(shift);
  await page.getByRole('checkbox', { name: 'I have counted the cash and confirm this amount.' }).check();
  await expect(page.getByRole('button', { name: 'Open shift', exact: true })).toBeDisabled();
  await shift.selectOption(goromonzi.id);
  await page.getByRole('button', { name: 'Refresh shifts' }).click();
  await expect(shift).toHaveValue(goromonzi.id);
  await openPaymentLinks(page);
  await expect(digital).toHaveValue(goromonzi.id);
  await digital.selectOption('');
  await expect(page.getByRole('button', { name: 'Create payment link' })).toBeDisabled();
  await digital.selectOption(goromonzi.id);
  await page.getByRole('button', { name: 'Refresh inventory and sales' }).click();
  await expect(digital).toHaveValue(goromonzi.id);
  await create(page);
  expect(calls.creates[0].body).toEqual({ siteId: goromonzi.id, bundleId: 'flex' });
  await expect(selected(page)).toContainText('Goromonzi');
  // The cash sale keeps its chosen site while the agent moves between sections.
  await openAgentSection(page, 'Sell');
  await expect(cash).toHaveValue(goromonzi.id);
});

for (const width of [390, 1280]) test(`agent creates a customer link and QR without charging or adding shift cash at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const f = await fixture(page); await create(page);
  await expect(page.locator('.agent-checkout-qr svg')).toBeVisible();
  await expect(selected(page).getByText('Waiting for customer', { exact: true })).toBeVisible();
  await expect(selected(page).getByText('Commission: $0.50 · Awaiting payment', { exact: true })).toBeVisible();
  expect(f.calls.creates).toHaveLength(1); expect(f.calls.creates[0].body).toEqual({ siteId, bundleId: 'flex' });
  expect(f.calls.creates[0].key).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
  expect(f.calls.mutations).toEqual(['/api/staff/agent-checkouts']);
  expect(await page.evaluate(() => JSON.stringify(sessionStorage) + JSON.stringify(localStorage))).not.toContain(token);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.locator('.agent-digital-sales').screenshot({ path: info.outputPath(`agent-digital-${width}.png`) });
});

test('reload recovers the original unclaimed QR with GET and never creates another link', async ({ page }) => {
  const f = await fixture(page); await create(page); await page.reload(); await openPaymentLinks(page);
  await expect(page.getByLabel('Customer payment link', { exact: true })).toHaveValue(handoff.url); await expect(page.locator('.agent-checkout-qr')).toBeInViewport();
  expect(f.calls.creates).toHaveLength(1); expect(f.calls.details).toContain(checkoutId);
  expect(f.calls.mutations).toEqual(['/api/staff/agent-checkouts']);
  // Once the agent moves on, the earlier customer's code never stands beside the next sale.
  await page.getByRole('button', { name: 'New payment link', exact: true }).click(); await page.reload(); await openPaymentLinks(page);
  await expect(page.getByRole('button', { name: 'Create payment link', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'View payment details', exact: true })).toBeVisible(); await expect(page.locator('.agent-checkout-qr')).toHaveCount(0);
  await page.getByRole('button', { name: 'View payment details', exact: true }).click();
  await expect(page.locator('.agent-checkout-qr')).toBeInViewport(); expect(f.calls.creates).toHaveLength(1);
});

test('a check that failed is no longer reported once a later one succeeds, and the open link stays in view', async ({ page }) => {
  await fixture(page); await create(page);
  let down = true;
  await page.route(`**/api/staff/agent-checkouts/${checkoutId}`, route => down ? route.abort('failed') : route.fallback());
  await page.getByRole('button', { name: 'Check this payment', exact: true }).click();
  const failed = page.getByText('This payment status could not be checked. Do not collect a second payment.', { exact: true });
  await expect(failed).toBeVisible();
  // The same sale is also the first row of the list. Opening it there keeps its QR code.
  await page.getByRole('button', { name: 'View payment details', exact: true }).click();
  await expect(page.getByLabel('Customer payment link', { exact: true })).toHaveValue(handoff.url); await expect(selected(page)).toBeInViewport();
  await expect(failed).toBeVisible();
  // The background check, every five seconds, finds it again.
  down = false; await expect(failed).toHaveCount(0, { timeout: 12_000 });
  await expect(page.getByLabel('Customer payment link', { exact: true })).toHaveValue(handoff.url);
});

test('Refresh leaves a link that is being made to finish', async ({ page }) => {
  const { calls } = await fixture(page);
  let answer = () => {}; const waiting = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/staff/agent-checkouts', async route => { if (route.request().method() === 'POST') await waiting; await route.fallback(); });
  await page.getByRole('button', { name: 'Create payment link', exact: true }).click();
  await expect(page.locator('.agent-digital-sales')).toHaveAttribute('aria-busy', 'true');
  const refresh = page.getByRole('button', { name: 'Refresh inventory and sales', exact: true }); await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(page.getByRole('button', { name: 'New payment link', exact: true })).toBeDisabled();
  answer(); await expect(page.getByLabel('Customer payment link', { exact: true })).toHaveValue(handoff.url);
  expect(calls.creates).toHaveLength(1);
});

test('an ambiguous create response keeps its original owner-scoped key across reload and retry', async ({ page }) => {
  const f = await fixture(page); f.state.loseReply = true;
  await page.getByRole('button', { name: 'Create payment link', exact: true }).click();
  await expect(page.getByText('No answer yet. Try again to get the same link.', { exact: false })).toBeVisible();
  const original = f.calls.creates[0];
  expect(await page.evaluate(id => sessionStorage.getItem(`pamofi.operation:staff:${id}:agent-checkout`), staffId)).toContain(original.key);
  await page.reload(); await openPaymentLinks(page);
  await expect(page.getByText('One link is not confirmed yet.', { exact: false })).toBeVisible();
  expect(f.calls.creates).toHaveLength(1);
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByText('The original payment link was recovered.', { exact: false })).toBeVisible();
  expect(f.calls.creates).toHaveLength(2); expect(f.calls.creates[1]).toEqual(original);
  expect(await page.evaluate(id => sessionStorage.getItem(`pamofi.operation:staff:${id}:agent-checkout`), staffId)).toBeNull();
});

test('changed staff ownership is rejected before creating or saving a sale request', async ({ page }) => {
  const f = await fixture(page); f.state.staff = { ...staff, staffId: otherStaff, version: 2 };
  await page.getByRole('button', { name: 'Create payment link', exact: true }).click();
  await expect(page.locator('.agent-digital-sales').getByText('Your session or verification has expired.', { exact: false })).toBeVisible();
  expect(f.calls.creates).toHaveLength(0); expect(f.calls.mutations).toHaveLength(0);
  expect(await page.evaluate(id => sessionStorage.getItem(`pamofi.operation:staff:${id}:agent-checkout`), staffId)).toBeNull();
  await expect(page.locator('.agent-checkout-qr')).toHaveCount(0);
});

test('verified status drives pending, earned, and reversed commission without an agent payment action', async ({ page }) => {
  const f = await fixture(page); await create(page);
  f.state.checkout = { ...f.state.checkout, status: 'payment_pending', stockState: 'reserved', orderId };
  await page.getByRole('button', { name: 'Check this payment', exact: true }).click();
  await expect(selected(page).getByText('Payment awaiting confirmation', { exact: true })).toBeVisible();
  await expect(selected(page).getByText('Commission: $0.50 · Awaiting payment', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Customer payment link', { exact: true })).toHaveCount(0);
  await expect(selected(page).getByText('One bundle is held while this payment is checked.', { exact: false })).toBeVisible();
  f.state.checkout = { ...f.state.checkout, status: 'paid', stockState: 'consumed', paidAt: new Date().toISOString(), commission: { ...f.state.checkout.commission, state: 'earned' } };
  await page.getByRole('button', { name: 'Check this payment', exact: true }).click();
  await expect(selected(page).getByText('Payment verified', { exact: true })).toBeVisible();
  await expect(selected(page).getByText('Commission: $0.50 · Earned', { exact: true })).toBeVisible();
  f.state.checkout = { ...f.state.checkout, status: 'reversed', commission: { ...f.state.checkout.commission, state: 'reversed' } };
  await page.getByRole('button', { name: 'Check this payment', exact: true }).click();
  await expect(selected(page).getByText('Payment reversed', { exact: true })).toBeVisible();
  await expect(selected(page).getByText('Commission: $0.50 · Reversed', { exact: true })).toBeVisible();
  expect(f.calls.creates).toHaveLength(1); expect(f.calls.mutations).toEqual(['/api/staff/agent-checkouts']);
  await expect.poll(() => f.calls.inventory).toBeGreaterThan(1);
});

test('pausing new sales retains status recovery and keeps new link creation disabled', async ({ page }) => {
  const f = await fixture(page); await create(page); f.state.selling = false; await page.reload(); await openPaymentLinks(page);
  await expect(page.getByText('New card and wallet sales are paused.', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Customer payment link', { exact: true })).toHaveValue(handoff.url);
  await page.getByRole('button', { name: 'Check this payment', exact: true }).click();
  await page.getByRole('button', { name: 'New payment link', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Create payment link', exact: true })).toBeDisabled();
  expect(f.calls.creates).toHaveLength(1);
});
