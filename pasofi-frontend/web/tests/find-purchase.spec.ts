import { expect, test, type Page, type Route } from '@playwright/test';
import type { Capabilities, Staff } from '../src/business';
import { codeEntry, enterCode, openAgentSection } from './agent-menu';

// Synthetic people, sales and API evidence only. One field finds a purchase by
// what a customer can read out; what was typed must never reach an address or storage.
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true, enabled: true, version: '1', kind: 'physical' };
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [site.id], version: 1, mfaVerified: true, mfaEnrolled: true };
const admin: Staff = { ...agent, staffId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'admin@staff.invalid', displayName: 'Owner', role: 'admin', siteIds: [] };
const product = { id: 'week-5gb-v2', price_minor: 1000, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const capabilities: Capabilities = {
  demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, inventoryAllocation: true, invoices: true,
  paperCashReceipts: true, voucherCards: true, voucherCardPrinting: true, deliverySms: true, networkAccess: false, mobileCookies: false, salesSearch: true,
};
const code = 'ABCDEFGHJKLMNPQR', serial = '7K3Q-014', buyer = 'buyer@customer.invalid';
const soldAt = '2026-12-27T10:00:00.000Z', earlier = '2026-12-20T10:00:00.000Z', soldOn = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(new Date(soldAt));
const cardSaleId = '99999999-9999-4999-8999-999999999999', paperSaleId = '99999999-8888-4999-8999-999999999999', cashInvoiceId = '11111111-1111-4111-8111-111111111111', onlineInvoiceId = '22222222-1111-4111-8111-111111111111', orderId = '33333333-1111-4111-8111-111111111111';
const sale = (changes = {}) => ({ id: cardSaleId, agentId: agent.staffId, siteId: site.id, siteName: site.name, bundleId: product.id, priceMinor: 1000, commissionMinor: 100, commissionBps: 1000,
  currency: 'USD', byteLimit: product.byte_limit, allowanceType: 'metered', validitySeconds: 604800, soldAt, startBy: soldAt, delivery: 'card', cardSerial: serial, simulation: false,
  payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 1000, currency: 'USD', confirmedAt: soldAt, confirmedBy: agent.staffId }, ...changes });
const paperSale = () => sale({ id: paperSaleId, delivery: 'paper', cardSerial: undefined, soldAt: earlier });
const invoice = (changes = {}) => ({ id: cashInvoiceId, number: 'PFI-0000000123', issuedAt: soldAt, paidAt: soldAt, currency: 'USD', totalMinor: 1000, sourceType: 'cash', saleId: cardSaleId, orderId: null, simulation: false, requestedChannel: 'download', ...changes });
const onlineInvoice = () => invoice({ id: onlineInvoiceId, number: 'PFI-0000000124', paidAt: earlier, issuedAt: earlier, totalMinor: 200, sourceType: 'digital', saleId: null, orderId, requestedChannel: 'email',
  bundle: { bundleId: 'unlimited-1d-v1', allowanceType: 'time_only', byteLimit: null, validitySeconds: 86400 } });
const card = (changes = {}) => ({ serial, state: 'sold', bundleId: product.id, priceMinor: 1000, currency: 'USD', validitySeconds: 604800, byteLimit: product.byte_limit, allowanceType: 'metered', published: true, ...changes });
const soldTo = { id: cardSaleId, agentId: agent.staffId, siteId: site.id, siteName: site.name, soldAt };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
type Handler = (route: Route, path: string, method: string) => unknown;
const respond = async (route: Route, body: unknown, status = 200) => { await json(route, body, status); return true; };

