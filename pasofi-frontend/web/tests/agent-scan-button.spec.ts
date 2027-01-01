import { expect, test, type Page, type Route } from '@playwright/test';
import type { Capabilities, Staff } from '../src/business';
import { cashCodeUrl } from '../src/cash-code';
import { printedVoucherUrl } from '../src/printed-voucher';
import { admin, openAdminPage } from './admin-fixture';
import { codeEntry, enterCode, openAgentSection, scanButton, sellingAt } from './agent-menu';

// The scan button must never be missing because something else is still loading, was lost or went wrong.
// Synthetic staff, places and codes only. The camera is a fake one that films the code a test names.
const kuwadzana = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true };
const lawfield = { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', name: 'Lawfield Farm', cashSalesApproved: false };
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [], version: 1, mfaVerified: true, mfaEnrolled: true };
const flex = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const mini = { ...flex, id: 'mini', price_minor: 50, byte_limit: '2000000000' };
const terms = { currency: 'USD', byteLimit: '5000000000', validitySeconds: 604800, allowanceType: 'metered' };
const capabilities: Capabilities = {
  demo: false, paymentMode: 'production', paymentCheckout: false, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, cashReceiptRecovery: true,
  paperCashReceipts: true, voucherCards: true, voucherCardPrinting: true, salesSearch: true, deliverySms: false, networkAccess: false, mobileCookies: false,
};
const cardCode = 'ABCDEFGHJKLMNPQR', customerCode = 'ABCDEFGHJK', saleId = '99999999-9999-4999-8999-999999999999', now = new Date().toISOString();
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

