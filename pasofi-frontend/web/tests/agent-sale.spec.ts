import { expect, test, type Page, type Route } from '@playwright/test';
import type { Capabilities, Staff } from '../src/business';
import { codeEntry, enterCode, openAgentSection, scanButton, sellingAt } from './agent-menu';

// Synthetic staff and API evidence only. One sale from every side an agent meets
// on a phone: no stock, no signal, no shift, a sign-in that ends and a camera
// that fails. The service keeps every financial decision.
const kuwadzana = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true };
const lawfield = { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', name: 'Lawfield Farm', cashSalesApproved: true };
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [], version: 1, mfaVerified: true, mfaEnrolled: true };
const flex = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const mini = { ...flex, id: 'mini', price_minor: 50, byte_limit: '2000000000', validity_seconds: 259200 };
const terms = { currency: 'USD', byteLimit: '5000000000', validitySeconds: 604800, allowanceType: 'metered' };
const capabilities: Capabilities = {
  demo: false, paymentMode: 'production', paymentCheckout: false, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, cashReceiptRecovery: true,
  paperCashReceipts: true, voucherCards: true, deliverySms: false, networkAccess: false, mobileCookies: false,
};
const cardCode = 'ABCDEFGHJKLMNPQR', customerCode = 'ABCDEFGHJK', saleId = '99999999-9999-4999-8999-999999999999', refundId = '88888888-8888-4888-8888-888888888888';
const now = new Date().toISOString(), soon = () => new Date(Date.now() + 300_000).toISOString();
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const shift = (siteId: string) => ({ id: '77777777-7777-4777-8777-777777777777', agentId: agent.staffId, siteId, currency: 'USD', openingMinor: '0', openedAt: now, closedAt: null, countedMinor: null, expectedMinor: '0',
  differenceMinor: null, closeNote: null, saleCount: '0', salesMinor: '0', commissionMinor: '0', refundsMinor: '0', commissionReversedMinor: '0' });
const sale = (delivery: string, bundleId = 'flex') => ({ id: saleId, agentId: agent.staffId, siteId: kuwadzana.id, siteName: 'Kuwadzana', bundleId, priceMinor: bundleId === 'mini' ? 50 : 100, commissionMinor: 0, commissionBps: 0, ...terms,
  soldAt: now, startBy: now, delivery, simulation: false, payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: now, confirmedBy: agent.staffId } });

type State = {
  sites: typeof kuwadzana[]; stock: number; shifts: string[]; shiftsDown: boolean; signedIn: boolean; offline: boolean; refunds: unknown[];
  /** What the next sale request meets: an answer, no answer, or a refusal. */
  answer: 'ok' | 'lost' | string; status: number; sms: boolean;
  /** Refuses a customer's code with this error. */
  lookupError: string; products: typeof flex[]; sales: { key: string; body: Record<string, unknown> }[]; opened: unknown[]; lookups: unknown[];
};
async function agentPhone(page: Page, start: Partial<State> = {}, hash = '') {
  const state: State = { sites: [kuwadzana], stock: 3, shifts: [kuwadzana.id], shiftsDown: false, signedIn: true, offline: false, refunds: [], answer: 'ok', status: 409, sms: false, lookupError: '', products: [mini, flex], sales: [], opened: [], lookups: [], ...start };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname, post = request.method() === 'POST';
    if (state.offline) return route.abort('failed');
    if (path === '/api/capabilities') return json(route, { ...capabilities, deliverySms: state.sms });
    if (path === '/api/staff/session') return state.signedIn ? json(route, agent) : json(route, { error: 'staff_session_required' }, 401);
    if (path === '/api/staff/onesa/availability') return json(route, { origin: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: state.sites });
    if (path === '/api/bundles') return json(route, { products: state.products });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: 'flex', quantity: state.stock }, { agentId: agent.staffId, bundleId: 'mini', quantity: 0 }] });
    if (path === '/api/staff/cash-shifts' && post) { const body = request.postDataJSON(); state.opened.push(body); state.shifts = [body.siteId]; return json(route, { shift: shift(body.siteId) }, 201); }
    if (path === '/api/staff/cash-shifts') return state.shiftsDown ? json(route, { error: 'service_unavailable' }, 503) : json(route, { shifts: state.shifts.map(shift), currencies: ['USD'] });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: state.refunds });
    if (path === '/api/staff/voucher-cards/lookup') { state.lookups.push(request.postDataJSON()); return json(route, { serial: '7K3Q-001', state: 'printed', bundleId: 'flex', priceMinor: 100, ...terms, published: true, assignedAgentId: agent.staffId }); }
    if (path === '/api/staff/cash-references/lookup') {
      const body = request.postDataJSON(); state.lookups.push(body);
      if (state.lookupError) return json(route, { error: state.lookupError }, 409);
      if (!state.shifts.includes(body.siteId)) return json(route, { error: 'shift_required' }, 409);
      return json(route, { status: 'pending', expiresAt: soon(), quote: { bundleId: 'flex', siteId: body.siteId, siteName: 'Kuwadzana', priceMinor: 100, ...terms } });
    }
    if (path === '/api/staff/sales' && post) {
      const body = request.postDataJSON(); state.sales.push({ key: request.headers()['idempotency-key'], body });
      if (state.answer === 'lost') return route.abort('failed');
      if (state.answer !== 'ok') return json(route, { error: state.answer }, state.status);
      return json(route, { replayed: state.sales.length > 1, invoice: null, card: { serial: '7K3Q-001' }, sale: sale(body.delivery, body.bundleId) }, 201);
    }
    if (path.endsWith('/receipt')) return json(route, { receipt: { sale: sale('paper'), voucher: { id: saleId, code: cardCode, state: 'valid' } } });
    if (path === '/api/staff/sales') return json(route, { sales: [], hasMore: false, nextOffset: null });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto('/admin' + hash);
  await expect(scanButton(page)).toBeEnabled();
  return state;
}
const tile = (page: Page) => page.locator('.sale-card .summary-tile');
const cashTick = (page: Page) => page.getByRole('checkbox', { name: /^I have received/ });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const say = (page: Page, text: string) => expect(page.getByText(text, { exact: false })).toBeVisible();
const keptSales = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':sale')).length);