async function open(page: Page, as: Staff, handle: Handler = () => false, able: Partial<Capabilities> = {}) {
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (await handle(route, path, method) === true) return;
    if (path === '/api/capabilities') return json(route, { ...capabilities, ...able });
    if (path === '/api/staff/session') return json(route, as);
    if (path === '/api/staff/users') return json(route, { users: [admin, agent], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [site] });
    if (path === '/api/bundles' || path === '/api/admin/bundles') return json(route, { products: [{ ...product, published: true }], currencies: ['USD'] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: product.id, quantity: 20 }] });
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: [], currencies: ['USD'], nextCursor: null });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [], nextCursor: null });
    if (path === '/api/staff/administration') return json(route, { requests: [] });
    if (path === '/api/admin/network/reviews') return json(route, { reviews: [], hasMore: false, nextOffset: null });
    if (path === '/api/staff/sales') return json(route, { sales: [sale(), paperSale()], hasMore: false, nextOffset: null });
    if (path === '/api/staff/invoices') return json(route, { invoices: [invoice(), onlineInvoice()], hasMore: false, nextOffset: null });
    if (path === '/api/staff/sales/search') return json(route, { sales: [sale()], hasMore: false, nextOffset: null });
    if (path === '/api/staff/invoices/search') return json(route, { invoices: [invoice(), onlineInvoice()], hasMore: false, nextOffset: null });
    if (path === `/api/staff/invoices/${onlineInvoiceId}`) return json(route, { invoice: { ...onlineInvoice(), delivery: { state: 'sent' } } });
    if (path === `/api/staff/sales/${cardSaleId}/receipt`) return json(route, { receipt: { sale: sale(), voucher: { id: 'voucher', code: 'ABCD-EFGH-JKLM-NPQR', state: 'valid' } } });
    if (path === '/api/staff/voucher-cards/lookup') return json(route, card({ sale: soldTo }));
    if (path === '/api/staff/onesa/availability') return json(route, { origin: null });
    if (path === '/api/admin/voucher-cards/batches') return json(route, { batches: [] });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto('/admin');
}
async function openSales(page: Page, name = 'Sales') {
  await expect(page.locator('#admin-nav')).toBeAttached({ timeout: 20_000 }); const menu = page.getByRole('button', { name: /^Menu · / }); if (await menu.isVisible()) await menu.click();
  await page.locator('#admin-nav').getByRole('button', { name, exact: true }).click();
}
const field = (page: Page) => page.getByRole('textbox', { name: 'Find a purchase', exact: true });
const searchBox = (page: Page) => page.getByRole('search', { name: 'Find a purchase' });
const found = (page: Page) => page.getByRole('list', { name: 'Purchases found' });
async function find(page: Page, text: string) { await field(page).fill(text); await searchBox(page).getByRole('button', { name: 'Find', exact: true }).click(); }
/** The answer is announced and read next, whatever it says. */
async function expectAnswer(page: Page, text: string) { const status = searchBox(page).getByRole('status'); await expect(status).toHaveText(text); await expect(status).toBeFocused(); }
const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('an administrator finds cash sales and online payments with one search, each purchase once', async ({ page }) => {
  const asked: { path: string; body: unknown }[] = [], addresses: string[] = [];
  page.on('request', request => { addresses.push(request.url()); if (request.url().endsWith('/search')) asked.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() }); });
  await open(page, admin); await openSales(page);
  await expect(field(page)).toHaveAccessibleDescription('Card number, invoice number or the buyer’s email');
  await expect(page.getByRole('heading', { name: 'Agents’ cash sales' })).toBeVisible();
  await find(page, ` ${buyer} `);
  await expectAnswer(page, '2 purchases found.');
  expect(asked.sort((a, b) => a.path.localeCompare(b.path))).toEqual(['invoices', 'sales'].map(list => ({ path: `/api/staff/${list}/search`, body: { search: buyer, limit: 50, offset: 0 } })));
  // The usual list makes room for the answer.
  await expect(page.getByRole('heading', { name: 'Agents’ cash sales' })).toHaveCount(0);
  const hits = found(page).locator(':scope > li'); await expect(hits).toHaveCount(2);
  await expect(hits.nth(0)).toContainText('5 GB · 7 days · $10.00'); await expect(hits.nth(0)).toContainText('Cash with Tendai at Kuwadzana'); await expect(hits.nth(0)).toContainText(`Card ${serial} · PFI-0000000123`);
  // An online payment has no sale: the search answer itself says what was bought.
  await expect(hits.nth(1)).toContainText('Unlimited data · 1 day · $2.00'); await expect(hits.nth(1)).toContainText('Paid online'); await expect(hits.nth(1)).toContainText('PFI-0000000124');
  await expect(hits.nth(1).getByRole('button', { name: 'View receipt' })).toHaveCount(0);
  await expect(hits.nth(1).getByRole('button', { name: 'Invoice email status for PFI-0000000124' })).toBeVisible();
  await hits.nth(0).getByRole('button', { name: 'View receipt' }).click();
  await expect(hits.nth(0).getByRole('heading', { name: 'Customer’s receipt' })).toBeFocused(); await expect(hits.nth(0).locator('.private-receipt')).toContainText(`Card ${serial} · Kuwadzana`);
  await hits.nth(0).getByRole('button', { name: 'Hide receipt' }).click(); await expect(hits.nth(0).getByRole('button', { name: 'View receipt' })).toBeFocused();
  // An address belongs to a customer: it stays in the request body.
  const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, document.title]));
  for (const place of [kept, ...addresses]) expect(decodeURIComponent(place)).not.toContain(buyer);
  await field(page).fill('');
  await expect(page.getByRole('heading', { name: 'Agents’ cash sales' })).toBeVisible(); await expect(found(page)).toHaveCount(0); await expect(searchBox(page).getByRole('status')).toHaveCount(0);
});