type Service = {
  staff: Staff; sites: typeof kuwadzana[]; capabilities: Partial<Capabilities>; saleAnswer: 'ok' | 'lost';
  /** Addresses without an answer: lost at once, or only after `release`. */
  down: string[]; held: string[]; /** The sign-in check of the open workspace is lost, not the one that opens it. */ checkLost: boolean; lookups: unknown[]; sales: unknown[]; asked: string[];
};
async function service(page: Page, start: Partial<Service> = {}) {
  const state: Service = { staff: agent, sites: [kuwadzana], capabilities: {}, saleAnswer: 'ok', down: [], held: [], checkLost: false, lookups: [], sales: [], asked: [], ...start };
  let waiting: (() => void)[] = [];
  await page.setViewportSize({ width: 375, height: 740 });
  await page.route('**/api/**', async route => {
    const request = route.request(), full = new URL(request.url()).pathname, path = full.replace('/api/v2/', '/api/'), post = request.method() === 'POST';
    state.asked.push(full);
    if (state.down.includes(path)) return route.abort('failed');
    if (state.checkLost && path === '/api/staff/session' && await page.locator('.agent-workspace, .admin-workspace').count()) return route.abort('failed');
    if (state.held.includes(path) && !post) await new Promise<void>(resolve => waiting.push(resolve));
    if (path === '/api/capabilities') return json(route, { ...capabilities, ...state.capabilities });
    // A service that sells Unlimited bundles refuses them at the older address.
    if (state.capabilities.allowanceContractVersion === 2 && path === '/api/staff/inventory' && full === path) return json(route, { error: 'upgrade_required' }, 426);
    if (path === '/api/staff/session') return json(route, state.staff);
    if (path === '/api/staff/onesa/availability') return json(route, { origin: null });
    if (path === '/api/staff/users') return json(route, { users: [admin, agent], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: state.sites });
    if (path === '/api/bundles') return json(route, { products: [mini, flex].map(item => ({ ...item, allowance_type: 'metered' })) });
    if (path === '/api/admin/bundles') return json(route, { products: [{ ...flex, allowance_type: 'metered', published: true }], currencies: ['USD'] });
    if (path === '/api/admin/voucher-cards/batches') return json(route, { batches: [], nextCursor: null });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: 'flex', quantity: 3 }] });
    if (path === '/api/staff/cash-shifts') return json(route, { currencies: ['USD'], shifts: [] });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [] });
    if (path === '/api/staff/voucher-cards/lookup') { state.lookups.push(request.postDataJSON()); return json(route, { serial: '7K3Q-001', state: 'printed', bundleId: 'flex', priceMinor: 100, ...terms, published: true, assignedAgentId: agent.staffId }); }
    if (path === '/api/staff/cash-references/lookup') {
      const body = request.postDataJSON(); state.lookups.push(body);
      return json(route, { status: 'pending', expiresAt: new Date(Date.now() + 300_000).toISOString(), quote: { bundleId: 'flex', siteId: body.siteId, siteName: 'Kuwadzana', priceMinor: 100, ...terms } });
    }
    if (path === '/api/staff/sales' && post) {
      state.sales.push(request.postDataJSON());
      if (state.saleAnswer === 'lost') return route.abort('failed');
      return json(route, { replayed: state.sales.length > 1, invoice: null, card: { serial: '7K3Q-001' }, sale: { id: saleId, agentId: agent.staffId, siteId: kuwadzana.id, siteName: 'Kuwadzana', bundleId: 'flex', priceMinor: 100, commissionMinor: 0, commissionBps: 0, ...terms,
        soldAt: now, startBy: now, delivery: 'card', simulation: false, payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: now, confirmedBy: agent.staffId } } }, 201);
    }
    if (path === '/api/staff/sales') return json(route, { sales: [], hasMore: false, nextOffset: null });
    return json(route, { error: 'not_found' }, 404);
  });
  return Object.assign(state, { release: () => { state.held = []; waiting.forEach(answer => answer()); waiting = []; } });
}
/** What the camera films from now on. */
const film = (page: Page, value: string) => page.evaluate(value => { (window as unknown as { filmed: string }).filmed = value; }, value);
async function camera(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = class {
      static async getSupportedFormats() { return ['qr_code']; }
      async detect() { const rawValue = (window as unknown as { filmed?: string }).filmed; return rawValue ? [{ rawValue }] : []; }
    };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
      const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 640;
      const context = canvas.getContext('2d')!; setInterval(() => context.fillRect(0, 0, 480, 640), 50);
      return canvas.captureStream(10);
    } } });
  });
}
async function scanned(page: Page, value: string) { await film(page, value); await scanButton(page).click(); await expect(page.locator('.card-scanner')).toHaveCount(0); await film(page, ''); }
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const cashTick = (page: Page) => page.getByRole('checkbox', { name: /^I have received/ });
const tile = (page: Page) => page.locator('.sale-card .summary-tile');
const say = (page: Page, text: string) => expect(page.getByText(text, { exact: false }).filter({ visible: true })).toBeVisible();
const section = (page: Page) => page.locator('.admin-page-head h3');
/** Large, in full width and ready to be pressed. */
async function largeButton(page: Page, item = scanButton(page)) {
  await expect(item).toBeEnabled({ timeout: 3_000 });
  const box = (await item.boundingBox())!; expect(box.height).toBeGreaterThanOrEqual(48); expect(box.width).toBeGreaterThan(250);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}
const online = (page: Page) => page.evaluate(() => { dispatchEvent(new Event('online')); });
const lists = ['/api/staff/sites', '/api/bundles', '/api/staff/inventory', '/api/staff/sales'];

for (const [waits, path] of [['the places', '/api/staff/sites'], ['the bundles', '/api/bundles'], ['the stock', '/api/staff/inventory'], ['the sales', '/api/staff/sales'], ['the service status', '/api/capabilities']]) test(`the scan button is there while ${waits} ${waits === 'the service status' || waits === 'the stock' ? 'is' : 'are'} still loading`, async ({ page }) => {
  const state = await service(page, { held: [path] });
  await page.goto('/admin'); await largeButton(page);
  const place = async () => { const button = (await scanButton(page).boundingBox())!, card = (await page.locator('.sale-card').boundingBox())!; return { ...button, x: button.x - card.x, y: button.y - card.y }; }, before = await place();
  await expect(codeEntry(page)).toBeEnabled(); await expect(button(page, 'Confirm cash and issue voucher')).toHaveCount(0);
  // It does not move under the thumb when the rest arrives.
  state.release(); await expect(page.getByText(/^Loading sites…|^Checking whether/)).toHaveCount(0); await expect(page.getByLabel('Or sell a new voucher')).toBeVisible();
  expect(await place()).toEqual(before);
});