test('with none of the bundle left, the agent is told not to take cash and is offered no tick or button', async ({ page }) => {
  const state = await agentPhone(page, { stock: 0 });
  await enterCode(page, cardCode);
  await say(page, 'You have none of this bundle left. Don’t take cash. Ask an administrator for stock.');
  await expect(tile(page)).toContainText('Not in your stock'); await expect(tile(page)).not.toContainText('Take exactly');
  await expect(page.locator('.sale-card').getByRole('checkbox')).toHaveCount(0); await expect(button(page, 'Confirm cash and activate card')).toHaveCount(0);
  // Stock given meanwhile is found without scanning again.
  state.stock = 5; await button(page, 'Check again').click();
  await expect(tile(page)).toContainText('Take exactly$1.00'); await expect(cashTick(page)).not.toBeChecked();
  expect(state.lookups).toHaveLength(1);
});

test('a customer’s code for a bundle the agent has none of speaks to the agent', async ({ page }) => {
  // The service refuses the code before the page knows which bundle it is for.
  const state = await agentPhone(page, { stock: 0, lookupError: 'out_of_stock' }); await enterCode(page, customerCode);
  await expect(page.getByText('You have none of this bundle left. Don’t take cash. Ask an administrator for stock.', { exact: true })).toBeVisible();
  await expect(page.getByText('This agent has no stock', { exact: false })).toHaveCount(0); await expect(page.locator('.sale-card').getByRole('checkbox')).toHaveCount(0);
  state.lookupError = ''; state.stock = 2; await enterCode(page, customerCode); await expect(tile(page)).toContainText(`Customer’s code ${customerCode}`);
});

test('the last one sold on another phone is refused in the agent’s own words, after the cash was taken', async ({ page }) => {
  const state = await agentPhone(page); await enterCode(page, cardCode); await cashTick(page).check();
  state.answer = 'out_of_stock'; state.stock = 0; await button(page, 'Confirm cash and activate card').click();
  await say(page, 'You have none of this bundle left. Give the cash back and ask an administrator for stock. No sale was recorded.');
  await expect(page.getByText('This agent has no stock', { exact: false })).toHaveCount(0); expect(await keptSales(page)).toBe(0);
  // The number on the page follows, so the same bundle is not offered for cash again.
  await page.getByLabel('Or sell a new voucher').selectOption('flex'); await expect(tile(page)).toContainText('Not in your stock'); await expect(tile(page)).not.toContainText('Take exactly'); await expect(cashTick(page)).toHaveCount(0);
});