test('the same field stands above the paid invoices and names the agent there too', async ({ page }) => {
  await open(page, admin); await openSales(page);
  const choice = page.getByRole('group', { name: 'Show sales' });
  // It is the first thing on the page, above the choice between the two lists.
  expect((await field(page).boundingBox())!.y).toBeLessThan((await choice.boundingBox())!.y);
  await page.getByRole('button', { name: 'Paid invoices', exact: true }).click(); const paidList = page.getByRole('list', { name: 'Paid invoices' }); await expect(paidList).toBeVisible();
  await expect(paidList).toContainText('Unlimited data · 1 day · $2.00 · Paid online');
  await find(page, serial); await expectAnswer(page, '2 purchases found.'); await expect(choice).toHaveCount(0);
  await expect(found(page)).toContainText('Cash with Tendai at Kuwadzana'); await expect(page.getByRole('list', { name: 'Paid invoices' })).toHaveCount(0);
  await searchBox(page).getByRole('button', { name: 'Clear search' }).click();
  await expect(field(page)).toBeFocused(); await expect(field(page)).toHaveValue(''); await expect(paidList).toBeVisible();
});

test('an SMS sale found by a search shows its message status, and more pages can be read', async ({ page }) => {
  const smsSale = sale({ delivery: 'sms', cardSerial: undefined }), offsets: unknown[] = [];
  await open(page, admin, (route, path) => {
    if (path === '/api/staff/sales/search') { const { offset } = route.request().postDataJSON(); offsets.push(offset); return respond(route, offset ? { sales: [paperSale()], hasMore: false, nextOffset: null } : { sales: [smsSale], hasMore: true, nextOffset: 50 }); }
    if (path === '/api/staff/invoices/search') return respond(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === `/api/staff/sales/${cardSaleId}/delivery`) return respond(route, { state: 'submitted', simulation: false, attempts: [] });
    return false;
  });
  await openSales(page); await find(page, buyer); await expectAnswer(page, '1+ purchases found.');
  await found(page).getByRole('button', { name: 'SMS status' }).click(); await expect(found(page).getByRole('region', { name: 'SMS status' })).toContainText('Submitted; delivery not yet confirmed');
  await page.getByRole('button', { name: 'Show more purchases' }).click();
  await expect(found(page).locator(':scope > li')).toHaveCount(2); await expect(page.getByRole('button', { name: 'Show more purchases' })).toHaveCount(0); expect(offsets).toEqual([0, 50]);
});

test('a cash sale known only by its invoice still opens its receipt', async ({ page }) => {
  await open(page, admin, (route, path) => path === '/api/staff/sales/search' ? respond(route, { sales: [], hasMore: false, nextOffset: null }) : path === '/api/staff/invoices/search' ? respond(route, { invoices: [invoice()], hasMore: false, nextOffset: null }) : false);
  await openSales(page); await find(page, 'pfi-123'); await expectAnswer(page, '1 purchase found.');
  await expect(found(page)).toContainText('$10.00'); await expect(found(page)).toContainText('Cash with an agent');
  await found(page).getByRole('button', { name: 'View receipt' }).click(); await expect(found(page).locator('.private-receipt')).toContainText('5 GB · 7 days · $10.00');
});

