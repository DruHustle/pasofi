import { expect, test, type Page, type Route } from '@playwright/test';
import type { Capabilities, Staff } from '../src/business';
import { openAgentSection } from './agent-menu';

// Synthetic people, sales and API evidence only. These tests pin what an
// administrator and an agent see for work that waits, and where answers appear.
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true, enabled: true, version: '1', kind: 'physical' };
const online = { id: 'dddddddd-1111-4ddd-8ddd-dddddddddddd', name: 'Online', cashSalesApproved: false, enabled: true, version: '1', kind: 'online' };
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [site.id], version: 1, mfaVerified: true, mfaEnrolled: true };
const admin: Staff = { ...agent, staffId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'admin@staff.invalid', displayName: 'Owner', role: 'admin', siteIds: [] };
const newcomer: Staff = { ...agent, staffId: '12121212-1212-4212-8212-121212121212', email: 'new@staff.invalid', displayName: 'Chipo', status: 'pending', role: null, siteIds: [] };
const product = { id: 'week-5gb-v2', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const now = new Date().toISOString(), daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
/** Staff pages use the day in Zimbabwe, wherever the page is opened. */
const shortDay = (value: string) => new Date(value).toLocaleDateString('en-US', { day: 'numeric', month: 'short', timeZone: 'Africa/Harare' });
const saleId = '99999999-9999-4999-8999-999999999999', otherSaleId = '99999999-8888-4999-8999-999999999999';
const refundId = '66666666-6666-4666-8666-666666666666', shiftId = '77777777-7777-4777-8777-777777777777';
const capabilities: Capabilities = {
  demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, inventoryAllocation: true, invoices: true,
  paperCashReceipts: true, voucherCards: true, voucherCardPrinting: true, deliverySms: true, networkAccess: false, mobileCookies: false,
};
const sale = (id = saleId, delivery = 'paper') => ({ id, agentId: agent.staffId, siteId: site.id, siteName: site.name, bundleId: product.id, priceMinor: 100, commissionMinor: 10, commissionBps: 1000,
  currency: 'USD', byteLimit: product.byte_limit, allowanceType: 'metered', validitySeconds: 604800, soldAt: now, startBy: now, delivery, simulation: false,
  payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: now, confirmedBy: agent.staffId } });
const refund = (state = 'requested') => ({ id: refundId, saleId, agentId: agent.staffId, siteName: site.name, bundleId: product.id, amountMinor: 100, currency: 'USD', reason: 'Wrong bundle, voucher not used', state, requestedAt: now, decisionNote: null, auditHead: 'a'.repeat(64), events: [] });
const shift = (changes = {}) => ({ id: shiftId, agentId: agent.staffId, siteId: site.id, currency: 'USD', openingMinor: '500', openedAt: now, closedAt: null, countedMinor: null, expectedMinor: '1500', differenceMinor: null, closeNote: null,
  saleCount: '10', salesMinor: '1000', commissionMinor: '0', refundsMinor: '0', commissionReversedMinor: '0', ...changes });
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const answer = async (route: Route, body: unknown, status = 200) => { await json(route, body, status); return true; };
type Handler = (route: Route, path: string, method: string) => unknown;

async function open(page: Page, handle: Handler = () => false, as: Staff = admin) {
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (await handle(route, path, method) === true) return;
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/staff/session') return json(route, as);
    if (path === '/api/staff/users') return json(route, { users: [admin, agent], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [site, online] });
    if (path === '/api/bundles' || path === '/api/admin/bundles') return json(route, { products: [{ ...product, published: true }], currencies: ['USD'] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: product.id, quantity: 20 }] });
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: [], currencies: ['USD'], nextCursor: null });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [], nextCursor: null });
    if (path === '/api/staff/administration') return json(route, { requests: [] });
    if (path === '/api/admin/network/reviews') return json(route, { reviews: [], hasMore: false, nextOffset: null });
    if (path === '/api/staff/sales') return json(route, { sales: [sale(), sale(otherSaleId, 'sms')], hasMore: false, nextOffset: null });
    if (path === '/api/staff/onesa/availability') return json(route, { origin: null });
    if (path === '/api/admin/voucher-cards/batches') return json(route, { batches: [] });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto('/admin');
}
const go = (page: Page, name: string) => page.locator('#admin-nav').getByRole('button', { name, exact: true }).click();
const openMenu = async (page: Page, name: string) => { await page.getByRole('button', { name: /^Menu · / }).click(); await go(page, name); };
const savedOperations = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('pamofi.operation:')));
const reason = (page: Page) => page.getByRole('textbox', { name: 'Reason', exact: true });
async function expectVerifyInView(page: Page) {
  const verify = page.getByRole('button', { name: 'Verify staff sign-in' });
  await expect(verify).toBeFocused(); await expect(verify).toBeInViewport();
}
/** The bar asks for the authenticator; the answer to it leaves the page. */
async function verifyAndReturn(page: Page) {
  await page.getByRole('button', { name: 'Verify staff sign-in' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('pasofi.staff-return'))).not.toBeNull();
  await page.reload();
}