test('a new voucher the agent has none left of says to give the cash back, in view', async ({ page }) => {
  const state = await agentPhone(page); await page.setViewportSize({ width: 320, height: 568 });
  await page.getByLabel('Or sell a new voucher').selectOption('flex'); await cashTick(page).check(); state.answer = 'out_of_stock'; state.stock = 0; await button(page, 'Confirm cash and issue voucher').click();
  await expect(tile(page)).toContainText('Not in your stock'); await expect(cashTick(page)).toHaveCount(0);
  await expect(page.getByText('You have none of this bundle left. Give the cash back and ask an administrator for stock. No sale was recorded.', { exact: true })).toBeInViewport({ ratio: 1 });
});

test('stock given after the page opened is found when a card is scanned', async ({ page }) => {
  const state = await agentPhone(page, { stock: 0 }); state.stock = 2;
  await enterCode(page, cardCode);
  await expect(tile(page)).toContainText('Card 7K3Q-001'); await expect(cashTick(page)).toBeVisible();
  await expect(page.getByText('You have none of this bundle left.', { exact: false })).toHaveCount(0);
});

test('a sale that never left the phone says so, and one without an answer is only checked', async ({ page }) => {
  const state = await agentPhone(page);
  await enterCode(page, cardCode); await cashTick(page).check();
  state.offline = true; await button(page, 'Confirm cash and activate card').click();
  await say(page, 'Not sent. No sale was recorded. Check your connection, then confirm again.'); await expect(page.locator('.feedback-failed .failure-mark')).toBeVisible();
  expect(state.sales).toEqual([]); expect(await keptSales(page)).toBe(0);
  await expect(tile(page)).toContainText('Take exactly'); await expect(page.getByText('Don’t take cash again', { exact: false })).toHaveCount(0);

  state.offline = false; state.answer = 'lost'; await button(page, 'Confirm cash and activate card').click();
  await say(page, 'One sale is not confirmed yet. Don’t take cash again. Checking it can’t sell it twice.');
  await expect(tile(page)).toContainText('Not confirmed yet'); await expect(scanButton(page)).toHaveCount(0);
  await expect(page.getByLabel('Or sell a new voucher')).toHaveCount(0); await expect(sellingAt(page)).toBeDisabled();

  // It is still there after a reload, at the top, and is sent again unchanged.
  await page.reload(); await expect(page.getByText('One sale is not confirmed yet.', { exact: false })).toBeInViewport();
  state.answer = 'ok'; await page.getByRole('checkbox', { name: 'I will not take cash again for this sale.' }).check(); await button(page, 'Check this sale').click();
  await say(page, 'It was counted once.');
  expect(state.sales).toHaveLength(2); expect(state.sales[1]).toEqual(state.sales[0]); expect(await keptSales(page)).toBe(0);
  await expect(scanButton(page)).toBeEnabled();
});

const checkAgain = async (page: Page) => { await page.getByRole('checkbox', { name: 'I will not take cash again for this sale.' }).check(); await button(page, 'Check this sale').click(); };

test('checking a sale never sends a second one, also when another copy of the page has finished it', async ({ page }) => {
  const state = await agentPhone(page);
  await enterCode(page, cardCode); await cashTick(page).check();
  state.answer = 'lost'; await button(page, 'Confirm cash and activate card').click();
  await say(page, 'One sale is not confirmed yet.');
  // A page kept by the browser's Back finished the saved sale meanwhile and cleared it.
  await page.evaluate(() => { for (const key of Object.keys(sessionStorage)) if (key.endsWith(':sale')) sessionStorage.removeItem(key); });
  state.answer = 'ok'; await checkAgain(page);
  await say(page, 'It was counted once.');
  expect(state.sales).toHaveLength(2); expect(state.sales[1]).toEqual(state.sales[0]); expect(await keptSales(page)).toBe(0);
});

test('a clear answer about an unconfirmed sale is passed on, and a fault is not', async ({ page }) => {
  const state = await agentPhone(page);
  await enterCode(page, cardCode); await cashTick(page).check();
  state.answer = 'lost'; await button(page, 'Confirm cash and activate card').click();
  state.answer = 'sale_not_recorded'; await checkAgain(page);
  await say(page, 'No sale was found for this request. New sales are paused.');
  state.answer = 'too_many_requests'; state.status = 429; await checkAgain(page);
  await say(page, 'Too many attempts. Wait a minute before trying again.');
  state.answer = 'commerce_unavailable'; state.status = 503; await checkAgain(page);
  await say(page, 'PasoFi could not confirm this sale yet. Wait a moment, then check it again.');
  await expect(tile(page)).toContainText('Not confirmed yet'); expect(new Set(state.sales.map(item => item.key)).size).toBe(1);
});