test('nothing found and an address search that could not compare everything say so', async ({ page }) => {
  let searchIncomplete = false, hit = false;
  await open(page, admin, (route, path) => path === '/api/staff/sales/search' ? respond(route, { sales: hit ? [sale()] : [], hasMore: false, nextOffset: null, ...(searchIncomplete && { searchIncomplete }) })
    : path === '/api/staff/invoices/search' ? respond(route, { invoices: [], hasMore: false, nextOffset: null, ...(searchIncomplete && { searchIncomplete }) }) : false);
  await openSales(page);
  await find(page, 'PFI-999'); await expectAnswer(page, 'Nothing found. Check the number and try again.');
  // The number can be right: this card was printed but never activated.
  await find(page, '7k3q 999'); await expectAnswer(page, 'Nothing found. Check the number. A card that is not activated yet has no sale.');
  await find(page, buyer); await expectAnswer(page, 'Nothing found. An email address is only known when the invoice was sent to it. Try the card or invoice number.');
  searchIncomplete = true;
  await find(page, buyer); await expectAnswer(page, 'Nothing found in the newest purchases. For an older one, use its card or invoice number.');
  hit = true;
  await find(page, buyer); await expectAnswer(page, '1 purchase found. Older ones may be missing. Use a card or invoice number to find them.');
});

for (const { name, status, error, text } of [
  { name: 'text that names no purchase', status: 400, error: 'invalid_search', text: 'That is not a card number, invoice number or email address. A card number looks like 7K3Q-014.' },
  { name: 'too many searches', status: 429, error: 'rate_limited', text: 'Too many searches. Wait a minute, then search again.' },
  { name: 'a service that cannot answer', status: 503, error: 'service_unavailable', text: 'PasoFi can’t answer right now. Wait a minute, then search again.' },
  { name: 'an old sign-in check', status: 428, error: 'staff_mfa_required', text: 'Verify your staff sign-in, then search again.' },
  { name: 'a conflict', status: 409, error: 'version_conflict', text: 'This record changed while you were reviewing it. Refresh and review the current details.' },
  { name: 'no connection', status: 0, error: '', text: 'No answer. Check your connection, then search again.' },
]) test(`${name} is told apart from nothing found`, async ({ page }) => {
  // One of the two lists answers: half an answer must never read as "nothing found".
  await open(page, admin, async (route, path) => { if (path !== '/api/staff/invoices/search') return path === '/api/staff/sales/search' ? respond(route, { sales: [], hasMore: false, nextOffset: null }) : false; if (!status) { await route.abort(); return true; } return respond(route, { error }, status); });
  await openSales(page); await find(page, serial);
  await expect(searchBox(page).getByRole('status')).toHaveText(text); await expect(found(page)).toHaveCount(0);
  if (status === 428) await expect(page.getByRole('button', { name: 'Verify staff sign-in' })).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Agents’ cash sales' })).toBeVisible(); await expect(field(page)).toHaveValue(serial);
  await expect(searchBox(page).getByRole('button', { name: 'Find', exact: true })).toBeEnabled();
});

for (const status of [401, 403]) test(`purchases leave the screen when the sign-in may no longer read them (${status})`, async ({ page }) => {
  let refused = false;
  await open(page, admin, (route, path) => refused && path === '/api/staff/sales/search' ? respond(route, { error: status === 401 ? 'unauthorized' : 'forbidden' }, status) : false);
  await openSales(page); await find(page, serial); await expect(found(page).locator(':scope > li')).toHaveCount(2);
  refused = true; await find(page, 'PFI-123');
  await expect(searchBox(page).getByRole('status')).not.toHaveText(/found/); await expect(found(page)).toHaveCount(0);
  // Neither an old result nor the list behind it stays readable.
  await expect(page.getByText('Cash with Tendai at Kuwadzana')).toHaveCount(0);
});

test('an answer that comes after the field was cleared changes nothing', async ({ page }) => {
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; });
  await open(page, admin, async (route, path) => { if (path === '/api/staff/sales/search') await held; return false; });
  await openSales(page); await find(page, serial); await expect(searchBox(page).getByRole('button', { name: 'Searching…' })).toBeDisabled();
  await field(page).fill(''); const late = page.waitForResponse('**/api/staff/sales/search'); release(); await late;
  await expect(page.getByRole('heading', { name: 'Agents’ cash sales' })).toBeVisible(); await expect(found(page)).toHaveCount(0); await expect(searchBox(page).getByRole('status')).toHaveCount(0);
});