test('Overview names every person who waits and opens the right page for each', async ({ page }) => {
  await open(page, (route, path) => {
    if (path === '/api/staff/users') return answer(route, { users: [admin, agent, newcomer], nextCursor: null });
    if (path === '/api/staff/cash-refunds') return answer(route, { refunds: [refund(), { ...refund('approved'), id: refundId.replace('6', '5') }], nextCursor: null });
    if (path === '/api/staff/cash-shifts') return answer(route, { shifts: [shift({ openedAt: daysAgo(3) }), shift({ id: shiftId.replace('7', '8') })], currencies: ['USD'], nextCursor: null });
    if (path === '/api/staff/administration') return answer(route, { requests: [{ id: '1', email: 'someone@staff.invalid', revision: 1, kind: 'staff', status: 'pending' }, { id: '2', email: agent.email, revision: 2, kind: 'staff', status: 'active' }] });
    if (path === '/api/admin/network/reviews') return answer(route, { reviews: [{ id: 'a', customerId: 'one' }, { id: 'b', customerId: 'one' }], hasMore: false, nextOffset: null });
    return false;
  });
  const list = page.locator('.attention-list'), since = shortDay(daysAgo(3));
  await expect(list.getByRole('listitem')).toHaveText([
    /^1 customer cannot connect/, /^1 refund to decide/, /^1 person asks for access/, /^Chipo waits for approval/,
    new RegExp(`^Tendai’s cash shift is open since ${since}`), /^1 approved refund: the agent still returns the cash/,
  ]);
  await list.getByRole('button', { name: 'Decide refunds' }).click();
  await expect(page.locator('.admin-page-head h3')).toHaveText('Cash and refunds');
  await go(page, 'Overview');
  // The second step of a new agent opens their own form, with nothing to tick.
  await list.getByRole('button', { name: 'Finish approval for Chipo' }).click();
  await expect(page.getByRole('heading', { name: 'Review Chipo', exact: true })).toBeFocused();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('row').filter({ hasText: agent.email })).toContainText('All sites');
});

test('Overview claims that nothing waits only after every list was read', async ({ page }) => {
  let broken = true;
  await open(page, (route, path) => broken && path === '/api/staff/cash-refunds' ? answer(route, { error: 'unavailable' }, 503) : false);
  const attention = page.getByRole('region', { name: 'Needs attention' });
  await expect(attention.getByRole('alert')).toContainText('Refunds could not be loaded.');
  await expect(attention.getByText('Nothing needs your attention right now.')).toHaveCount(0);
  broken = false;
  await attention.getByRole('button', { name: 'Retry unavailable sections' }).click();
  await expect(attention.getByText('Nothing needs your attention right now.')).toBeVisible();
  await expect(attention.getByRole('alert')).toHaveCount(0);
  const sites = page.getByRole('region', { name: 'Site sales' });
  await expect(sites.getByText('Selling', { exact: true })).toBeVisible(); await expect(sites.getByText('Online purchases', { exact: true })).toBeVisible();
});