test('a sale by SMS that is refused for want of a shift stays a sale by SMS', async ({ page }) => {
  const state = await agentPhone(page, { sms: true });
  await page.getByLabel('Or sell a new voucher').selectOption('flex'); await page.getByLabel('Customer delivery').selectOption('sms');
  await page.getByLabel('Customer mobile number').fill('+263771234567'); await cashTick(page).check();
  state.answer = 'shift_required'; await page.locator('.sale-card button.primary').last().click();
  await say(page, 'No sale was recorded.'); await expect(page.locator('.feedback-failed .failure-mark')).toBeVisible();
  await expect(page.getByLabel('Customer delivery')).toHaveValue('sms'); await expect(page.getByLabel('Customer mobile number')).toHaveValue('+263771234567');
  await expect(cashTick(page)).not.toBeChecked();
});

test('a customer’s code for a bundle published after the page opened shows its price and stock', async ({ page }) => {
  const state = await agentPhone(page, { products: [mini], stock: 0 });
  state.products = [mini, flex]; state.stock = 4;
  await enterCode(page, customerCode);
  await expect(tile(page)).toContainText(`Customer’s code ${customerCode}`); await expect(tile(page)).toContainText('Take exactly$1.00');
  await expect(page.getByText('You have none of this bundle left.', { exact: false })).toHaveCount(0); await expect(cashTick(page)).toBeVisible();
});

test('a finished sale is out of the way when the next one starts', async ({ page }) => {
  await agentPhone(page);
  await page.getByLabel('Or sell a new voucher').selectOption('flex'); await cashTick(page).check(); await button(page, 'Confirm cash and issue voucher').click();
  await say(page, 'Sale confirmed: $1.00.');
  await expect(page.locator('.feedback-success .success-mark')).toBeVisible();
  // The customer can scan the voucher straight from the agent's screen.
  const receipt = page.locator('.private-receipt');
  await expect(receipt.getByRole('img', { name: 'Voucher QR code' })).toBeVisible(); await expect(receipt.getByLabel('Voucher code', { exact: true })).toHaveValue(cardCode);
  await expect(receipt).toContainText('Not used yet.');
  await enterCode(page, customerCode);
  await expect(tile(page)).toContainText(`Customer’s code ${customerCode}`);
  await expect(receipt).toHaveCount(0); await expect(page.getByText('Sale confirmed', { exact: false })).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(cardCode);
});

test('a card and its bundle are still there after signing in again, without the cash tick', async ({ page }) => {
  const state = await agentPhone(page);
  await enterCode(page, cardCode); await cashTick(page).check();
  state.signedIn = false; await button(page, 'Confirm cash and activate card').click();
  await expect(page.getByRole('alert')).toContainText('Sign in again');
  await say(page, 'This sale was not recorded. Sign in again, then confirm it.');
  expect(state.sales).toEqual([]); await expect(tile(page)).toHaveCount(0);
  await button(page, 'Sign in again').click();
  state.signedIn = true; await page.reload();
  await expect(tile(page)).toContainText('Card 7K3Q-001'); await expect(cashTick(page)).not.toBeChecked();
  expect(state.lookups).toHaveLength(2);
  expect(await page.evaluate(() => JSON.stringify(sessionStorage).replace(/-/g, ''))).not.toContain(cardCode.replace(/-/g, ''));
});

test('a card checked just as the sign-in ended is still there after signing in again', async ({ page }) => {
  const state = await agentPhone(page);
  state.signedIn = false; await enterCode(page, cardCode);
  await expect(page.getByRole('alert')).toContainText('Sign in again'); expect(state.lookups).toEqual([]);
  await button(page, 'Sign in again').click();
  state.signedIn = true; await page.reload();
  await expect(tile(page)).toContainText('Card 7K3Q-001'); expect(state.lookups).toHaveLength(1);
});

test('Sell knows a shift is open or closed at once, also when the list cannot be read again', async ({ page }) => {
  const state = await agentPhone(page, { shifts: [] });
  await enterCode(page, cardCode); await expect(tile(page)).toBeVisible();
  await button(page, 'Open a shift').click(); await page.getByLabel('Cash in your box now').fill('0');
  await page.getByRole('checkbox', { name: 'I have counted the cash and confirm this amount.' }).check();
  state.shiftsDown = true; await button(page, 'Open shift').click();
  await expect(page.locator('.admin-page-head h3')).toHaveText('Sell');
  await expect(page.getByText('Shift open', { exact: true })).toBeVisible(); await expect(tile(page)).toContainText('Card 7K3Q-001');
  await expect(page.locator('.sale-card')).not.toContainText('You have no open shift');
});