const gate = () => { let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; }); return { held, release: () => release() }; };
test('more rows of an earlier search never join the answer to a newer one', async ({ page }) => {
  const newer = gate(), older = gate();
  await open(page, admin, async (route, path) => {
    if (path === '/api/staff/invoices/search') return respond(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path !== '/api/staff/sales/search') return false;
    const { search, offset } = route.request().postDataJSON();
    if (search === 'PFI-2') { await newer.held; return respond(route, { sales: [paperSale()], hasMore: false, nextOffset: null }); }
    if (offset) { await older.held; return respond(route, { sales: [sale({ id: '99999999-7777-4999-8999-999999999999' })], hasMore: false, nextOffset: null }); }
    return respond(route, { sales: [sale()], hasMore: true, nextOffset: 50 });
  });
  await openSales(page); await find(page, buyer); await expect(found(page).locator(':scope > li')).toHaveCount(1);
  await find(page, 'PFI-2'); const asked = page.waitForRequest(request => request.url().endsWith('/sales/search') && request.postDataJSON().offset === 50); await page.getByRole('button', { name: 'Show more purchases' }).click(); await asked;
  newer.release(); await expectAnswer(page, '1 purchase found.');
  const late = page.waitForResponse(response => response.url().endsWith('/sales/search') && response.request().postDataJSON().offset === 50); older.release(); await late; await page.evaluate(() => new Promise(done => setTimeout(done, 100)));
  await expect(found(page).locator(':scope > li')).toHaveCount(1); await expect(found(page)).not.toContainText(serial);
});

test('an answer never stands under a number it was not asked for', async ({ page }) => {
  const first = gate(); let asked = 0;
  await open(page, agent, async (route, path) => { if (path !== '/api/staff/sales/search') return false; if (!asked++) await first.held; return false; });
  await openAgentSection(page, 'Recent sales'); await find(page, serial);
  // Changed while it searches: the answer to the old number is dropped, and the new one can be asked for at once.
  const late = page.waitForResponse('**/api/staff/sales/search'); await field(page).fill('7K3Q-015'); await expect(searchBox(page).getByRole('button', { name: 'Find', exact: true })).toBeEnabled(); first.release(); await late; await page.evaluate(() => new Promise(done => setTimeout(done, 100)));
  await expect(searchBox(page).getByRole('status')).toHaveCount(0); await expect(page.locator('.sale-list > li')).toHaveCount(2); await expect(field(page)).toHaveValue('7K3Q-015');
  // Changed afterwards: the answer stays and says which number it belongs to, without taking the field away.
  await find(page, serial); await expectAnswer(page, '1 sale found.'); await expect(searchBox(page)).not.toContainText('This answer is for');
  await field(page).pressSequentially('5'); await expect(searchBox(page)).toContainText(`This answer is for ${serial}.`); await expect(field(page)).toBeFocused();
});

test('purchases found leave the screen when the sign-in has ended before a receipt is opened', async ({ page }) => {
  let ended = false;
  await open(page, admin, (route, path) => ended && path === '/api/staff/session' ? respond(route, { error: 'unauthorized' }, 401) : false);
  await openSales(page); await find(page, serial); await expect(found(page).locator(':scope > li')).toHaveCount(2);
  ended = true; await found(page).getByRole('button', { name: 'View receipt' }).click();
  await expect(page.getByRole('button', { name: 'Sign in again' })).toBeFocused(); await expect(page.getByText('Your session or verification has expired. Sign in again to continue.')).toBeVisible();
  await expect(found(page)).toHaveCount(0); await expect(page.getByText('Cash with Tendai at Kuwadzana')).toHaveCount(0);
});

test('an older service shows no search and no card check', async ({ page }) => {
  await open(page, admin, () => false, { salesSearch: undefined }); await openSales(page);
  await expect(page.getByRole('heading', { name: 'Agents’ cash sales' })).toBeVisible(); await expect(field(page)).toHaveCount(0);
  await openSales(page, 'Voucher cards'); await expect(page.getByRole('heading', { name: 'Print voucher cards' })).toBeVisible(); await expect(page.getByRole('heading', { name: 'Check a card' })).toHaveCount(0);
});