for (const [name, url, lookup] of [
  ['voucher card', printedVoucherUrl(cardCode), { code: cardCode }], ['customer’s code', cashCodeUrl(customerCode), { code: customerCode, siteId: kuwadzana.id }],
] as const) for (const held of [lists, ['/api/capabilities']]) test(`a ${name} scanned while ${held.length > 1 ? 'the lists load' : 'the service status loads'} is kept and checked by itself`, async ({ page }) => {
  await camera(page); const state = await service(page);
  await page.goto('/admin'); await expect(scanButton(page)).toBeEnabled();
  state.held = [...held]; await page.reload();
  await scanned(page, url);
  await say(page, 'The code is kept and checked in a moment.'); await expect(codeEntry(page)).not.toHaveValue('');
  // Nothing can be sold before everything is known.
  await expect(page.locator('.sale-card').getByRole('checkbox')).toHaveCount(0); await expect(page.getByRole('button', { name: /^Confirm/ })).toHaveCount(0); expect(state.lookups).toEqual([]);
  state.release();
  await expect(tile(page)).toContainText('Take exactly$1.00'); expect(state.lookups).toEqual([lookup]); await expect(cashTick(page)).not.toBeChecked();
});

test('a code changed while it waits is not checked by itself', async ({ page }) => {
  const state = await service(page, { held: lists });
  await page.goto('/admin'); await enterCode(page, cardCode); await say(page, 'The code is kept and checked in a moment.');
  await codeEntry(page).fill('ABCD'); await expect(page.getByText('The code is kept', { exact: false })).toHaveCount(0);
  state.release(); await expect(page.getByLabel('Or sell a new voucher')).toBeVisible();
  await expect(codeEntry(page)).toHaveValue('ABCD'); expect(state.lookups).toEqual([]);
});

test('a lost sign-in check does not take the scan button away either', async ({ page }) => {
  const state = await service(page, { checkLost: true });
  await page.goto('/admin'); await enterCode(page, cardCode); await say(page, 'Sites and stock could not be loaded yet.'); await largeButton(page); expect(state.lookups).toEqual([]);
  state.checkLost = false; await online(page); await expect(tile(page)).toContainText('Card 7K3Q-001');
});

for (const way of ['by itself when the line is back', 'with Try again'] as const) test(`after a lost connection the scan button stays and the page loads ${way}`, async ({ page }) => {
  await camera(page); const state = await service(page, { down: lists });
  await page.goto('/admin'); await largeButton(page);
  await say(page, 'Sites and stock could not be loaded yet. PasoFi keeps trying.'); await largeButton(page);
  await scanned(page, printedVoucherUrl(cardCode)); await say(page, 'The code is kept.'); expect(state.lookups).toEqual([]);
  state.down = [];
  if (way === 'with Try again') await button(page, 'Try again').click(); else await online(page);
  await expect(tile(page)).toContainText('Card 7K3Q-001'); await expect(page.locator('.sale-card').getByText('could not be loaded', { exact: false })).toHaveCount(0);
  expect(state.lookups).toEqual([{ code: cardCode }]);
});

test('a list of sales that cannot be loaded does not hold up selling, and says so in its own place', async ({ page }) => {
  const state = await service(page, { down: ['/api/staff/sales'] });
  await page.goto('/admin'); await enterCode(page, cardCode); await expect(tile(page)).toContainText('Card 7K3Q-001');
  await openAgentSection(page, 'Recent sales'); await say(page, 'Your sales could not be loaded.'); await expect(page.getByText('No sales recorded', { exact: false })).toHaveCount(0);
  state.down = []; await button(page, 'Try again').filter({ visible: true }).click(); await say(page, 'No sales recorded for your account yet.');
});

test('a sign-in check without an answer repeats by itself, so the scan button comes without a reload', async ({ page }) => {
  const state = await service(page, { down: ['/api/staff/session'] });
  await page.goto('/admin'); await expect(page.locator('.staff-login, .staff-workspace, main').getByRole('button', { name: 'Sign in', exact: true }).first()).toBeEnabled({ timeout: 8_000 });
  state.down = []; await online(page); await largeButton(page);
});

