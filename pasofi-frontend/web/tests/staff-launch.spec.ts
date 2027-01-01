import { expect, test, type Page, type Route } from '@playwright/test';
import type { Capabilities, Staff } from '../src/business';
import { codeEntry, enterCode, openAgentSection, sellingAt, scanButton } from './agent-menu';

// Synthetic staff and API evidence only. These tests pin what staff see and what
// the browser sends; the service keeps every financial decision.
const kuwadzana = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true };
const goromonzi = { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', name: 'Goromonzi', cashSalesApproved: true };
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [kuwadzana.id, goromonzi.id], version: 1, mfaVerified: true, mfaEnrolled: true };
const admin: Staff = { ...agent, staffId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'admin@staff.invalid', displayName: 'Owner', role: 'admin', siteIds: [] };
const product = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const capabilities: Capabilities = {
  demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, cashReceiptRecovery: true,
  paperCashReceipts: true, voucherCards: true, voucherCardPrinting: true, deliverySms: false, networkAccess: false, mobileCookies: false,
};
const now = new Date().toISOString(), saleId = '99999999-9999-4999-8999-999999999999', shiftId = '77777777-7777-4777-8777-777777777777';
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const shift = (siteId: string, expectedMinor = '1500') => ({ id: shiftId, agentId: agent.staffId, siteId, currency: 'USD', openingMinor: '500', openedAt: now, closedAt: null,
  countedMinor: null, expectedMinor, differenceMinor: null, closeNote: null, saleCount: '10', salesMinor: '1000', commissionMinor: '0', refundsMinor: '0', commissionReversedMinor: '0' });
const sale = { id: saleId, agentId: agent.staffId, siteId: goromonzi.id, siteName: 'Goromonzi', bundleId: 'flex', priceMinor: 100, commissionMinor: 0, commissionBps: 0,
  currency: 'USD', byteLimit: '5000000000', allowanceType: 'metered', validitySeconds: 604800, soldAt: now, startBy: now, delivery: 'paper', simulation: false,
  payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: now, confirmedBy: agent.staffId } };

type Handler = (route: Route, path: string, method: string) => unknown;
/** Agent routes. `handle` may answer first by returning true or a promise of true. */
async function agentPage(page: Page, handle: Handler = () => false, start: { staff?: Staff; shifts?: unknown[]; caps?: Partial<Capabilities> } = {}) {
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (await handle(route, path, method) === true) return;
    if (path === '/api/capabilities') return json(route, { ...capabilities, ...start.caps });
    if (path === '/api/staff/session') return json(route, start.staff ?? agent);
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [kuwadzana, goromonzi] });
    if (path === '/api/bundles') return json(route, { products: [product] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: 'flex', quantity: 3 }] });
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: start.shifts ?? [], currencies: ['USD'] });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [] });
    if (path === '/api/staff/sales') return json(route, { sales: [sale], hasMore: false, nextOffset: null });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto('/admin');
}
const answer = async (route: Route, body: unknown, status = 200) => { await json(route, body, status); return true; };
const confirmSale = (page: Page) => page.getByRole('button', { name: 'Confirm cash and issue voucher', exact: true });
const cashTick = (page: Page) => page.getByRole('checkbox', { name: /^I have received/ });
const savedOperations = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('pamofi.operation:')));