test('an agent finds one of their own sales under Recent sales, with the usual actions', async ({ page }) => {
  const asked: unknown[] = []; let sales = [sale()];
  await open(page, agent, (route, path) => { if (path === '/api/staff/invoices/search') throw new Error('an agent searches only sales'); if (path === '/api/staff/sales/search') { asked.push(route.request().postDataJSON()); return respond(route, { sales, hasMore: false, nextOffset: null }); } return false; });
  await expect(field(page)).toHaveCount(0); await openAgentSection(page, 'Recent sales');
  await expect(field(page)).toHaveAccessibleDescription('Card number or invoice number');
  const list = page.locator('.sale-list > li'); await expect(list).toHaveCount(2); await expect(list.nth(0)).toContainText(`Kuwadzana · Card ${serial}`);
  // Only an administrator may search by address, so it is not even sent.
  await find(page, buyer); await expectAnswer(page, 'Only an administrator can search by email. Type the card or invoice number.'); expect(asked).toEqual([]);
  await find(page, serial); await expectAnswer(page, '1 sale found.'); expect(asked).toEqual([{ search: serial, limit: 50, offset: 0 }]);
  await expect(list).toHaveCount(1); await expect(list.getByRole('button', { name: /refund/i })).toBeVisible();
  await list.getByRole('button', { name: 'View receipt' }).click(); await expect(list).toContainText(`Card ${serial}`); await expect(list.locator('.sale-opened, .private-receipt').first()).toBeVisible();
  sales = []; await find(page, '7K3Q-999'); await expectAnswer(page, 'Nothing found in your own sales. Check the number. A card that is not activated yet has no sale.'); await expect(list).toHaveCount(0);
  await searchBox(page).getByRole('button', { name: 'Clear search' }).click(); await expect(list).toHaveCount(2);
});

test('an agent whose search fails keeps the usual list', async ({ page }) => {
  await open(page, agent, async (route, path) => { if (path !== '/api/staff/sales/search') return false; await route.abort(); return true; });
  await openAgentSection(page, 'Recent sales'); await find(page, serial); await expectAnswer(page, 'No answer. Check your connection, then search again.');
  await expect(page.locator('.sale-list > li')).toHaveCount(2);
});

test('an older service gives an agent no search and no way from a sold card to its sale', async ({ page }) => {
  await open(page, agent, () => false, { salesSearch: undefined });
  await enterCode(page, code); await expect(page.getByText(`Card ${serial} is already activated. Don’t take payment for it again.`)).toBeVisible(); await expect(page.getByRole('button', { name: 'Open this sale' })).toHaveCount(0);
  await openAgentSection(page, 'Recent sales');
  await expect(page.locator('.sale-list > li')).toHaveCount(2); await expect(field(page)).toHaveCount(0);
});

const checkCard = (page: Page) => page.locator('section', { has: page.getByRole('heading', { name: 'Check a card' }) });
for (const { name, answer, text, opens } of [
  { name: 'sold', answer: card({ sale: soldTo }), text: `Card ${serial}: Sold by Tendai at Kuwadzana on ${soldOn}.`, opens: true },
  { name: 'not activated', answer: card({ state: 'printed' }), text: `Card ${serial}: Not activated yet.`, opens: false },
  { name: 'cancelled', answer: card({ state: 'void' }), text: `Card ${serial}: Cancelled.`, opens: false },
  { name: 'sold, without its sale', answer: card(), text: `Card ${serial}: Sold.`, opens: false },
]) test(`an administrator checks a card that is ${name}`, async ({ page }) => {
  const asked: unknown[] = [];
  await open(page, admin, (route, path) => { if (path !== '/api/staff/voucher-cards/lookup') return false; asked.push(route.request().postDataJSON()); return respond(route, answer); });
  await openSales(page, 'Voucher cards');
  await checkCard(page).getByLabel('Or type the 16-character code').fill('abcd efgh jklm npqr'); await checkCard(page).getByRole('button', { name: 'Check code' }).click();
  const status = checkCard(page).getByRole('status'); await expect(status).toHaveText(text); await expect(status).toBeFocused(); expect(asked).toEqual([{ code }]);
  const openSale = checkCard(page).getByRole('button', { name: 'Open this sale' }); await expect(openSale).toHaveCount(opens ? 1 : 0);
  if (opens) { await openSale.click(); await expect(checkCard(page).getByRole('heading', { name: 'Customer’s receipt' })).toBeFocused(); await checkCard(page).getByRole('button', { name: 'Hide receipt' }).click(); await expect(openSale).toBeFocused(); }
  // A card code is worth money: it is not kept for the way back from the sign-in check.
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toMatch(/ABCD.?EFGH/i);
});