test('an agent with Unlimited stock is not told to update while the service status is still loading', async ({ page }) => {
  const state = await service(page, { capabilities: { allowanceContractVersion: 2 }, held: ['/api/capabilities'] });
  await page.goto('/admin'); await largeButton(page);
  await expect.poll(() => state.asked.includes('/api/staff/inventory')).toBe(true); await say(page, 'Loading sites…');
  await expect(page.getByText('Update PasoFi', { exact: false })).toHaveCount(0);
  state.release(); await enterCode(page, cardCode);
  await expect(tile(page)).toContainText('Card 7K3Q-001'); expect(state.asked).toContain('/api/v2/staff/inventory'); await expect(page.getByText('Update PasoFi', { exact: false })).toHaveCount(0);
});

test('at a place without cash sales the scan button stays, and a scan leads to the choice of place', async ({ page }) => {
  await camera(page); const state = await service(page, { sites: [kuwadzana, lawfield] });
  await page.goto('/admin'); await sellingAt(page).selectOption(lawfield.id);
  await say(page, 'Cash sales are paused at this site. Choose another one.'); await largeButton(page);
  await scanned(page, cashCodeUrl(customerCode));
  await say(page, 'The customer’s code is ready. Choose where you’re selling to check it.'); await expect(sellingAt(page)).toBeFocused(); expect(state.lookups).toEqual([]);
  await sellingAt(page).selectOption(kuwadzana.id);
  await expect(tile(page)).toContainText('Take exactly$1.00'); expect(state.lookups).toEqual([{ code: customerCode, siteId: kuwadzana.id }]);
  // A card is known without a place, but is not sold before one is chosen.
  await sellingAt(page).selectOption(lawfield.id); await page.reload(); await sellingAt(page).selectOption(lawfield.id);
  await scanned(page, printedVoucherUrl(cardCode)); await expect(tile(page)).toContainText('Card 7K3Q-001');
  await say(page, 'Choose where you’re selling first.'); await cashTick(page).check(); await expect(button(page, 'Confirm cash and activate card')).toBeDisabled();
});

test('only when nothing can be sold anywhere does a notice take the place of the scan button', async ({ page }) => {
  const state = await service(page, { sites: [lawfield] });
  await page.goto('/admin'); await say(page, 'Cash sales are paused at every site.'); await expect(scanButton(page)).toHaveCount(0);
  state.sites = [kuwadzana]; state.capabilities = { staffSales: false }; await page.reload();
  await say(page, 'Voucher sales are paused.'); await expect(scanButton(page)).toHaveCount(0);
});

test('while a sale is not confirmed the page says why there is no scan button, also before it has loaded', async ({ page }) => {
  const state = await service(page, { saleAnswer: 'lost' });
  await page.goto('/admin'); await enterCode(page, cardCode); await cashTick(page).check(); await button(page, 'Confirm cash and activate card').click();
  const why = 'One sale is not confirmed yet. Don’t take cash again. Checking it can’t sell it twice. After that, scan the next one.';
  await say(page, why); await expect(scanButton(page)).toHaveCount(0);
  state.held = lists; await page.reload(); await say(page, why); await expect(scanButton(page)).toHaveCount(0);
  state.release(); state.saleAnswer = 'ok'; await page.getByRole('checkbox', { name: 'I will not take cash again for this sale.' }).check(); await button(page, 'Check this sale').click();
  await say(page, 'It was counted once.'); await largeButton(page);
});

test('“Scan another” opens the camera at once for the next code', async ({ page }) => {
  await camera(page); const state = await service(page);
  await page.goto('/admin'); await scanned(page, printedVoucherUrl(cardCode)); await expect(tile(page)).toContainText('Card 7K3Q-001');
  await largeButton(page, button(page, 'Scan another'));
  await film(page, cashCodeUrl(customerCode)); await button(page, 'Scan another').click();
  await expect(tile(page)).toContainText('Customer’s code ABCDEFGHJK'); await expect(tile(page)).not.toContainText('7K3Q-001'); await expect(cashTick(page)).not.toBeChecked();
  expect(state.lookups).toEqual([{ code: cardCode }, { code: customerCode, siteId: kuwadzana.id }]);
  // Closed without a code, it leads back to the scan button.
  await film(page, ''); await button(page, 'Scan another').click(); await page.getByRole('dialog').getByRole('button').last().click();
  await expect(scanButton(page)).toBeFocused(); await expect(codeEntry(page)).toHaveValue('');
});