test('a shift opened from Sell returns to the sale and checks the customer’s code again', async ({ page }) => {
  const state = await agentPhone(page, { shifts: [] });
  await enterCode(page, customerCode);
  await expect(page.locator('.sale-card')).toContainText('You have no open shift at Kuwadzana.'); await expect(tile(page)).toHaveCount(0);
  await button(page, 'Open a shift').click();
  await expect(page.locator('.admin-page-head h3')).toHaveText('Cash shifts');
  const amount = page.getByLabel('Cash in your box now'); await expect(amount).toHaveValue('');
  // Typing goes into an empty field; the old one turned 20 into 0.0020.
  await amount.click(); await amount.pressSequentially('20');
  await page.getByRole('checkbox', { name: 'I have counted the cash and confirm this amount.' }).check(); await button(page, 'Open shift').click();
  await expect(page.locator('.admin-page-head h3')).toHaveText('Sell');
  expect(state.opened).toEqual([{ siteId: kuwadzana.id, currency: 'USD', openingMinor: 2000 }]);
  await expect(tile(page)).toContainText(`Customer’s code ${customerCode}`); await expect(cashTick(page)).not.toBeChecked();
  expect(state.lookups).toHaveLength(2);
});

test('a customer’s code is still checked when the shift list cannot be read', async ({ page }) => {
  const state = await agentPhone(page, { sites: [kuwadzana, lawfield], shiftsDown: true });
  await sellingAt(page).selectOption(kuwadzana.id);
  await expect(page.locator('.shift-state')).toContainText('Your shift could not be checked.');
  await enterCode(page, customerCode);
  await expect(tile(page)).toContainText('$1.00'); expect(state.lookups).toEqual([{ code: customerCode, siteId: kuwadzana.id }]);
  state.shiftsDown = false; await page.locator('.shift-state').getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Shift open', { exact: true })).toBeVisible(); await expect(tile(page)).toContainText('$1.00');
});

test('sales open while their status is still being checked are not called paused', async ({ page }) => {
  await agentPhone(page);
  let answer = () => {}; const waiting = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/capabilities', async route => { await waiting; await json(route, { ...capabilities, staffSales: false }); });
  await page.reload();
  await say(page, 'Checking whether sales are open…'); await expect(page.getByText('Voucher sales are paused.', { exact: true })).toHaveCount(0);
  answer(); await expect(page.getByText('Voucher sales are paused.', { exact: true })).toBeVisible();
});

test('a refund waiting for its cash is announced on Sell and in the menu', async ({ page }) => {
  await agentPhone(page, { refunds: [{ id: refundId, saleId, siteName: 'Kuwadzana', bundleId: 'flex', amountMinor: 100, currency: 'USD', reason: 'Wrong bundle chosen', state: 'approved', requestedAt: now, decisionNote: 'Return the cash.', auditHead: 'a', events: [] }] });
  const menu = page.getByRole('button', { name: /^☰ Menu|^Menu · / });
  await expect(menu).toContainText('Menu · Sell · 1 refund to return');
  await openAgentSection(page, 'Refunds'); await expect(page.getByText('approved: return the cash', { exact: false })).toBeVisible();
});

const cameraProblems = [
  ['NotAllowedError', 'The camera is blocked. Allow the camera for this website in your browser, then scan again. Or type the code.'],
  ['NotReadableError', 'Another app is using the camera. Close it and scan again, or type the code.'],
  ['NotFoundError', 'The camera could not start. Type the code instead.'],
] as const;
for (const [name, text] of cameraProblems) test(`a camera that fails with ${name} says what to do`, async ({ page }) => {
  await page.addInitScript(name => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => { throw new DOMException('no', name); } } }), name);
  await agentPhone(page); await scanButton(page).click();
  await expect(page.getByText(text, { exact: true })).toBeVisible(); await expect(page.locator('.card-scanner')).toHaveCount(0);
  await enterCode(page, cardCode); await expect(tile(page)).toContainText('Card 7K3Q-001');
});