test('a card sold by an agent who has left still names them', async ({ page }) => {
  await open(page, admin, (route, path) => path === '/api/staff/users' ? respond(route, { users: [admin, { ...agent, status: 'disabled' }], nextCursor: null }) : false);
  await openSales(page, 'Voucher cards'); await checkCard(page).getByLabel('Or type the 16-character code').fill(code); await checkCard(page).getByRole('button', { name: 'Check code' }).click();
  await expect(checkCard(page).getByRole('status')).toHaveText(`Card ${serial}: Sold by Tendai at Kuwadzana on ${soldOn}.`);
});

for (const { name, status, error, text } of [
  { name: 'unknown', status: 404, error: 'card_not_found', text: 'This card wasn’t recognised. Scan it again or enter the voucher code printed on it.' },
  { name: 'closed to this sign-in', status: 401, error: 'unauthorized', text: 'Your session or verification has expired. Sign in again to continue.' },
  { name: 'not allowed', status: 403, error: 'forbidden', text: 'Your account is not allowed to do this. If it should be, ask PasoFi or your administrator.' },
  { name: 'waiting for the sign-in check', status: 428, error: 'staff_mfa_required', text: 'Verify your staff sign-in, then check the card again.' },
  { name: 'unreadable for now', status: 503, error: 'service_unavailable', text: 'PasoFi can’t answer right now. Wait a minute, then check the card again.' },
  { name: 'asked for offline', status: 0, error: '', text: 'No answer. Check your connection, then check the card again.' },
]) test(`checking a card that is ${name} claims nothing about it`, async ({ page }) => {
  await open(page, admin, async (route, path) => { if (path !== '/api/staff/voucher-cards/lookup') return false; if (!status) { await route.abort(); return true; } return respond(route, { error }, status); });
  await openSales(page, 'Voucher cards');
  const entry = checkCard(page).getByLabel('Or type the 16-character code'), check = checkCard(page).getByRole('button', { name: 'Check code' }), answer = checkCard(page).getByRole('status');
  await entry.fill(serial); await check.click(); await expect(answer).toHaveText('That is the number of the card. Type the 16-character code printed below it, or find its purchase under Sales.');
  await entry.fill(code); await expect(answer).toHaveCount(0); await check.click();
  await expect(answer).toHaveText(text);
  await expect(checkCard(page).getByRole('button', { name: 'Open this sale' })).toHaveCount(0);
});

test('an agent opens the sale of a card they already sold', async ({ page }) => {
  let receipts = 0;
  await open(page, agent, async (route, path) => { if (!path.endsWith('/receipt')) return false; if (!receipts++) { await route.abort(); return true; } return respond(route, { receipt: { sale: sale(), voucher: { id: 'voucher', code: null, state: 'redeemed' } } }); });
  await enterCode(page, code); await expect(page.getByText(`Card ${serial} is already activated. Don’t take payment for it again.`, { exact: true })).toBeVisible();
  const openSale = page.getByRole('button', { name: 'Open this sale' }); await openSale.click();
  await expect(page.locator('.card-scan-actions .feedback')).toHaveCount(2); await openSale.click();
  await expect(page.locator('.private-receipt')).toContainText(`Card ${serial}`);
  // Only here is it known that the card was used, so only here the way back is named.
  await expect(page.locator('.private-receipt')).toContainText('Used: the customer has added it to their phone or account.'); await expect(page.locator('.private-receipt')).toContainText('The customer can enter the same code again on the PasoFi website, or sign in if they have an account.');
  // A new code starts afresh.
  await codeEntry(page).fill('ABCD'); await expect(openSale).toHaveCount(0);
});

test('a card another agent sold only says that it is activated', async ({ page }) => {
  await open(page, agent, (route, path) => path === '/api/staff/voucher-cards/lookup' ? respond(route, card()) : false);
  await enterCode(page, code); await expect(page.getByText(`Card ${serial} is already activated. Don’t take payment for it again.`, { exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: 'Open this sale' })).toHaveCount(0);
});

test('a sale made with a card is named by its number in the administrator’s list, others as before', async ({ page }) => {
  await open(page, admin, () => false, { salesSearch: undefined }); await openSales(page);
  const cells = page.locator('td[data-label="Delivery"]'); await expect(cells.nth(0)).toHaveText(`Card ${serial}`); await expect(cells.nth(1)).toHaveText('New voucher');
});