test('after a finished sale the next code can be scanned at once, while the stock is still being read', async ({ page }) => {
  await camera(page); const state = await service(page);
  await page.goto('/admin'); await enterCode(page, cardCode); await cashTick(page).check();
  state.held = ['/api/staff/inventory']; await button(page, 'Confirm cash and activate card').click();
  await say(page, 'Sale confirmed: $1.00.'); await largeButton(page);
  await scanned(page, cashCodeUrl(customerCode)); await say(page, 'The code is kept and checked in a moment.');
  state.release(); await expect(tile(page)).toContainText('Customer’s code ABCDEFGHJK'); expect(state.sales).toHaveLength(1);
});

test('a new visit starts on Sell, and Back still leads to the section before', async ({ page }) => {
  await service(page);
  await page.goto('/admin'); await openAgentSection(page, 'Recent sales'); await openAgentSection(page, 'Cash shifts');
  await page.goBack(); await expect(section(page)).toHaveText('Recent sales'); await expect(page).toHaveURL(/\/admin$/);
  await page.reload(); await expect(section(page)).toHaveText('Sell'); await largeButton(page);
  await openAgentSection(page, 'Cash shifts'); await page.goBack(); await expect(section(page)).toHaveText('Sell');
  // Away and back with the browser's own button is not a new visit.
  await openAgentSection(page, 'Recent sales'); await page.goto('/#help'); await page.goBack(); await expect(section(page)).toHaveText('Recent sales');
});

test.describe('for an administrator', () => {
  const administration = ['/api/staff/users', '/api/staff/sites', '/api/admin/bundles', '/api/staff/inventory'];
  const scanCard = (page: Page) => button(page, 'Scan a card');
  for (const held of [administration, ['/api/capabilities']]) test(`“Scan a card” is there while ${held.length > 1 ? 'the lists load' : 'the service status loads'}, and an early card is checked by itself`, async ({ page }) => {
    await camera(page); const state = await service(page, { staff: admin, held });
    await page.goto('/admin');
    if (held.length === 1) { // The menu names the page only once the service offers it.
      state.held = []; await page.reload(); await openAdminPage(page, 'Voucher cards'); state.held = held; await page.reload();
    } else await openAdminPage(page, 'Voucher cards');
    await largeButton(page, scanCard(page)); await film(page, printedVoucherUrl(cardCode)); await scanCard(page).click();
    await say(page, 'The code is kept and checked in a moment.'); expect(state.lookups).toEqual([]); await expect(page.getByRole('heading', { name: 'Print voucher cards' })).toHaveCount(0);
    state.release(); await say(page, 'Card 7K3Q-001: Not activated yet.'); expect(state.lookups).toEqual([{ code: cardCode }]);
    await expect(page.getByRole('heading', { name: 'Print voucher cards' })).toBeVisible();
  });
  for (const lost of ['the sign-in check', 'the lists'] as const) test(`“Scan a card” stays when ${lost} got no answer, and the page loads by itself when the line is back`, async ({ page }) => {
    await camera(page); const state = await service(page, { staff: admin });
    await page.goto('/admin'); await openAdminPage(page, 'Voucher cards'); await largeButton(page, scanCard(page));
    if (lost === 'the lists') state.down = administration; else state.checkLost = true;
    await page.reload(); await largeButton(page, scanCard(page)); await expect(button(page, lost === 'the lists' ? 'Retry unavailable sections' : 'Try again')).toBeEnabled({ timeout: 8_000 });
    await film(page, printedVoucherUrl(cardCode)); await scanCard(page).click();
    if (lost === 'the lists') { await say(page, 'Card 7K3Q-001: Not activated yet.'); return; }
    await say(page, 'The code is kept and checked in a moment.');
    state.checkLost = false; await online(page);
    await say(page, 'Card 7K3Q-001: Not activated yet.'); await expect(page.getByRole('heading', { name: 'Print voucher cards' })).toBeVisible();
  });
});