/** A camera filming nothing, which the test can end or mute like a phone call does. */
async function blankCamera(page: Page) {
  await page.addInitScript(() => {
    const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 640; const context = canvas.getContext('2d')!;
    setInterval(() => context.fillRect(0, 0, 480, 640), 50);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
      const stream = canvas.captureStream(10); (window as unknown as { camera: MediaStreamTrack }).camera = stream.getVideoTracks()[0]; return stream;
    } } });
  });
}
for (const event of ['ended', 'mute']) test(`a camera taken away by a call (${event}) closes with a way on`, async ({ page }) => {
  await blankCamera(page); await agentPhone(page); await scanButton(page).click();
  await expect(page.getByRole('dialog', { name: 'Scan voucher or customer’s code' })).toContainText('Point the camera at the QR code');
  await page.evaluate(event => (window as unknown as { camera: MediaStreamTrack }).camera.dispatchEvent(new Event(event)), event);
  await expect(page.getByText('The camera stopped. Scan again, or type the code.', { exact: true })).toBeVisible({ timeout: 8_000 });
  await expect(page.locator('.card-scanner')).toHaveCount(0); await expect(codeEntry(page)).toBeEnabled();
});

test('Back on Android closes the camera and stays on Sell', async ({ page }) => {
  await blankCamera(page);
  await page.addInitScript(() => {
    class FakeCloseWatcher { onclose: (() => void) | null = null; constructor() { (window as unknown as { back: () => void }).back = () => this.onclose?.(); } destroy() { this.onclose = null; } }
    Object.defineProperty(window, 'CloseWatcher', { configurable: true, value: FakeCloseWatcher });
  });
  await agentPhone(page); await scanButton(page).click(); await expect(page.locator('.card-scanner')).toBeVisible();
  await page.evaluate(() => (window as unknown as { back: () => void }).back());
  await expect(page.locator('.card-scanner')).toHaveCount(0); await expect(scanButton(page)).toBeFocused(); expect(new URL(page.url()).pathname).toBe('/admin');
});

test('in Safari, which moves no focus to a tapped button, closing the camera still leads back to the scan button', async ({ page }) => {
  await blankCamera(page);
  await page.addInitScript(() => document.addEventListener('mousedown', event => { if ((event.target as Element).closest('button')) { event.preventDefault(); (document.activeElement as HTMLElement | null)?.blur(); } }, true));
  await agentPhone(page); await scanButton(page).click();
  const camera = page.getByRole('dialog', { name: 'Scan voucher or customer’s code' }); await expect(camera).toBeVisible();
  await camera.getByRole('button', { name: 'Close camera' }).click();
  await expect(camera).toHaveCount(0); await expect(scanButton(page)).toBeFocused();
});

test('Back without a close button of its own leaves the section and ends the camera', async ({ page }) => {
  await blankCamera(page);
  await page.addInitScript(() => { delete (window as unknown as { CloseWatcher?: unknown }).CloseWatcher; });
  await agentPhone(page); await openAgentSection(page, 'Cash shifts'); await openAgentSection(page, 'Sell');
  await scanButton(page).click(); await expect(page.getByRole('dialog', { name: 'Scan voucher or customer’s code' })).toContainText('Point the camera at the QR code');
  await page.goBack();
  await expect(page.locator('.card-scanner')).toHaveCount(0); await expect(page.locator('.admin-page-head h3')).toHaveText('Cash shifts');
  expect(await page.evaluate(() => (window as unknown as { camera: MediaStreamTrack }).camera.readyState)).toBe('ended');
});

// Every way an iPad shows a page: upright, on its side, and beside another app.
for (const [width, height] of [[375, 1180], [507, 820], [744, 1133], [820, 1180], [1024, 1366], [1180, 820], [1366, 1024]]) test(`the agent page fits an iPad at ${width} by ${height}`, async ({ page }, info) => {
  await agentPhone(page, { shifts: [] }); await page.setViewportSize({ width, height });
  const names = (await page.locator('#agent-nav button').allTextContents()).map(name => name.replace(/ \(\d+\)$/, ''));
  expect(names).toContain('Sell'); expect(names.length).toBeGreaterThan(3);
  for (const name of names) {
    await openAgentSection(page, name);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), name).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath(`${name}-${width}.png`) });
  }
  await openAgentSection(page, 'Sell');
  const card = (await page.locator('.sale-card').boundingBox())!, panel = (await page.locator('.admin-panel').boundingBox())!;
  if (width <= 860) expect(Math.abs(card.width - panel.width)).toBeLessThan(2);
  await expect(scanButton(page)).toBeInViewport();
});