test('an invoice offers its email status to staff only once it is known to have been emailed', async ({ page }) => {
  await open(page, admin, () => false, { salesSearch: undefined }); await openSales(page); await page.getByRole('button', { name: 'Paid invoices', exact: true }).click();
  const list = page.getByRole('list', { name: 'Paid invoices' }).locator(':scope > li'); await expect(list).toHaveCount(2);
  await expect(list.nth(0).getByRole('button', { name: /status/i })).toHaveCount(0); await expect(list.nth(1).getByRole('button', { name: 'Invoice email status for PFI-0000000124' })).toHaveText('Invoice email status');
  await page.getByRole('button', { name: 'Agents’ cash sales', exact: true }).click(); await page.getByRole('button', { name: 'View receipt' }).first().click();
  await expect(page.locator('.private-receipt .invoice-action')).toBeVisible(); await expect(page.locator('.private-receipt').getByRole('button', { name: /status/i })).toHaveCount(0);
});

for (const width of [390, 375, 320]) test(`a whole invoice number can be read in the search on a phone of ${width} px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 }); await open(page, agent); await openAgentSection(page, 'Recent sales');
  const button = searchBox(page).getByRole('button', { name: 'Find', exact: true }); await field(page).fill('PFI-00000001234567');
  expect(await field(page).evaluate((input: HTMLInputElement) => input.scrollWidth - input.clientWidth)).toBe(0);
  const above = (await field(page).boundingBox())!, below = (await button.boundingBox())!; expect(below.y).toBeGreaterThanOrEqual(above.y + above.height); expect(Math.abs(below.width - above.width)).toBeLessThan(2); expect(below.height).toBeGreaterThanOrEqual(44);
  expect(await noSidewaysScroll(page)).toBe(0);
});
test('on a wide screen Find stands beside the field', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 }); await open(page, admin); await openSales(page);
  const input = (await field(page).boundingBox())!, button = (await searchBox(page).getByRole('button', { name: 'Find', exact: true }).boundingBox())!; expect(button.x).toBeGreaterThan(input.x + input.width); expect(Math.abs(button.y - input.y)).toBeLessThan(6);
});

for (const width of [360, 320]) test(`the search, its results and the card check fit a ${width} px phone`, async ({ page }) => {
  const long = { ...agent, displayName: 'Tendaishe-Mukudzei Chikwanhamutasa-Nyamupinga' };
  await page.setViewportSize({ width, height: 740 });
  await open(page, admin, (route, path) => path === '/api/staff/users' ? respond(route, { users: [admin, long], nextCursor: null }) : false);
  const targets = async (scope: string) => page.locator(`${scope} button:visible, ${scope} input:visible`).evaluateAll(items => items.map(item => ({ text: item.textContent || 'field', height: Math.round(item.getBoundingClientRect().height) })).filter(item => item.height < 44));
  // The end of a voucher code must not be cut off: staff read it out.
  const cutOff = (label: string) => page.getByLabel(label, { exact: true }).evaluate((input: HTMLInputElement) => input.scrollWidth - input.clientWidth);
  await openSales(page); await page.getByRole('button', { name: 'View receipt' }).first().click(); await expect(page.getByRole('heading', { name: 'Customer’s receipt' })).toBeVisible(); expect(await cutOff('Voucher code')).toBe(0);
  await find(page, serial); await expect(found(page)).toContainText('Unlimited data'); await found(page).getByRole('button', { name: 'View receipt' }).click(); await expect(page.getByRole('heading', { name: 'Customer’s receipt' })).toBeVisible(); expect(await cutOff('Voucher code')).toBe(0);
  expect(await noSidewaysScroll(page)).toBe(0); expect(await targets('.purchase-search')).toEqual([]); expect(await targets('.purchase-hits')).toEqual([]);
  await openSales(page, 'Voucher cards'); await checkCard(page).getByLabel('Or type the 16-character code').fill(code); await checkCard(page).getByRole('button', { name: 'Check code' }).click();
  await expect(checkCard(page).getByRole('button', { name: 'Open this sale' })).toBeVisible(); expect(await noSidewaysScroll(page)).toBe(0); expect(await targets('.card-scan-actions')).toEqual([]); expect(await cutOff('Or type the 16-character code')).toBe(0);
  await checkCard(page).getByRole('button', { name: 'Open this sale' }).click(); await expect(checkCard(page).getByRole('button', { name: 'Invoice PDF' })).toBeVisible(); expect(await cutOff('Voucher code')).toBe(0); expect(await noSidewaysScroll(page)).toBe(0); expect(await targets('.sale-opened')).toEqual([]);
});