test('Sell starts at the only open shift with a walk-in voucher and one site choice', async ({ page }) => {
  await agentPage(page, undefined, { shifts: [shift(goromonzi.id)] });
  await expect(page.getByText('Shift open', { exact: true })).toBeVisible();
  await expect(sellingAt(page)).toHaveValue(goromonzi.id);
  await expect(page.getByLabel('Or sell a new voucher')).toHaveValue('flex');
  await expect(cashTick(page)).not.toBeChecked();
  await cashTick(page).check();
  await sellingAt(page).selectOption(kuwadzana.id);
  await expect(cashTick(page)).not.toBeChecked();
  await expect(page.getByText('You have no open shift at Kuwadzana.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Open a shift', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Site', exact: true })).toHaveValue(kuwadzana.id);
  await expect(page.getByRole('button', { name: 'Open shift', exact: true })).toBeDisabled();
});

test('Back returns to the previous staff section', async ({ page }) => {
  await agentPage(page);
  const heading = page.locator('.admin-page-head h3');
  await expect(heading).toHaveText('Sell');
  await openAgentSection(page, 'Cash shifts'); await openAgentSection(page, 'Refunds');
  await page.goBack(); await expect(heading).toHaveText('Cash shifts');
  await page.goBack(); await expect(heading).toHaveText('Sell');
  await page.goForward(); await expect(heading).toHaveText('Cash shifts');
  await expect(page).toHaveURL(/\/admin$/);
});

test('a time-only refusal clears the sale so the agent can sell something else', async ({ page }) => {
  await agentPage(page, (route, path, method) => path === '/api/staff/sales' && method === 'POST' ? answer(route, { error: 'time_only_site_unavailable' }, 409) : false, { shifts: [shift(goromonzi.id)] });
  await cashTick(page).check(); await confirmSale(page).click();
  await expect(page.getByText('No sale was recorded.', { exact: false })).toBeVisible();
  expect(await savedOperations(page)).toEqual([]);
  await expect(sellingAt(page)).toBeEnabled();
});

test('signing out with an unconfirmed sale warns first and keeps the saved request', async ({ page }) => {
  let logouts = 0;
  await agentPage(page, async (route, path, method) => {
    if (path === '/api/staff/sales' && method === 'POST') { await route.abort('failed'); return true; }
    // No customer account is signed in on this phone.
    if (path === '/api/session') return answer(route, { error: 'not_authenticated' }, 401);
    if (path === '/api/staff/session' && method === 'DELETE') { logouts++; return answer(route, {}); }
    return false;
  }, { shifts: [shift(goromonzi.id)] });
  await cashTick(page).check(); await confirmSale(page).click();
  await expect.poll(() => savedOperations(page)).toHaveLength(1);
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('hasn’t confirmed a voucher sale yet');
  await page.getByRole('button', { name: 'Stay signed in' }).click();
  expect(logouts).toBe(0); expect(await savedOperations(page)).toHaveLength(1);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out anyway' }).click();
  await expect.poll(() => logouts).toBe(1);
  await expect.poll(() => savedOperations(page)).toEqual([]);
});

test('an ended staff session offers a sign-in button instead of only a message', async ({ page }) => {
  let ended = false;
  await agentPage(page, (route, path) => ended && path === '/api/staff/session' ? answer(route, { error: 'not_authenticated' }, 401) : false);
  await openAgentSection(page, 'Cash shifts');
  await expect(page.getByRole('button', { name: 'Refresh shifts' })).toBeEnabled();
  ended = true;
  await page.getByRole('button', { name: 'Refresh shifts' }).click();
  await expect(page.getByRole('button', { name: 'Sign in again' })).toBeVisible();
});

test('refreshing after the sign-in ended explains it and keeps the open section', async ({ page }) => {
  let ended = false;
  await agentPage(page, (route, path) => ended && path === '/api/staff/session' ? answer(route, { error: 'not_authenticated' }, 401) : false);
  await openAgentSection(page, 'Cash shifts');
  await expect(page.getByRole('button', { name: 'Refresh shifts' })).toBeEnabled();
  ended = true;
  // An approved agent has one Refresh on each page, and no second one beside their name.
  await expect(page.getByRole('button', { name: 'Refresh staff access' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Refresh shifts' }).click();
  await expect(page.getByRole('alert')).toContainText('Your staff sign-in has ended');
  await expect(page.getByRole('button', { name: 'Sign in again' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh shifts' })).toBeVisible();
});

test('closing a shift prefills the note only for a matching count and still needs the count confirmed', async ({ page }) => {
  let body: unknown, reads = 0, failReads = false;
  await agentPage(page, async (route, path, method) => {
    if (path === `/api/staff/cash-shifts/${shiftId}/close`) { body = route.request().postDataJSON(); failReads = true;
      return answer(route, { shift: { ...shift(goromonzi.id), closedAt: new Date().toISOString(), countedMinor: '1500', differenceMinor: '0', closeNote: 'Counted cash matches the expected amount.' } }); }
    if (path === '/api/staff/cash-shifts' && method === 'GET') { reads++; return failReads ? answer(route, { error: 'service_unavailable' }, 503) : answer(route, { shifts: [shift(goromonzi.id)], currencies: ['USD'] }); }
    return false;
  });
  await expect(page.getByText('Shift open', { exact: true })).toBeVisible();
  const before = reads;
  await openAgentSection(page, 'Cash shifts');
  await expect.poll(() => reads).toBeGreaterThan(before);
  await page.getByRole('button', { name: 'Count and close' }).click();
  const note = page.getByRole('textbox', { name: 'Note', exact: true });
  await page.getByRole('textbox', { name: 'Counted cash', exact: true }).fill('14.00');
  await expect(page.getByText('Short $1.00. Explain it in the note.')).toBeVisible(); await expect(note).toHaveValue('');
  await page.getByRole('textbox', { name: 'Counted cash', exact: true }).fill('15.00');
  await expect(note).toHaveValue('Counted cash matches the expected amount.');
  await page.getByRole('textbox', { name: 'Counted cash', exact: true }).fill('15.50'); await expect(note).toHaveValue('');
  await page.getByRole('textbox', { name: 'Counted cash', exact: true }).fill('15.00'); await expect(note).toBeEditable();
  const close = page.getByRole('button', { name: 'Confirm counted cash and close' });
  await expect(close).toBeDisabled();
  await page.getByRole('checkbox', { name: 'I have counted the cash and confirm this amount.' }).check(); await close.click();
  // The write succeeded. A failed reload must not turn it into an unconfirmed request.
  await expect(page.getByText('Shift closed. Your count is saved.', { exact: true })).toBeVisible();
  await expect(page.getByText('Cash shifts could not be refreshed.', { exact: false })).toBeVisible();
  // The closed shift is known without the reload, here and on Sell.
  await expect(page.getByRole('button', { name: 'Count and close' })).toHaveCount(0);
  expect(body).toEqual({ countedMinor: 1500, note: 'Counted cash matches the expected amount.' });
  expect(await savedOperations(page)).toEqual([]);
});

test('a refund starts from its sale and a refused request never blocks the next one', async ({ page }) => {
  const bodies: unknown[] = [];
  await agentPage(page, (route, path, method) => {
    if (path !== '/api/staff/cash-refunds' || method !== 'POST') return false;
    bodies.push(route.request().postDataJSON());
    return answer(route, { error: 'refund_sale_unavailable' }, 409);
  });
  await openAgentSection(page, 'Refunds');
  // Nothing is asked before the sale is known; it is picked from the list or its reference is typed.
  const reference = page.getByLabel('Or enter its sale reference');
  await expect(page.getByLabel('Refund reason')).toHaveCount(0);
  await page.getByRole('button', { name: 'Choose the sale', exact: true }).click();
  await page.getByRole('button', { name: 'Request refund', exact: true }).click();
  await expect(page.locator('.admin-page-head h3')).toHaveText('Refunds');
  await expect(page.getByText('5 GB · 7 days · $1.00 · Goromonzi', { exact: false })).toBeVisible(); await expect(reference).toHaveCount(0);
  await page.getByRole('button', { name: 'Choose another sale', exact: true }).click();
  await expect(page.locator('.admin-page-head h3')).toHaveText('Recent sales');
  await page.reload(); await openAgentSection(page, 'Refunds');
  const tick = page.getByRole('checkbox', { name: 'I have checked this sale and confirm the recorded reason.' });
  const submit = page.getByRole('button', { name: 'Submit refund for approval' });
  await reference.fill('9999'); await page.getByLabel('Refund reason').fill('Customer returned the unused voucher.');
  await tick.check(); await submit.click();
  await expect(page.getByText('Enter the full sale reference.', { exact: false })).toBeVisible();
  expect(bodies).toEqual([]);
  await reference.fill(saleId); await tick.check(); await submit.click();
  await expect(page.getByText('No cash sale of yours matches that reference.', { exact: false })).toBeVisible();
  expect(bodies).toEqual([{ saleId, reason: 'Customer returned the unused voucher.' }]);
  expect(await savedOperations(page)).toEqual([]);
  await expect(reference).toBeEnabled(); await expect(page.getByText('One refund step has no answer yet')).toHaveCount(0);
});

test('what the service said about a refund is gone when the shift page is shown or read again', async ({ page }) => {
  await agentPage(page, (route, path) => path === `/api/staff/cash-shifts/${shiftId}/close` ? answer(route, { error: 'refund_payout_pending' }, 409) : false, { shifts: [shift(goromonzi.id)] });
  const old = page.getByText('A cash refund is reserved against this shift. Complete its cash return before closing the shift.', { exact: true });
  const tryToClose = async () => {
    await page.getByRole('button', { name: 'Count and close' }).click(); await page.getByRole('textbox', { name: 'Counted cash', exact: true }).fill('15.00');
    await page.getByRole('checkbox', { name: 'I have counted the cash and confirm this amount.' }).check(); await page.getByRole('button', { name: 'Confirm counted cash and close' }).click(); await expect(old).toBeVisible();
  };
  await openAgentSection(page, 'Cash shifts'); await tryToClose();
  // The agent returns the cash under Refunds and comes back.
  await openAgentSection(page, 'Refunds'); await expect(old).toBeHidden(); await openAgentSection(page, 'Cash shifts');
  await expect(page.getByRole('button', { name: 'Count and close' })).toBeEnabled(); await expect(old).toHaveCount(0);
  // Or the list is read again on the spot.
  await tryToClose(); await page.getByRole('button', { name: 'Refresh shifts' }).click(); await expect(old).toHaveCount(0);
});

test('failed cash lists say so instead of claiming there are no records', async ({ page }) => {
  await agentPage(page, (route, path) => /cash-(shifts|refunds)$/.test(path) ? answer(route, { error: 'service_unavailable' }, 503) : false);
  await openAgentSection(page, 'Cash shifts');
  await expect(page.getByText('Cash shifts could not be loaded.', { exact: false })).toBeVisible();
  await expect(page.getByText('No cash shifts recorded.', { exact: false })).toHaveCount(0);
  await openAgentSection(page, 'Refunds');
  await expect(page.getByText('Refunds could not be loaded.', { exact: false })).toBeVisible();
  await expect(page.getByText('No refund requests recorded.')).toHaveCount(0);
});

test('the card scanner holds focus and Escape returns to the scan button', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => document.createElement('canvas').captureStream(1) } }));
  await agentPage(page, undefined, { shifts: [shift(goromonzi.id)] });
  await scanButton(page).click();
  const dialog = page.locator('.card-scanner'), close = dialog.getByRole('button');
  await expect(close).toBeFocused();
  await page.keyboard.press('Tab'); await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(scanButton(page)).toBeFocused();
});

for (const available of [true, false]) test(`the phone share sheet is ${available ? 'offered only on a tap' : 'not offered without support'}`, async ({ page }) => {
  await page.addInitScript(available => {
    Object.defineProperty(navigator, 'share', { configurable: true, value: available ? async (data: ShareData) => { (window as unknown as { shared: unknown[] }).shared = [data]; } : undefined });
  }, available);
  await agentPage(page, (route, path) => path === `/api/staff/sales/${saleId}/receipt`
    ? answer(route, { receipt: { sale, voucher: { id: saleId, code: 'PAPERONLYVOUCHER2345', state: 'valid' } } }) : false);
  await openAgentSection(page, 'Recent sales');
  await page.getByRole('button', { name: 'View receipt' }).click();
  await expect(page.getByText('Voucher delivery')).toBeVisible();
  const share = page.getByRole('button', { name: 'Share voucher' });
  await expect(share).toHaveCount(available ? 1 : 0);
  if (!available) return;
  expect(await page.evaluate(() => 'shared' in window)).toBe(false);
  await share.click();
  expect(JSON.stringify(await page.evaluate(() => (window as unknown as { shared: unknown[] }).shared))).toContain('PAPERONLY');
});

test('agent tables fit a 320px phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await agentPage(page, undefined, { shifts: [shift(goromonzi.id)] });
  for (const section of ['Sell', 'Cash shifts', 'Refunds', 'Recent sales']) {
    if (section !== 'Sell') await openAgentSection(page, section);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const inner = await page.locator('.table-scroll:visible').evaluateAll(items => items.every(item => item.scrollWidth <= item.clientWidth + 1));
    expect(inner, section).toBe(true);
  }
});

test('a refused network review names the site, keeps the entry and can be corrected', async ({ page }) => {
  const keys: string[] = [];
  const review = { id: '11111111-1111-4111-8111-111111111111', siteId: goromonzi.id, version: '3', reason: 'usage_requires_reconciliation', uploadHigh: '1000000', downloadHigh: '2500000', reservedBytes: '9000000', absentVerifiedAt: now, credentialFencedAt: now };
  await agentPage(page, (route, path, method) => {
    if (path === '/api/admin/network/reviews') return answer(route, { reviews: [review], hasMore: false, nextOffset: null });
    if (path.startsWith('/api/admin/network/reviews/') && method === 'POST') {
      keys.push(route.request().headers()['idempotency-key']);
      return keys.length === 1 ? answer(route, { error: 'final_usage_not_bounded' }, 409) : answer(route, { state: 'closed', grantId: review.id, chargedBytes: '3500000', additionalBytes: '0', replayed: false });
    }
    if (path === '/api/admin/staff') return answer(route, { staff: [admin], hasMore: false, nextOffset: null });
    return false;
  }, { staff: admin, caps: { networkAccess: true } });
  await page.getByRole('button', { name: 'Wi-Fi sessions', exact: true }).click();
  await expect(page.getByRole('cell', { name: /Goromonzi/ })).toBeVisible();
  await expect(page.getByText('Upload 1.0 MB (1000000 bytes)', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Review final accounting' }).click();
  await page.getByLabel('Verified final upload bytes').fill('1000000'); await page.getByLabel('Verified final download bytes').fill('99000000');
  await page.getByLabel('Evidence reference', { exact: true }).fill('Router log entry'); await page.getByLabel('Resolution reason').fill('Compared both counters.');
  const resolve = page.getByRole('button', { name: 'Resolve using verified final counts' });
  await page.getByRole('checkbox').check(); await resolve.click();
  await expect(page.getByText('higher than the bundle allows', { exact: false })).toBeVisible();
  expect(await savedOperations(page)).toEqual([]);
  await page.getByLabel('Verified final download bytes').fill('2500000');
  await page.getByRole('checkbox').check(); await resolve.click();
  await expect(page.getByText('Session closed. 3.5 MB (3500000 bytes)', { exact: false })).toBeVisible();
  expect(new Set(keys).size).toBe(2);
});

test('verifying staff sign-in returns to the same section with the unsaved form', async ({ page }) => {
  await agentPage(page, (route, path) => {
    if (path === '/api/admin/staff') return answer(route, { staff: [admin], hasMore: false, nextOffset: null });
    if (path === '/api/staff/onesa/availability') return answer(route, { origin: null });
    if (path === '/api/admin/bundles') return answer(route, { products: [{ ...product, published: true }], currencies: ['USD'] });
    return false;
  }, { staff: admin });
  await page.getByRole('button', { name: 'Bundles', exact: true }).click();
  await page.getByLabel('Unique version ID').fill('weekend');
  await page.evaluate(() => window.dispatchEvent(new Event('pasofi:staff-mfa-required')));
  await page.getByRole('button', { name: 'Verify staff sign-in' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('pasofi.staff-return') ?? '')).toContain('weekend');
  await page.reload();
  await expect(page.locator('.admin-page-head h3')).toHaveText('Bundles');
  await expect(page.getByLabel('Unique version ID')).toHaveValue('weekend');
  expect(await page.evaluate(() => sessionStorage.getItem('pasofi.staff-return'))).toBeNull();
});

test('a refused paired receipt with SMS falls back to the paired receipt and keeps its code', async ({ page }) => {
  await agentPage(page, (route, path, method) => {
    if (path === '/api/staff/cash-references/lookup') return answer(route, { status: 'pending', expiresAt: new Date(Date.now() + 600000).toISOString(),
      quote: { siteId: goromonzi.id, siteName: 'Goromonzi', bundleId: 'flex', priceMinor: 100, currency: 'USD', byteLimit: '5000000000', validitySeconds: 604800 } });
    return path === '/api/staff/sales' && method === 'POST' ? answer(route, { error: 'sms_delivery_disabled' }, 409) : false;
  }, { shifts: [shift(goromonzi.id)], caps: { deliverySms: true } });
  await expect(sellingAt(page)).toHaveValue(goromonzi.id);
  await enterCode(page, 'ABCDEFGHJK');
  await page.getByLabel('Customer delivery').selectOption('both'); await page.getByLabel('Customer mobile number').fill('+263771234567');
  await cashTick(page).check(); await confirmSale(page).click();
  await expect(page.getByText('No sale was recorded.', { exact: false })).toBeVisible();
  await expect(codeEntry(page)).toHaveValue(/ABCDE-?FGHJK/);
  // Checking the same code again offers the customer's phone only.
  await page.getByRole('button', { name: 'Check code', exact: true }).click();
  await expect(page.getByLabel('Customer delivery')).toHaveValue('receipt'); await expect(cashTick(page)).not.toBeChecked();
});

test('an agent whose phone clock runs ahead can still look up and sell against a customer code', async ({ page }) => {
  let sales = 0;
  await agentPage(page, (route, path, method) => {
    if (path === '/api/staff/cash-references/lookup') return answer(route, { status: 'pending', expiresAt: new Date(Date.now() - 120_000).toISOString(),
      quote: { siteId: goromonzi.id, siteName: 'Goromonzi', bundleId: 'flex', priceMinor: 100, currency: 'USD', byteLimit: '5000000000', validitySeconds: 604800 } });
    if (path === '/api/staff/sales' && method === 'POST') { sales++; return answer(route, { error: 'pairing_expired' }, 409); }
    return false;
  }, { shifts: [shift(goromonzi.id)] });
  await expect(sellingAt(page)).toHaveValue(goromonzi.id);
  await enterCode(page, 'ABCDEFGHJK');
  await expect(page.getByText('Customer’s code ABCDEFGHJK', { exact: false })).toBeVisible();
  await cashTick(page).check(); await confirmSale(page).click();
  await expect.poll(() => sales).toBe(1);
});