test('a refund decision names the agent and survives the sign-in check without a false retry', async ({ page }) => {
  const keys: string[] = []; let verified = false, state = 'requested';
  await open(page, (route, path, method) => {
    if (path === '/api/staff/cash-refunds') return answer(route, { refunds: [refund(state)], nextCursor: null });
    if (path === `/api/admin/cash-refunds/${refundId}/decision` && method === 'POST') {
      keys.push(route.request().headers()['idempotency-key']);
      if (!verified) return answer(route, { error: 'staff_mfa_required' }, 428);
      expect(route.request().postDataJSON()).toEqual({ decision: 'approved', note: 'Voucher is still unused' });
      state = 'approved'; return answer(route, { refund: refund(state) });
    }
    return false;
  });
  await go(page, 'Cash and refunds');
  await expect(page.getByText('5 GB · 7 days · $1.00 · waiting for you', { exact: true })).toBeVisible();
  await expect(page.getByText('Asked by Tendai: Wrong bundle, voucher not used', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Review approval' }).click();
  await page.getByLabel('Your note to the agent').fill('Voucher is still unused');
  const tick = page.getByRole('checkbox', { name: /I have checked this sale/ }), approve = page.getByRole('button', { name: 'Approve and withdraw unused access' });
  await tick.check(); await approve.click();
  await expect(page.getByText('Nothing was sent yet. Confirm it’s you at the top of this page, then press the button again.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send it again' })).toHaveCount(0);
  // The page is still open, so the tick stays. Leaving it for password and code asks for it again.
  await expect(tick).toBeChecked(); expect(await savedOperations(page)).toEqual([]);
  await verifyAndReturn(page); verified = true;
  await expect(page.getByRole('heading', { name: 'Approve refund', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Your note to the agent' })).toHaveValue('Voucher is still unused'); await expect(tick).not.toBeChecked();
  await tick.check(); await approve.click();
  await expect(page.getByText('Approved. Tendai can now return $1.00 to the customer.', { exact: true })).toBeVisible();
  await expect(page.getByText('5 GB · 7 days · $1.00 · approved, the agent returns the cash', { exact: true })).toBeVisible();
  expect(keys).toHaveLength(2);
});

test('stock stopped by the sign-in check comes back filled in, and the answer names the new total', async ({ page }) => {
  let verified = false, quantity = 20; const given: unknown[] = [];
  await open(page, (route, path, method) => {
    if (path === '/api/staff/inventory') return answer(route, { inventory: [{ agentId: agent.staffId, bundleId: product.id, quantity }] });
    if (path !== '/api/admin/inventory/allocations' || method !== 'POST') return false;
    if (!verified) return answer(route, { error: 'staff_mfa_required' }, 428);
    given.push(route.request().postDataJSON()); quantity += 10; return answer(route, { allocationId: saleId, replayed: false }, 201);
  });
  await page.setViewportSize({ width: 375, height: 700 }); await openMenu(page, 'Agent stock');
  await expect(page.locator('.inventory-list').getByText('5 GB · 7 days · $1.00', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(agent.staffId); await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption({ label: '5 GB · 7 days · $1.00' });
  await page.getByLabel('Quantity').fill('10'); await reason(page).fill('Vouchers for the weekend');
  const give = page.getByRole('button', { name: 'Give stock', exact: true });
  await give.click();
  // The next step is the button at the top, so the answer leaves the focus there.
  await expect(page.getByText('Nothing was sent yet.', { exact: false })).toBeVisible(); await expectVerifyInView(page);
  await expect(page.getByLabel('Quantity')).toBeEnabled(); expect(await savedOperations(page)).toEqual([]);
  await verifyAndReturn(page); verified = true;
  await expect(page.locator('.admin-page-head h3')).toHaveText('Agent stock');
  await expect(page.getByRole('combobox', { name: 'Agent', exact: true })).toHaveValue(agent.staffId); await expect(page.getByLabel('Quantity')).toHaveValue('10'); await expect(reason(page)).toHaveValue('Vouchers for the weekend');
  await give.click();
  await expect(page.getByText('Tendai now has 30 of 5 GB · 7 days (10 added).', { exact: true })).toBeFocused();
  expect(given).toEqual([{ agentId: agent.staffId, bundleId: product.id, quantity: 10, reason: 'Vouchers for the weekend' }]);
});

test('voucher cards stopped by the sign-in check come back filled in and are not taken for a saved batch', async ({ page }) => {
  await open(page, (route, path, method) => path === '/api/admin/voucher-cards/batches' && method === 'POST' ? answer(route, { error: 'staff_mfa_required' }, 428) : false);
  await go(page, 'Voucher cards');
  await page.getByRole('combobox', { name: 'Bundle' }).selectOption({ label: '5 GB · 7 days · $1.00' }); await page.getByLabel('Number of cards').fill('30'); await reason(page).fill('Cards for the market');
  await page.getByRole('button', { name: 'Create and print cards' }).click();
  await expect(page.getByText('Nothing was sent yet.', { exact: false })).toBeVisible(); await expectVerifyInView(page);
  await expect(page.getByRole('button', { name: 'Send it again' })).toHaveCount(0); expect(await savedOperations(page)).toEqual([]);
  await verifyAndReturn(page);
  await expect(page.getByLabel('Number of cards')).toHaveValue('30'); await expect(reason(page)).toHaveValue('Cards for the market');
  await expect(page.getByRole('button', { name: 'Create and print cards' })).toBeEnabled();
});

test('a receipt and an SMS status open under the sale that was tapped, for an administrator', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, (route, path) => {
    if (path === `/api/staff/sales/${saleId}/receipt`) return answer(route, { receipt: { sale: sale(), voucher: { id: saleId, code: '', state: 'voided_refund_due' } } });
    if (path === `/api/staff/sales/${otherSaleId}/receipt`) return answer(route, { error: 'unavailable' }, 503);
    if (path === `/api/staff/sales/${otherSaleId}/delivery`) return answer(route, { state: 'submitted', simulation: false, attempts: [] });
    return false;
  });
  await page.getByRole('button', { name: 'Menu · Overview' }).click(); await go(page, 'Sales');
  const first = page.getByRole('row').filter({ hasText: 'New voucher' }), second = page.getByRole('row').filter({ has: page.getByRole('button', { name: 'SMS status' }) }), detail = page.locator('tr.sale-detail');
  await expect(first).toContainText('5 GB · 7 days'); await expect(second).toHaveCount(1);
  await expect(first.getByRole('button', { name: 'SMS status' })).toHaveCount(0);
  await first.getByRole('button', { name: 'View receipt' }).click();
  const receipt = detail.getByRole('heading', { name: 'Customer’s receipt', exact: true });
  await expect(receipt).toBeFocused(); await expect(receipt).toBeInViewport();
  // The long reference is not needed to tell sales apart, so it waits here.
  await expect(detail.getByText(`Sale reference: ${saleId}`, { exact: true })).toBeVisible(); await expect(second).not.toContainText(otherSaleId);
  // Plain words, and no code field when there is no code to give.
  await expect(detail.getByText('Cancelled for a refund. The cash has not been returned yet.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveCount(0); await expect(page.getByText('voided_refund_due')).toHaveCount(0);
  expect(await page.locator('table.stack-table > tbody > tr').evaluateAll(rows => rows.findIndex(row => row.classList.contains('sale-detail')))).toBe(1);
  await detail.getByRole('button', { name: 'Hide receipt' }).click();
  await expect(detail).toHaveCount(0); await expect(first.getByRole('button', { name: 'View receipt' })).toBeFocused();
  await second.getByRole('button', { name: 'SMS status' }).click();
  await expect(detail.getByRole('heading', { name: 'Voucher by SMS', exact: true })).toBeFocused();
  // A failure is reported in the same place.
  await second.getByRole('button', { name: 'View receipt' }).click();
  await expect(detail.getByRole('status')).toBeFocused(); await expect(detail.getByRole('heading', { name: 'Voucher by SMS' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('Paid invoices also lists what customers paid online, page by page', async ({ page }) => {
  const invoice = (index: number, sourceType: string) => ({ id: `11111111-1111-4111-8111-11111111111${index}`, number: `PF-00000${index}`, issuedAt: now, paidAt: now, currency: 'USD', totalMinor: 100 * index, sourceType,
    saleId: sourceType === 'cash' ? saleId : null, orderId: sourceType === 'cash' ? null : otherSaleId, simulation: false, requestedChannel: 'download' });
  const reads: string[] = [];
  await open(page, (route, path) => {
    if (path !== '/api/staff/invoices') return false;
    const { search } = new URL(route.request().url()); reads.push(search);
    return answer(route, search.includes('offset=50') ? { invoices: [invoice(3, 'digital')], hasMore: false, nextOffset: null } : { invoices: [invoice(1, 'cash'), invoice(2, 'digital')], hasMore: true, nextOffset: 50 });
  });
  await go(page, 'Sales');
  await expect(page.getByRole('heading', { name: 'Agents’ cash sales', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Paid invoices', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Paid invoices', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const rows = page.getByRole('list', { name: 'Paid invoices' }).getByRole('listitem');
  await expect(rows).toHaveText([/^\$1\.00 · Cash with an agentPF-000001 · /, /^\$2\.00 · Paid onlinePF-000002 · /]);
  await page.getByRole('button', { name: 'Load more invoices' }).click();
  await expect(rows).toHaveCount(3); await expect(page.getByRole('button', { name: 'Load more invoices' })).toHaveCount(0);
  expect([...new Set(reads)]).toEqual(['?limit=50&offset=0', '?limit=50&offset=50']);
});

test('cash shifts mark a wrong count and a shift that was never closed', async ({ page }) => {
  const closed = (id: string, differenceMinor: string) => shift({ id, closedAt: now, countedMinor: String(1500 + Number(differenceMinor)), differenceMinor, closeNote: 'Counted at the end of the day' });
  await open(page, (route, path) => path === '/api/staff/cash-shifts' ? answer(route, { currencies: ['USD'], nextCursor: null, shifts: [
    shift({ openedAt: daysAgo(2) }), closed('77777777-1111-4777-8777-777777777777', '-300'), closed('77777777-2222-4777-8777-777777777777', '300'), closed('77777777-3333-4777-8777-777777777777', '0')] }) : false);
  await go(page, 'Cash and refunds');
  const rows = page.getByRole('row').filter({ hasText: 'Agent: Tendai' }), since = shortDay(daysAgo(2));
  await expect(rows.nth(0).locator('.status-pill')).toHaveText(`Not closed since ${since}`); await expect(rows.nth(0)).toContainText('$15.00');
  await expect(rows.nth(1).locator('.status-pill')).toHaveText('Short $3.00');
  await expect(rows.nth(2).locator('.status-pill')).toHaveText('Over $3.00');
  await expect(rows.nth(3)).toContainText('Count matches'); await expect(rows.nth(3).locator('.status-pill')).toHaveCount(0);
  await expect(rows.nth(1).getByText('Reference:', { exact: false })).toBeHidden();
  await expect(page.getByText('USD ', { exact: false })).toHaveCount(0);
});

for (const width of [1280, 390, 320]) test(`the ticks above the cash lists stand apart and can be tapped at ${width} px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await open(page, (route, path) => path === '/api/staff/cash-shifts' ? answer(route, { shifts: [shift()], currencies: ['USD'], nextCursor: null }) : path === '/api/staff/cash-refunds' ? answer(route, { refunds: [refund()], nextCursor: null }) : false);
  if (width > 800) await go(page, 'Cash and refunds'); else await openMenu(page, 'Cash and refunds');
  const ticks = page.locator('.workspace-card > .check-label'); await expect(ticks).toHaveCount(2);
  for (const tick of await ticks.all()) {
    const { gap, height } = await tick.evaluate(label => ({ gap: label.getBoundingClientRect().top - label.previousElementSibling!.getBoundingClientRect().bottom, height: label.getBoundingClientRect().height }));
    expect(gap).toBeGreaterThanOrEqual(12); expect(height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('an agent opens a receipt inside its own row, and a refunded sale offers no second refund', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, (route, path) => {
    if (path === '/api/staff/cash-refunds') return answer(route, { refunds: [refund()], nextCursor: null });
    if (path === `/api/staff/sales/${otherSaleId}/receipt`) return answer(route, { receipt: { sale: sale(otherSaleId, 'sms'), voucher: { id: otherSaleId, code: 'PAPERONLYVOUCHER2345', state: 'valid' } } });
    if (path === `/api/staff/sales/${otherSaleId}/delivery`) return answer(route, { state: 'submitted', simulation: false, attempts: [] });
    return false;
  }, agent);
  await openAgentSection(page, 'Recent sales');
  const rows = page.locator('.sale-list > li');
  await expect(rows.nth(0).getByText('Listed under Refunds')).toBeVisible(); await expect(rows.nth(0).getByRole('button', { name: 'Request refund' })).toHaveCount(0);
  await expect(rows.nth(1).getByRole('button', { name: 'Request refund' })).toBeVisible();
  await rows.nth(1).getByRole('button', { name: 'View receipt' }).click();
  await expect(rows.nth(1).getByRole('heading', { name: 'Customer’s receipt', exact: true })).toBeFocused();
  await expect(rows.nth(1).getByText('Not used yet. Give this only to the customer for this sale.', { exact: true })).toBeVisible();
  await expect(page.locator('.private-receipt')).toHaveCount(1);
  await rows.nth(1).getByRole('button', { name: 'SMS status' }).click();
  await expect(rows.nth(1).getByRole('heading', { name: 'Voucher by SMS', exact: true })).toBeFocused(); await expect(page.locator('.private-receipt')).toHaveCount(0);
  await rows.nth(1).getByRole('button', { name: 'Close SMS status' }).click();
  await expect(rows.nth(1).getByRole('button', { name: 'SMS status' })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('closing a shift that the sign-in check stopped keeps the count and asks for the tick again', async ({ page }) => {
  await open(page, (route, path) => path === '/api/staff/cash-shifts' ? answer(route, { shifts: [shift()], currencies: ['USD'], nextCursor: null })
    : path === `/api/staff/cash-shifts/${shiftId}/close` ? answer(route, { error: 'staff_mfa_required' }, 428) : false, agent);
  await openAgentSection(page, 'Cash shifts');
  await page.getByRole('button', { name: 'Count and close' }).click(); await page.getByRole('textbox', { name: 'Counted cash' }).fill('15.00');
  const tick = page.getByRole('checkbox', { name: 'I have counted the cash and confirm this amount.' });
  await tick.check(); await page.getByRole('button', { name: 'Confirm counted cash and close' }).click();
  await expect(page.getByText('Nothing was sent yet.', { exact: false })).toBeVisible(); expect(await savedOperations(page)).toEqual([]);
  await verifyAndReturn(page);
  await expect(page.getByRole('heading', { name: 'Close cash shift', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Counted cash' })).toHaveValue('15.00'); await expect(tick).not.toBeChecked();
});

test('an agent’s refund request comes back from the sign-in check with the name of its sale', async ({ page }) => {
  const sent: unknown[] = []; let verified = false;
  await open(page, (route, path, method) => {
    if (path !== '/api/staff/cash-refunds' || method !== 'POST') return false;
    if (!verified) return answer(route, { error: 'staff_mfa_required' }, 428);
    sent.push(route.request().postDataJSON()); return answer(route, { refund: refund() }, 201);
  }, agent);
  await openAgentSection(page, 'Recent sales'); await page.getByRole('button', { name: 'Request refund' }).first().click();
  const named = page.getByText(/^5 GB · 7 days · \$1\.00 · Kuwadzana/), tick = page.getByRole('checkbox', { name: /I have checked this sale/ }), submit = page.getByRole('button', { name: 'Submit refund for approval' });
  await expect(named).toBeVisible(); await page.getByLabel('Refund reason').fill('Customer chose the wrong bundle');
  await tick.check(); await submit.click();
  await expect(page.getByText('Nothing was sent yet.', { exact: false })).toBeVisible();
  await verifyAndReturn(page); verified = true;
  await expect(named).toBeVisible(); await expect(page.getByLabel('Or enter its sale reference')).toHaveCount(0);
  await expect(page.getByLabel('Refund reason')).toHaveValue('Customer chose the wrong bundle'); await expect(tick).not.toBeChecked();
  await tick.check(); await submit.click();
  await expect(page.getByText('Sent to an administrator. Don’t return any cash until it is approved here.', { exact: true })).toBeVisible();
  expect(sent).toEqual([{ saleId, reason: 'Customer chose the wrong bundle' }]);
});

for (const [who, as, status] of [['an administrator', admin, 401], ['an agent', agent, 401], ['an agent', agent, 403]] as const) test(`a receipt that ${who} may no longer open (${status}) says why and claims nothing about the sales`, async ({ page }) => {
  let ended = false;
  await open(page, (route, path) => ended && path === '/api/staff/session' ? answer(route, { error: status === 401 ? 'unauthorized' : 'staff_access_denied' }, status) : false, as);
  if (as === admin) await go(page, 'Sales'); else await openAgentSection(page, 'Recent sales');
  const view = page.getByRole('button', { name: 'View receipt' }).first();
  await expect(view).toBeVisible(); ended = true; await view.click();
  await expect(page.locator('.admin-panel .feedback')).toBeVisible();
  await expect(page.getByText(/^No (?:cash )?sales|^Loading/)).toHaveCount(0); await expect(view).toHaveCount(0);
});

test('stock that an administrator may no longer give says so', async ({ page }) => {
  let ended = false;
  await open(page, (route, path) => ended && path === '/api/staff/session' ? answer(route, { error: 'staff_access_denied' }, 403) : false);
  await go(page, 'Agent stock');
  await page.getByRole('combobox', { name: 'Agent', exact: true }).selectOption(agent.staffId); await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption({ index: 1 }); await reason(page).fill('Vouchers for the weekend');
  ended = true; await page.getByRole('button', { name: 'Give stock', exact: true }).click();
  await expect(page.locator('.admin-panel > .feedback')).toBeVisible(); await expect(page.getByText('Loading administration…')).toHaveCount(0);
  expect(await savedOperations(page)).toEqual([]);
});

test('a first printer whose answer was lost is added once, with the same request', async ({ page }) => {
  const posts: { key: string; body: Record<string, unknown> }[] = [], printers: unknown[] = [];
  await open(page, async (route, path, method) => {
    if (path === '/api/capabilities') return answer(route, { ...capabilities, receiptPrinting: true });
    if (path.startsWith('/api/staff/print-jobs')) return answer(route, { jobs: [], hasMore: false, nextOffset: null });
    if (path !== '/api/staff/printers') return false;
    if (method !== 'POST') return answer(route, { printers });
    posts.push({ key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() });
    if (posts.length > 1) return answer(route, { printer: printers[0] });
    printers.push({ ...posts[0].body, id: posts[0].key, address: null, deviceStatus: null, deviceStatusAt: null, lastSeenAt: null });
    await route.abort('failed'); return true;
  });
  await go(page, 'Printers'); await page.getByLabel('Printer name').fill('Shop printer');
  const add = page.getByRole('button', { name: 'Add printer' });
  await add.click(); await expect(page.getByText('Shop printer · Default')).toBeVisible();
  await add.click(); await expect(page.getByText('Printer added to this site.', { exact: true })).toBeVisible();
  expect(posts).toHaveLength(2); expect(posts[1]).toEqual(posts[0]); expect(posts[0].body.isDefault).toBe(true);
});

test('long names never push a button out of its card on a small phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const long = { ...agent, displayName: 'Tendai Longname Nhamodzenyika', email: 'tendai.longname.nhamodzenyika@staff.invalid' };
  await open(page, (route, path) => {
    if (path === '/api/staff/users') return answer(route, { users: [admin, long], nextCursor: null });
    if (path === '/api/staff/cash-shifts') return answer(route, { shifts: [shift({ openedAt: daysAgo(3) })], currencies: ['USD'], nextCursor: null });
    if (path === '/api/staff/administration') return answer(route, { requests: [{ id: '1', email: long.email, revision: 1, kind: 'staff', status: 'pending' }] });
    return false;
  });
  const cutOff = () => page.locator('.workspace-card button').evaluateAll(buttons => buttons.filter(button => {
    const box = button.getBoundingClientRect(), card = button.closest('.workspace-card')!.getBoundingClientRect();
    return box.right > card.right || box.height > 80;
  }).map(button => button.textContent));
  await expect(page.getByRole('button', { name: 'Open shifts' })).toBeVisible(); expect(await cutOff()).toEqual([]);
  await openMenu(page, 'Team'); const decline = page.getByRole('button', { name: 'Decline request' });
  await expect(decline).toBeVisible(); expect(await cutOff()).toEqual([]);
  await decline.click(); await expect(page.getByText(`Decline ${long.displayName}’s request?`, { exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Keep', exact: true }).click(); await expect(decline).toBeFocused();
});

test('a decision keeps what the page knew about the sign-in of a person', async ({ page }) => {
  // The answer to a decision does not repeat that this person signs in with the shared sign-in.
  const managed = { ...agent, mfaEnrolled: false, managedSignIn: true }; let version = 1;
  await open(page, (route, path) => {
    if (path === '/api/staff/users') return answer(route, { users: [admin, managed], nextCursor: null });
    if (path === `/api/staff/users/${agent.staffId}/decision`) { const { managedSignIn: _known, ...record } = managed; return answer(route, { ...record, status: route.request().postDataJSON().status, version: ++version }); }
    return false;
  });
  await go(page, 'Team');
  const row = page.getByRole('row').filter({ hasText: agent.email }), save = page.getByRole('button', { name: 'Save staff decision' });
  await expect(row).toContainText('Verified sign-in'); await row.getByRole('button', { name: 'Review access' }).click();
  // Their second factor is not kept here, so this page cannot recover it.
  await expect(page.getByRole('combobox', { name: 'Decision' }).getByRole('option')).toHaveText(['Approve or update access', 'Reject application', 'Disable access', 'Sign out on all devices (lost phone)']);
  await reason(page).fill('Away until January'); await save.click();
  await expect(page.getByText('Saved. Tendai cannot use PasoFi Staff.', { exact: true })).toBeVisible(); await expect(row).toContainText('disabled'); await expect(row).toContainText('Verified sign-in');
  await row.getByRole('button', { name: 'Review access' }).click(); await reason(page).fill('Back at work');
  await expect(page.getByText('This person must complete authenticator setup before approval.')).toHaveCount(0); await expect(save).toBeEnabled(); await save.click();
  await expect(page.getByText('Saved. Tendai can work as an agent after signing in again.', { exact: true })).toBeVisible(); expect(version).toBe(3);
});

test('access history says who decided what, and what changed', async ({ page }) => {
  const approved = { status: 'approved', role: 'agent', siteIds: [site.id] }, stranger = '34343434-3434-4434-8434-343434343434';
  const entry = (number: number, changes: Record<string, unknown>) => ({ id: `56565656-5656-4656-8656-56565656565${number}`, actorStaffId: admin.staffId, targetStaffId: agent.staffId, action: 'decision', reason: `Reason ${number}`, createdAt: now, newVersion: 9 - number, before: null, after: null, ...changes });
  await open(page, (route, path) => {
    if (path === '/api/staff/users') return answer(route, { users: [admin, agent, newcomer], nextCursor: null });
    return path === '/api/staff/audit' && answer(route, { events: [
      entry(1, { before: approved, after: { ...approved, status: 'disabled' } }),
      entry(2, { before: approved, after: { status: 'approved', role: 'support', siteIds: [site.id, online.id] } }),
      entry(3, { before: approved, after: approved }),
      entry(4, { targetStaffId: newcomer.staffId, before: { status: 'pending', role: null, siteIds: [] }, after: approved }),
      entry(5, { targetStaffId: newcomer.staffId, action: 'revoke_sessions', before: approved, after: approved }),
      entry(6, { actorStaffId: stranger, targetStaffId: newcomer.staffId, action: 'mfa_recovery', before: approved, after: { status: 'pending', role: null, siteIds: [] } }),
      entry(7, { targetStaffId: admin.staffId, actorStaffId: null, action: 'bootstrap', after: { status: 'approved', role: 'admin', siteIds: [] } }),
    ], nextCursor: null });
  });
  await go(page, 'Team'); await page.getByRole('button', { name: 'Show access history' }).click();
  const entries = page.locator('.audit-list li');
  await expect(entries.locator('strong')).toHaveText([/^Owner disabled Tendai · /, /^Owner updated the access of Tendai · /, /^Owner updated the access of Tendai · /, /^Owner approved Chipo · /,
    /^Owner signed out Chipo on all devices · /, new RegExp(`^${stranger} started authenticator recovery for Chipo · `), /^Owner was set up as the first administrator · /]);
  // Only what changed is named.
  await expect(entries.nth(1)).toContainText('Role: Support, before: Agent · Sites: Kuwadzana, Online'); await expect(entries.nth(3)).toContainText('Role: Agent');
  for (const quiet of [0, 2, 4, 5]) await expect(entries.nth(quiet)).not.toContainText('Role:');
  await expect(entries.nth(0)).toContainText('Reason 1'); await expect(entries.nth(0)).toContainText('Account: agent@staff.invalid · Version 8');
});

/** A team of three pages. Only the last page has the agent who sold. */
const longTeam = (last: (route: Route) => Promise<unknown> | unknown): Handler => (route, path) => {
  if (path === '/api/staff/sales') return answer(route, { sales: [sale()], hasMore: false, nextOffset: null });
  if (path !== '/api/staff/users') return false;
  const after = new URL(route.request().url()).searchParams.get('after');
  return after === null ? answer(route, { users: [admin], nextCursor: admin.staffId }) : after === admin.staffId ? answer(route, { users: [newcomer], nextCursor: newcomer.staffId }) : last(route);
};
test('every page knows the whole team, however long it is', async ({ page }) => {
  await open(page, longTeam(route => answer(route, { users: [agent], nextCursor: null })));
  await go(page, 'Voucher cards'); await expect(page.getByRole('combobox', { name: 'Agent' }).getByRole('option', { name: /^Tendai/ })).toBeAttached();
  await go(page, 'Sales'); await expect(page.getByRole('row').filter({ hasText: 'New voucher' })).toContainText('Tendai');
  await go(page, 'Team'); await expect(page.getByRole('row').filter({ hasText: agent.email })).toBeVisible(); await expect(page.getByRole('button', { name: 'Load more staff' })).toHaveCount(0);
});
test('a team page that is slow or fails leaves the people who were read, and offers the rest', async ({ page }) => {
  let broken = true, release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await open(page, longTeam(async route => { await held; return broken ? answer(route, { error: 'unavailable' }, 503) : answer(route, { users: [agent], nextCursor: null }); }));
  await go(page, 'Team');
  const row = (person: Staff) => page.getByRole('row').filter({ hasText: person.email }), more = page.getByRole('button', { name: 'Load more staff' });
  await expect(row(admin)).toBeVisible(); await expect(row(newcomer)).toBeVisible(); await expect(more).toHaveCount(0);
  release(); await expect(more).toBeEnabled(); await expect(row(newcomer)).toBeVisible(); await expect(page.locator('.admin-panel > .feedback')).toHaveCount(0);
  broken = false; await more.click(); await expect(row(agent)).toBeVisible(); await expect(more).toHaveCount(0);
});
test('a team without an end is read up to a limit, and the button goes on from there', async ({ page }) => {
  const person = (number: number): Staff => ({ ...agent, staffId: `bbbbbbbb-bbbb-4bbb-8bbb-${String(number).padStart(12, '0')}`, email: `agent-${number}@staff.invalid`, displayName: `Agent ${number}` });
  await open(page, (route, path) => {
    if (path !== '/api/staff/users') return false;
    const next = person(Number(new URL(route.request().url()).searchParams.get('after')?.slice(-12) ?? 0) + 1); return answer(route, { users: [next], nextCursor: next.staffId });
  });
  await go(page, 'Team'); const more = page.getByRole('button', { name: 'Load more staff' });
  const row = (number: number) => page.getByRole('row').filter({ hasText: person(number).email });
  await expect(more).toBeVisible(); await expect(row(20)).toBeVisible(); await expect(row(21)).toHaveCount(0);
  await more.click(); await expect(row(21)).toBeVisible(); await expect(row(22)).toHaveCount(0);
});

test('a bundle code or a site name that is taken says what to change', async ({ page }) => {
  await open(page, (route, path, method) => {
    if (method === 'POST' && path === '/api/admin/bundles') return answer(route, { error: 'bundle_version_immutable' }, 409);
    if (method === 'POST' && path === '/api/admin/sites') return answer(route, { error: 'site_name_taken' }, 409);
    return false;
  });
  await go(page, 'Bundles'); await page.getByLabel('Unique version ID').fill(product.id); await page.getByLabel('Price', { exact: true }).fill('2.00'); await page.getByLabel('Data allowance in GB').fill('5'); await page.getByLabel('Validity in days').fill('7');
  await reason(page).fill('A new price for the week'); await page.getByRole('button', { name: 'Save draft bundle' }).click();
  await expect(page.getByText('This version ID is already used. Choose another one.', { exact: true })).toBeVisible();
  await go(page, 'Sites'); await page.getByLabel('Site name').fill('Kuwadzana'); await page.getByRole('button', { name: 'Create site' }).click();
  await expect(page.getByText('There is already a site with this name. Choose another name.', { exact: true })).toBeVisible();
});

test.describe('on a device far from Zimbabwe', () => {
  test.use({ timezoneId: 'Pacific/Auckland' });
  test('every time an administrator sees is the time in Zimbabwe', async ({ page }) => {
    // 29 December at half past midnight in Harare, almost noon in Auckland, still the 28th in London.
    const night = '2026-12-28T22:30:00Z', closing = '2026-12-29T15:14:00Z', shown = 'Dec 29, 2026, 12:30 AM', shownClosing = 'Dec 29, 2026, 5:14 PM';
    const sold = { ...sale(), soldAt: night, startBy: closing, payment: { ...sale().payment, confirmedAt: night } };
    await open(page, (route, path) => {
      if (path === '/api/capabilities') return answer(route, { ...capabilities, receiptPrinting: true });
      if (path === '/api/staff/sales') return answer(route, { sales: [sold], hasMore: false, nextOffset: null });
      if (path === `/api/staff/sales/${saleId}/receipt`) return answer(route, { receipt: { sale: sold, voucher: { id: saleId, code: 'ABCD-EFGH-JKLM-NPQR', state: 'valid' } } });
      if (path === '/api/staff/cash-shifts') return answer(route, { shifts: [shift({ openedAt: night, closedAt: closing, countedMinor: '1500', differenceMinor: '0', closeNote: 'All counted' })], currencies: ['USD'], nextCursor: null });
      if (path === '/api/staff/cash-refunds') return answer(route, { refunds: [{ ...refund(), requestedAt: night }], nextCursor: null });
      if (path === '/api/staff/printers') return answer(route, { printers: [{ id: shiftId, siteId: site.id, name: 'Shop printer', transport: 'system', address: null, paperWidth: 58, copies: 1, autoPrint: false, isDefault: true, enabled: true, lastSeenAt: night, deviceStatus: null, deviceStatusAt: null }] });
      if (path === '/api/staff/print-jobs') return answer(route, { jobs: [{ id: refundId, siteId: site.id, printerId: shiftId, saleId: null, voucherId: null, requestedBy: agent.staffId, kind: 'test', status: 'confirmed', reprint: false, paperWidth: 58, copies: 1, transport: 'system', createdAt: night, startedAt: night, completedAt: closing, errorCode: null }], hasMore: false, nextOffset: null });
      return false;
    });
    await go(page, 'Sales'); const row = page.getByRole('row').filter({ hasText: 'New voucher' }); await expect(row).toContainText(shown);
    await go(page, 'Cash and refunds'); await expect(page.getByRole('row').filter({ hasText: 'Agent: Tendai' })).toContainText(`Closed · ${shown} to ${shownClosing}`);
    await expect(page.locator('.audit-list li').filter({ hasText: 'Wrong bundle' })).toContainText(shown);
    await go(page, 'Printers'); const job = page.getByRole('row').filter({ hasText: 'Test receipt' }); await expect(job).toContainText(`${shown}Started ${shown}Updated ${shownClosing}`);
    // The person by name, not by a long number.
    await expect(job.getByRole('cell', { name: 'Tendai', exact: true })).toBeVisible(); await expect(job).not.toContainText(agent.staffId);
    expect(await page.evaluate(() => new Date('2026-12-28T22:30:00Z').getHours())).toBe(11);
  });
});
