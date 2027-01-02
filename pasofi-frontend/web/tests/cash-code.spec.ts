import { expect, test, type Page, type Route } from '@playwright/test';
import jsQR from 'jsqr';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QRCodeSVG } from 'qrcode.react';
import type { Capabilities, Staff } from '../src/business';
import { cashCodeFromScan, cashCodeUrl } from '../src/cash-code';
import { printedVoucherUrl } from '../src/printed-voucher';
import { scanButton } from './agent-menu';
import { usageSnapshot } from './usage-fixture';
import { voucherField } from './voucher-field';

const kuwadzana = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true };
const lawfield = { id: 'eeeeeeee-dddd-4ddd-8ddd-dddddddddddd', name: 'Lawfield Farm', cashSalesApproved: true };
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [], version: 1, mfaVerified: true, mfaEnrolled: true };
const product = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const mini = { ...product, id: 'mini', price_minor: 50, byte_limit: '2000000000', validity_seconds: 259200 };
const terms = { priceMinor: 50, currency: 'USD', byteLimit: '2000000000', validitySeconds: 259200, allowanceType: 'metered' };
const capabilities: Capabilities = {
  demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true,
  paperCashReceipts: true, voucherCards: true, voucherCardPrinting: true, deliverySms: false, networkAccess: false, mobileCookies: false,
  invoices: true, invoiceEmail: true,
};
const code = 'ABCDEFGHJK', pairingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', saleId = 'ffffffff-eeee-4eee-8eee-eeeeeeeeeeee';
const soon = () => new Date(Date.now() + 300_000).toISOString(), now = new Date().toISOString();
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const link = (value = code) => { const url = new URL(cashCodeUrl(value)); return url.pathname + url.hash; };
const stored = (page: Page) => page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }));
const cashTick = (page: Page) => page.getByRole('checkbox', { name: /received .*0\.50 in cash/i });
const confirmSale = (page: Page) => page.getByRole('button', { name: 'Confirm cash and issue voucher' });

/** A fake rear camera that films a QR code; iPhone Safari's decoder reads it. */
async function cameraShowing(page: Page, value: string) {
  const markup = renderToStaticMarkup(createElement(QRCodeSVG, { value, size: 360, marginSize: 4, level: 'M' }));
  const svg = markup.includes('xmlns=') ? markup : markup.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  await page.addInitScript(svg => {
    delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
    const getUserMedia = async () => {
      const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 640;
      const context = canvas.getContext('2d')!, image = new Image();
      image.src = `data:image/svg+xml;base64,${btoa(svg)}`; await image.decode();
      const draw = () => { context.fillStyle = '#fff'; context.fillRect(0, 0, 480, 640); context.drawImage(image, 60, 140, 360, 360); };
      draw(); setInterval(draw, 50);
      return canvas.captureStream(20);
    };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  }, svg);
}

type Agent = { staff?: Staff; signedIn?: () => boolean; sites?: typeof kuwadzana[]; shiftAt?: string; lookup?: (body: { code: string; siteId: string }) => [unknown, number?] };
async function agentApi(page: Page, { staff = agent, signedIn = () => true, sites = [kuwadzana], shiftAt, lookup }: Agent = {}) {
  const sales: unknown[] = [], lookups: { code: string; siteId: string }[] = [], addresses: string[] = [];
  page.on('request', request => addresses.push(request.url()));
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/staff/session') return signedIn() ? json(route, staff) : json(route, { error: 'staff_session_required' }, 401);
    if (path === '/api/staff/onesa/availability') return json(route, { origin: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites });
    if (path === '/api/bundles') return json(route, { products: [product, mini] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: 'flex', quantity: 3 }, { agentId: agent.staffId, bundleId: 'mini', quantity: 3 }] });
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: shiftAt ? [{ id: saleId, agentId: agent.staffId, siteId: shiftAt, currency: 'USD', openingMinor: '500', openedAt: now, closedAt: null, countedMinor: null, expectedMinor: '500', differenceMinor: null,
      closeNote: null, saleCount: '0', salesMinor: '0', commissionMinor: '0', refundsMinor: '0', commissionReversedMinor: '0' }] : [], currencies: ['USD'] });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [] });
    if (path === '/api/staff/cash-references/lookup') {
      const body = request.postDataJSON(); lookups.push(body);
      const [answer, status] = lookup?.(body) ?? [{ status: 'pending', expiresAt: soon(), quote: { bundleId: 'mini', siteId: body.siteId, siteName: sites.find(site => site.id === body.siteId)!.name, ...terms } }];
      return json(route, answer, status);
    }
    if (path === '/api/staff/sales' && method === 'POST') {
      const body = request.postDataJSON(); sales.push(body);
      return json(route, { replayed: false, invoice: null, sale: { id: saleId, agentId: agent.staffId, siteId: body.siteId, siteName: 'Kuwadzana', bundleId: 'mini', commissionMinor: 0, commissionBps: 0, ...terms,
        soldAt: now, startBy: soon(), delivery: 'receipt', simulation: false, payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 50, currency: 'USD', confirmedAt: now, confirmedBy: agent.staffId } } }, 201);
    }
    if (path === '/api/staff/sales') return json(route, { sales: [], hasMore: false, nextOffset: null });
    return json(route, { error: 'not_found' }, 404);
  });
  return { sales, lookups, addresses };
}
const soldTo = (siteId: string) => ({ siteId, bundleId: 'mini', delivery: 'receipt', pairingCode: code, invoiceDelivery: { channel: 'download' }, payment: { method: 'cash', confirmed: true, amountMinor: 50, currency: 'USD' } });

test('only a PasoFi staff link or a bare code counts as a customer’s code', () => {
  expect(cashCodeUrl('abcde-fghjk')).toBe(`https://pasofi.mobile.onesa.eu/admin#cash?code=${code}`);
  expect(cashCodeFromScan(cashCodeUrl(code))).toBe(code);
  expect(cashCodeFromScan(' abcde-fghjk ')).toBe(code);
  for (const other of [printedVoucherUrl('ABCDEFGHJKLMNPQR'), 'ABCDEFGHJKLMNPQR', 'https://example.com/#cash?code=' + code, `http://pasofi.mobile.onesa.eu/admin#cash?code=${code}`,
    `https://pasofi.mobile.onesa.eu/admin#cash?code=${code}&code=${code}`, `https://pasofi.mobile.onesa.eu/admin?code=${code}`, 'SHORT', '']) expect(cashCodeFromScan(other)).toBeNull();
});

test('an agent scans the customer’s screen, takes the cash and sells without typing anything', async ({ page }) => {
  await cameraShowing(page, cashCodeUrl(code));
  const state = await agentApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin');
  await scanButton(page).click();
  await expect(page.locator('.sale-card .summary-tile').getByText('$0.50', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.card-scanner')).toHaveCount(0);
  expect(state.lookups).toEqual([{ code, siteId: kuwadzana.id }]);
  await expect(page.locator('.sale-card .summary-tile')).toContainText('2 GB · 3 days'); await expect(page.locator('.sale-card .summary-tile')).toContainText(`Customer’s code ${code}`);
  // The scan alone sells nothing: the agent still confirms the cash, which is now in view.
  await expect(cashTick(page)).toBeInViewport(); await expect(cashTick(page)).not.toBeChecked();
  await expect(confirmSale(page)).toBeDisabled(); expect(state.sales).toEqual([]);
  await cashTick(page).check(); await confirmSale(page).click();
  await expect(page.getByText('Sale confirmed: $0.50.', { exact: false })).toBeVisible();
  expect(state.sales).toEqual([soldTo(kuwadzana.id)]);
  // Ready for the next customer, who may have no code.
  await expect(page.getByLabel('Or sell a new voucher')).toHaveValue(''); await expect(page.locator('.sale-card .summary-tile')).toHaveCount(0);
  expect(await stored(page)).not.toContain(code);
});

test('the voucher card button also accepts a customer’s code', async ({ page }) => {
  await cameraShowing(page, cashCodeUrl(code));
  const state = await agentApi(page);
  await page.goto('/admin');
  await scanButton(page).click();
  await expect(page.locator('.sale-card .summary-tile').getByText('$0.50', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.sale-card .summary-tile')).toContainText(`Customer’s code ${code}`);
  expect(state.lookups).toHaveLength(1);
});

test('a code opened with the phone’s camera is checked at the site of the open shift and leaves no trace in the address', async ({ page }) => {
  const state = await agentApi(page, { sites: [kuwadzana, lawfield], shiftAt: lawfield.id });
  await page.goto(link());
  await expect(page.locator('.sale-card .summary-tile').getByText('$0.50', { exact: true })).toBeVisible();
  expect(state.lookups).toEqual([{ code, siteId: lawfield.id }]);
  expect(new URL(page.url()).hash).toBe('');
  expect(await stored(page)).not.toContain(code);
  expect(state.addresses.filter(address => new URL(address).pathname.startsWith('/api')).join()).not.toContain(code);
  await cashTick(page).check(); await confirmSale(page).click();
  await expect.poll(() => state.sales).toEqual([soldTo(lawfield.id)]);
});

test('a customer’s code opened without a known site waits for the site, and is then checked by itself', async ({ page }) => {
  const state = await agentApi(page, { sites: [kuwadzana, lawfield] });
  await page.goto(link());
  await expect(page.getByText('Choose where you’re selling to check the code.')).toBeVisible();
  expect(state.lookups).toEqual([]);
  await page.getByRole('combobox', { name: 'Selling at', exact: true }).selectOption(kuwadzana.id);
  await expect(page.locator('.sale-card .summary-tile').getByText('$0.50', { exact: true })).toBeVisible();
  expect(state.lookups).toEqual([{ code, siteId: kuwadzana.id }]);
});

test('a code scanned before signing in waits for the agent, and a second scan replaces the first', async ({ page }) => {
  let signedIn = false;
  const state = await agentApi(page, { signedIn: () => signedIn });
  await page.goto(link());
  await expect(page.getByText('Agents: sign in within five minutes', { exact: false })).toBeVisible();
  expect(state.lookups).toEqual([]);
  // Sign-in leaves this page and comes back to it.
  signedIn = true; await page.goto('/admin');
  await expect(page.locator('.sale-card .summary-tile').getByText('$0.50', { exact: true })).toBeVisible();
  await cashTick(page).check();
  await page.evaluate(hash => { location.hash = hash; }, new URL(cashCodeUrl('LMNPQRSTUV')).hash);
  await expect.poll(() => state.lookups.map(item => item.code)).toEqual([code, 'LMNPQRSTUV']);
  await expect(cashTick(page)).not.toBeChecked(); expect(state.sales).toEqual([]);
});

test('an old code is refused, a broken link is ignored, and another role is told to use an agent account', async ({ page }) => {
  let role: Staff['role'] = 'agent';
  const state = await agentApi(page, { lookup: () => [{ error: 'pairing_unavailable' }, 409] });
  await page.goto(link());
  await expect.poll(() => state.lookups.length).toBe(1);
  // The refusal is shown where codes are scanned or typed, and there is nothing to take cash for.
  await expect(page.locator('.card-scan-actions [role="status"]')).toBeVisible();
  await expect(confirmSale(page)).toHaveCount(0);
  await page.goto('about:blank'); await page.goto('/admin#cash?code=not-a-code');
  await expect(scanButton(page)).toBeVisible();
  expect(new URL(page.url()).hash).toBe(''); expect(state.lookups).toHaveLength(1);
  role = 'support';
  await page.route('**/api/staff/session', route => json(route, { ...agent, role }));
  await page.goto('about:blank'); await page.goto(link());
  await expect(page.getByText('Only an agent can complete the sale.', { exact: false })).toBeVisible();
  expect(state.lookups).toHaveLength(1);
});

async function customerApi(page: Page, state: { status: string; redeemFails?: boolean }) {
  const redeemed: string[] = [], customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === '/api/capabilities') return json(route, { ...capabilities, invoices: false });
    if (path === '/api/bundles') return json(route, { products: [product, mini] });
    if (path === '/api/sites') return json(route, { sites: [kuwadzana] });
    if (path === '/api/session' || path === '/api/session/guest') return json(route, { customerId, guest: true });
    if (path === '/api/receipt-pairings') return json(route, { pairing: { id: pairingId, code, expiresAt: soon(), status: 'pending', quote: { bundleId: 'mini', siteId: null, siteName: null, ...terms } } }, 201);
    if (path === `/api/receipt-pairings/${pairingId}`) return json(route, state.status === 'ready' ? { status: 'ready', receipt: { sale: { id: saleId, siteName: 'Kuwadzana', bundleId: 'mini', soldAt: now, startBy: soon(), delivery: 'receipt', simulation: false, ...terms,
      payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 50, currency: 'USD', confirmedAt: now } }, voucher: { id: saleId, code: 'ABCDEFGHJKLMNPQR', state: 'valid' } } } : { status: state.status });
    if (path === '/api/vouchers/redeem') { redeemed.push(request.postDataJSON().code); return state.redeemFails ? json(route, { error: 'service_unavailable' }, 503) : json(route, { entitlementId: saleId, replayed: false }); }
    if (path === '/api/access') return json(route, { customerId, entitlements: redeemed.length && !state.redeemFails ? [{ id: saleId, bundle_id: 'mini', byte_limit: '2000000000', consumed_bytes: '0', validity_seconds: 259200, activated_at: null, revoked_at: null, start_by: soon() }] : [], hasMore: false, nextOffset: null });
    return json(route, { error: 'not_found' }, 404);
  });
  return redeemed;
}
/** What a camera would read from the QR code on the customer's screen. */
async function readShownCode(page: Page) {
  const shot = await page.locator('.pairing-qr').screenshot();
  const { data, width, height } = await page.evaluate(async source => {
    const image = new Image(); image.src = `data:image/png;base64,${source}`; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0);
    return { data: [...context.getImageData(0, 0, canvas.width, canvas.height).data], width: canvas.width, height: canvas.height };
  }, shot.toString('base64'));
  return jsQR(new Uint8ClampedArray(data), width, height, { inversionAttempts: 'dontInvert' })?.data;
}

for (const width of [320, 390]) test(`a customer shows a readable QR code with the written code under it at ${width} px, and the bundle arrives by itself`, async ({ page }) => {
  const state = { status: 'pending' }, redeemed = await customerApi(page, state);
  await page.setViewportSize({ width, height: 700 });
  await page.goto('/#receipt?bundle=mini');
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  const card = page.locator('.pairing-card'), qr = card.locator('.pairing-qr');
  await expect(card.getByText(code, { exact: true })).toBeVisible();
  expect(await readShownCode(page)).toBe(cashCodeUrl(code));
  const [picture, written, frame] = await Promise.all([qr.boundingBox(), card.locator('strong').boundingBox(), card.boundingBox()]);
  expect(picture!.width).toBeGreaterThanOrEqual(192); expect(written!.y).toBeGreaterThanOrEqual(picture!.y + picture!.height);
  expect(picture!.x).toBeGreaterThanOrEqual(frame!.x); expect(picture!.x + picture!.width).toBeLessThanOrEqual(frame!.x + frame!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  expect(redeemed).toEqual([]);
  state.status = 'ready';
  await expect(page.getByText('Payment received. Your bundle’s time starts when you first connect.', { exact: false })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Ready · time starts when you connect', { exact: true })).toBeVisible();
  expect(redeemed).toEqual(['ABCDEFGHJKLMNPQR']);
});

test('a used-up code no longer shows a QR code, and a failed activation keeps the receipt', async ({ page }) => {
  const state = { status: 'expired', redeemFails: true }, redeemed = await customerApi(page, state);
  await page.goto('/#receipt?bundle=mini');
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText('Code expired · get a new code', { exact: true })).toBeVisible();
  await expect(page.locator('.pairing-qr')).toHaveCount(0);
  state.status = 'ready';
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByLabel('Private voucher')).toHaveValue('ABCDEFGHJKLMNPQR');
  await expect.poll(() => redeemed.length).toBe(1);
  const retry = page.getByRole('button', { name: "Redeem this receipt's voucher" });
  await expect(retry).toBeEnabled();
  state.redeemFails = false; await retry.click();
  await expect(page.getByText('Payment received. Your bundle’s time starts when you first connect.', { exact: false })).toBeVisible();
  expect(redeemed).toHaveLength(2);
});

const day = { id: 'unlimited-1d-v1', allowance_type: 'time_only', price_minor: 200, currency: 'USD', byte_limit: null, validity_seconds: 86400 };
const cheap = { ...mini, allowance_type: 'metered' };
const quoteOf = (bundleId: string) => { const item = bundleId === cheap.id ? cheap : day; return { bundleId, siteId: null, siteName: null, priceMinor: item.price_minor, currency: 'USD', byteLimit: item.byte_limit, validitySeconds: item.validity_seconds, allowanceType: item.allowance_type }; };
const paidAnswer = (bundleId: string) => ({ status: 'ready', receipt: { sale: { id: saleId, siteName: 'Kuwadzana', soldAt: now, startBy: soon(), delivery: 'receipt', simulation: false, ...quoteOf(bundleId),
  payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 50, currency: 'USD', confirmedAt: now } }, voucher: { id: saleId, code: 'ABCDEFGHJKLMNPQR', state: 'valid' } } });
/** The service's own rules for cash codes: one per request key, for one bundle, and none is cancelled after it was paid. */
async function cashDesk(page: Page) {
  const codes: { key: string; id: string; code: string; bundleId: string; status: string }[] = [], cancels: string[] = [], redeemed: string[] = [], customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const desk = { codes, cancels, redeemed, cancelFails: false };
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/api/v2/', '/api/');
    if (path === '/api/capabilities') return json(route, { ...capabilities, invoices: false, allowanceContractVersion: 2 });
    if (path === '/api/bundles') return json(route, { products: [cheap, day] });
    if (path === '/api/sites') return json(route, { sites: [kuwadzana] });
    if (path === '/api/session' || path === '/api/session/guest') return json(route, { customerId, guest: true });
    if (path === '/api/access') return json(route, { customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/vouchers/redeem') { redeemed.push(request.postDataJSON().code); return json(route, { entitlementId: saleId, replayed: false }); }
    const found = /^\/api\/receipt-pairings(?:\/([^/]+))?(\/cancel)?$/.exec(path);
    if (!found) return json(route, { error: 'not_found' }, 404);
    if (!found[1]) {
      const { bundleId } = request.postDataJSON() as { bundleId: string }, key = request.headers()['idempotency-key'];
      let row = codes.find(item => item.key === key);
      if (row && row.bundleId !== bundleId) return json(route, { error: 'idempotency_conflict' }, 409);
      if (!row) codes.push(row = { key, id: `cccccccc-cccc-4ccc-8ccc-${String(codes.length + 1).padStart(12, '0')}`, code: `CODE${'ABCDEFGH'[codes.length].repeat(6)}`, bundleId, status: 'pending' });
      return json(route, { pairing: { id: row.id, code: row.code, expiresAt: soon(), status: row.status, quote: quoteOf(row.bundleId) } }, 201);
    }
    const row = codes.find(item => item.id === found[1])!;
    if (found[2]) {
      cancels.push(row.id);
      if (desk.cancelFails) return json(route, { error: 'service_unavailable' }, 503);
      if (row.status === 'ready') return json(route, { error: 'pairing_already_paid' }, 409);
      row.status = 'cancelled'; return json(route, { status: 'cancelled' });
    }
    // The payment shows only once its cancel was tried, so a slow run cannot see it earlier in the regular check.
    const seen = row.status === 'ready' && !cancels.includes(row.id) ? 'pending' : row.status;
    return json(route, seen === 'ready' ? paidAnswer(row.bundleId) : { status: seen, quote: quoteOf(row.bundleId) });
  });
  return desk;
}
const bundlesTab = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' }).filter({ visible: true }).getByRole('button', { name: 'Bundles', exact: true });
async function chooseInCatalogue(page: Page, item: { id: string }) {
  await bundlesTab(page).click();
  if (item.id === day.id) await page.getByRole('tab', { name: 'Unlimited Bundles' }).click();
  await page.locator(`[data-bundle-id="${item.id}"]`).getByRole('button', { name: /^Buy/ }).click();
  await expect(page.getByRole('combobox', { name: 'Cash bundle' }).or(page.locator('.pairing-card')).first()).toBeVisible();
}
const getCode = (page: Page) => page.getByRole('button', { name: 'Get a code for the agent' });
const codeCard = (page: Page) => page.locator('.pairing-card');
const chosen = (page: Page) => page.getByRole('combobox', { name: 'Cash bundle' });

for (const [name, before] of [
  ['is still open', async () => {}],
  ['has expired', async (page: Page, desk: Awaited<ReturnType<typeof cashDesk>>) => {
    // It runs out after its screen was left, so nothing here has noticed yet.
    await bundlesTab(page).click(); await expect(codeCard(page)).toHaveCount(0); desk.codes[0].status = 'expired';
  }],
  ['is still open after a reload', async (page: Page) => { await page.reload(); }],
] as const) test(`the agent’s code is for the bundle just chosen when an earlier code ${name}`, async ({ page }) => {
  const desk = await cashDesk(page); await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/'); await chooseInCatalogue(page, cheap); await getCode(page).click();
  await expect(codeCard(page)).toContainText('$0.50');
  await before(page, desk);
  await chooseInCatalogue(page, day);
  await expect(getCode(page)).toBeEnabled(); await expect(chosen(page)).toHaveValue(day.id);
  await expect(page.locator('.customer-order-summary')).toContainText('$2.00');
  await expect(codeCard(page)).toHaveCount(0); await expect(page.getByText(desk.codes[0].code)).toHaveCount(0);
  await getCode(page).click();
  await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible();
  await expect(codeCard(page)).toContainText('$2.00'); await expect(codeCard(page)).not.toContainText('$0.50');
  expect(await readShownCode(page)).toBe(cashCodeUrl('CODEBBBBBB'));
  expect(desk.codes.map(item => item.bundleId)).toEqual([cheap.id, day.id]);
  expect(desk.codes[0].status).toBe(name === 'has expired' ? 'expired' : 'cancelled');
  // A reload keeps the new code.
  await page.reload(); await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible();
  await expect(codeCard(page)).toContainText('$2.00'); expect(desk.codes).toHaveLength(2);
});
test('a bundle changed on the cash screen keeps its code after a reload', async ({ page }) => {
  const desk = await cashDesk(page);
  await page.goto('/#receipt?bundle=mini'); await expect(getCode(page)).toBeEnabled();
  await chosen(page).selectOption(day.id); await getCode(page).click();
  await expect(codeCard(page)).toContainText('$2.00');
  await page.reload(); await expect(codeCard(page).getByText('CODEAAAAAA', { exact: true })).toBeVisible();
  await expect(codeCard(page)).toContainText('$2.00'); expect(desk.codes).toHaveLength(1); expect(desk.cancels).toEqual([]);
});
test('an earlier code the agent was just paid for is kept, and its bundle is added', async ({ page }) => {
  const desk = await cashDesk(page);
  await page.goto('/'); await chooseInCatalogue(page, cheap); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, day); await expect(getCode(page)).toBeEnabled();
  desk.codes[0].status = 'ready'; await getCode(page).click();
  await expect(page.getByText('Your bundle’s time starts when you first connect.', { exact: false })).toBeVisible({ timeout: 15_000 });
  expect(desk.codes).toHaveLength(1); expect(desk.redeemed).toEqual(['ABCDEFGHJKLMNPQR']);
});
test('no second code is made while the earlier one could not be cancelled', async ({ page }) => {
  const desk = await cashDesk(page);
  await page.goto('/'); await chooseInCatalogue(page, cheap); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, day); await expect(getCode(page)).toBeEnabled();
  desk.cancelFails = true; await getCode(page).click();
  await expect.poll(() => desk.cancels.length).toBe(1); await expect(getCode(page)).toBeEnabled();
  await expect(codeCard(page)).toHaveCount(0); expect(desk.codes).toHaveLength(1);
  await expect(page.getByText('We could not get your code. Do not pay yet. Check your connection and try again.', { exact: true })).toBeVisible();
  desk.cancelFails = false; await getCode(page).click();
  await expect(codeCard(page)).toContainText('$2.00'); expect(desk.codes.map(item => item.status)).toEqual(['cancelled', 'pending']);
});

/** Lets the service answer one request for a code at once, and delivers that answer only later. */
async function slowAnswer(page: Page, desk: Awaited<ReturnType<typeof cashDesk>>, row: number) {
  let release!: () => void, asked = false;
  const released = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/receipt-pairings', async route => {
    if (asked) return route.fallback();
    asked = true; const { id, code, bundleId, status } = desk.codes[row];
    await released;
    await json(route, { pairing: { id, code, expiresAt: soon(), status, quote: quoteOf(bundleId) } }, 201);
  });
  return { asked: () => asked, release };
}
test('a slow answer for the earlier code never replaces the new one', async ({ page }) => {
  const desk = await cashDesk(page);
  await page.goto('/'); await chooseInCatalogue(page, cheap); await getCode(page).click(); await expect(codeCard(page)).toContainText('$0.50');
  // The screen asks for the saved code again when it opens, and this answer takes its time.
  const slow = await slowAnswer(page, desk, 0);
  await page.reload(); await expect.poll(slow.asked).toBe(true);
  await chooseInCatalogue(page, day); await getCode(page).click();
  await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible();
  const late = page.waitForResponse(response => response.url().endsWith('/receipt-pairings')); slow.release(); await late;
  await page.waitForTimeout(500);
  await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible(); await expect(codeCard(page)).toContainText('$2.00');
  expect(desk.codes.map(item => item.status)).toEqual(['cancelled', 'pending']);
  // The request for the new code is still saved, so the agent's payment reaches the customer.
  await page.reload(); await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible(); expect(desk.codes).toHaveLength(2);
});
/** Holds the regular check of the first code, taps for a code, and lets the check answer before the tap's own session read. */
async function tapDuringCheck(page: Page, desk: Awaited<ReturnType<typeof cashDesk>>, settled: 'expired' | 'ready') {
  let answer!: () => void, session!: () => void, checking = false, tapped = false, sessionAsked = false;
  const answered = new Promise<void>(resolve => { answer = resolve; }), sessionBack = new Promise<void>(resolve => { session = resolve; }), { id } = desk.codes[0];
  await page.route(url => url.pathname.endsWith(`/receipt-pairings/${id}`), async route => {
    if (checking) return route.fallback();
    checking = true; await answered;
    await json(route, settled === 'ready' ? paidAnswer(cheap.id) : { status: settled, quote: quoteOf(cheap.id) });
  });
  await page.route(url => url.pathname === '/api/session', async route => {
    if (!tapped || sessionAsked) return route.fallback();
    sessionAsked = true; await sessionBack; await route.fallback();
  });
  await expect.poll(() => checking, { timeout: 15_000 }).toBe(true);
  desk.codes[0].status = settled; tapped = true;
  await getCode(page).click(); await expect.poll(() => sessionAsked).toBe(true);
  const late = page.waitForResponse(response => response.url().endsWith(`/receipt-pairings/${id}`)); answer(); await late;
  await page.waitForTimeout(300); session();
}
test('a code that closes while the customer asks for another bundle never shows its price there', async ({ page }) => {
  const desk = await cashDesk(page);
  await page.goto('/'); await chooseInCatalogue(page, cheap); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, day); await expect(getCode(page)).toBeEnabled();
  let fail!: () => void, asked = false; const failed = new Promise<void>(resolve => { fail = resolve; });
  await page.route('**/receipt-pairings', async route => { asked = true; await failed; await route.abort('connectionreset'); }, { times: 1 });
  await tapDuringCheck(page, desk, 'expired');
  await expect.poll(() => asked).toBe(true);
  await expect(codeCard(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Cancel this code' })).toHaveCount(0);
  fail();
  await expect(page.getByText('We could not get your code. Do not pay yet. Check your connection and try again.', { exact: true })).toBeVisible();
  await expect(codeCard(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Get my code again' }).click();
  await expect(codeCard(page)).toContainText('$2.00'); expect(desk.codes.map(item => item.bundleId)).toEqual([cheap.id, day.id]);
});
test('a code paid while the customer asks for another bundle is the only one, and its bundle is added', async ({ page }) => {
  const desk = await cashDesk(page);
  await page.goto('/'); await chooseInCatalogue(page, cheap); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, day); await expect(getCode(page)).toBeEnabled();
  await tapDuringCheck(page, desk, 'ready');
  await expect(page.getByText('Your bundle’s time starts when you first connect.', { exact: false })).toBeVisible({ timeout: 15_000 });
  expect(desk.codes).toHaveLength(1); expect(desk.redeemed).toEqual(['ABCDEFGHJKLMNPQR']);
});
for (const first of ['the check', 'the tap'] as const) test(`one tap is enough after a code has run out, when ${first} is answered first`, async ({ page }) => {
  // Five minutes pass at once by the page's own clock.
  await page.addInitScript(() => { const real = performance.now.bind(performance), page = window as unknown as { skip: number }; page.skip = 0; performance.now = () => real() + page.skip; });
  const desk = await cashDesk(page);
  await page.goto('/'); await chooseInCatalogue(page, cheap); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  const runOut = () => page.evaluate(() => { (window as unknown as { skip: number }).skip = 301_000; });
  if (first === 'the check') { await runOut(); await tapDuringCheck(page, desk, 'expired'); }
  else {
    let answer!: () => void, checking = false; const answered = new Promise<void>(resolve => { answer = resolve; });
    await page.route(/\/receipt-pairings\/[^/]+$/, async route => { if (checking) return route.fallback(); checking = true; await answered; await route.fallback(); });
    desk.codes[0].status = 'expired'; await runOut(); await expect.poll(() => checking, { timeout: 15_000 }).toBe(true);
    await getCode(page).click(); await expect.poll(() => desk.codes.length).toBe(2); answer();
  }
  await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible();
  await expect(codeCard(page)).toContainText('$0.50'); expect(desk.codes.map(item => item.status)).toEqual(['expired', 'pending']);
});
test('choosing no bundle while a code is open keeps the bundle list on the screen', async ({ page }) => {
  const desk = await cashDesk(page);
  await page.goto('/'); await chooseInCatalogue(page, cheap); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, day); await expect(getCode(page)).toBeEnabled();
  await chosen(page).selectOption('');
  await expect(chosen(page)).toBeEnabled(); await expect(getCode(page)).toBeDisabled(); await expect(codeCard(page)).toHaveCount(0);
  await chosen(page).selectOption(day.id); await getCode(page).click();
  await expect(codeCard(page)).toContainText('$2.00'); expect(desk.codes.map(item => item.status)).toEqual(['cancelled', 'pending']);
});
test('an expired code does not stand in for the one being fetched', async ({ page }) => {
  const desk = await cashDesk(page);
  await page.goto('/'); await chooseInCatalogue(page, cheap); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  desk.codes[0].status = 'expired'; await expect(codeCard(page)).toContainText('Code expired', { timeout: 15_000 });
  let fail!: () => void; const failed = new Promise<void>(resolve => { fail = resolve; });
  await page.route('**/receipt-pairings', async route => { await failed; await route.abort('connectionreset'); }, { times: 1 });
  await chosen(page).selectOption(day.id); await getCode(page).click();
  await expect(getCode(page).or(page.getByRole('button', { name: 'Get my code again' }))).toBeDisabled();
  await expect(codeCard(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Cancel this code' })).toHaveCount(0);
  fail();
  await expect(page.getByText('We could not get your code. Do not pay yet. Check your connection and try again.', { exact: true })).toBeVisible();
  await expect(codeCard(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Get my code again' }).click();
  await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible(); await expect(codeCard(page)).toContainText('$2.00');
});

for (const name of ['before the page is opened again', 'a little later', 'while the service is down', 'but the answer is lost'] as const) test(`cash confirmed after the page was closed still brings the bundle (${name})`, async ({ context }) => {
  const state = { status: 'pending' }, first = await context.newPage();
  await customerApi(first, state);
  await first.goto('/#receipt?bundle=mini');
  await first.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(first.locator('.pairing-card').getByText(code, { exact: true })).toBeVisible();
  // The Wi-Fi window closes: the code and its receipt are gone, the session is not.
  await first.close();
  if (name !== 'a little later') state.status = 'ready';
  const page = await context.newPage(); await page.clock.install();
  const redeemed = await customerApi(page, state); let asked = 0, tries = 0;
  const added = () => redeemed.length > 0, customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await page.route('**/api/capabilities', route => json(route, { ...capabilities, networkAccess: true }));
  await page.route(url => url.pathname === '/api/network/sites', route => json(route, { accessPoints: [{ nasId: saleId, siteId: kuwadzana.id, siteName: 'Kuwadzana', name: 'Shop', loginUrl: 'https://hotspot.example.test/login' }] }));
  await page.route(url => url.pathname === '/api/usage', route => json(route, usageSnapshot('0', added() ? { allowanceBytes: '2000000000', queuedBytes: '2000000000' } : { allowanceBytes: '0' })));
  await page.route(url => url.pathname === '/api/customer/invoices', route => {
    asked++;
    // The service names the pairing only while its voucher is paid and unused.
    return json(route, { customerId, invoices: state.status === 'ready' ? [{ id: saleId, saleId, ...(added() ? {} : { pairingId }) }] : [], hasMore: false, nextOffset: null });
  });
  await page.route('**/api/vouchers/redeem', route => {
    if (++tries > 1 || !['while the service is down', 'but the answer is lost'].includes(name)) return route.fallback();
    if (name === 'while the service is down') return json(route, { error: 'service_unavailable' }, 503);
    redeemed.push(route.request().postDataJSON().code); return route.abort('internetdisconnected');
  });
  await page.goto('/#wifi');
  if (name === 'a little later') {
    await expect(page.getByText('You have no data left.', { exact: false })).toBeVisible();
    await expect.poll(() => asked).toBe(1); expect(redeemed).toEqual([]);
    state.status = 'ready'; await page.clock.runFor(65_000);
  }
  if (name === 'while the service is down' || name === 'but the answer is lost') {
    const waiting = page.getByText('Your payment has arrived. Your bundle will follow. Do not pay again.', { exact: true });
    await expect(waiting).toBeVisible();
    if (name === 'while the service is down') {
      // Until it is added, no screen offers to buy, also after looking at Usage and coming back.
      const buy = page.getByText(/^You have no (data|bundle) left\.$/), sheet = page.locator('.customer-workspace').getByRole('button', { name: /Sign up|Sign in|Browse bundles/ });
      await expect(buy).toHaveCount(0); await expect(sheet).toHaveCount(0);
      await page.evaluate(() => { location.hash = '#usage'; }); await expect(page.getByTestId('live-usage')).toBeVisible(); await expect(waiting).toBeVisible();
      await page.evaluate(() => { location.hash = '#wifi'; }); await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
      await expect(waiting).toBeVisible(); await expect(buy).toHaveCount(0); await expect(sheet).toHaveCount(0);
    }
    await page.clock.runFor(65_000);
  }
  await expect(page.getByText('Payment received. Your bundle is ready.', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/#wifi$/);
  await expect(page.getByText('You have no data left.', { exact: false })).toHaveCount(0);
  // Without the answer the bundle is found in the balance, and nothing tried to connect.
  await expect(page.getByRole('button', { name: name === 'but the answer is lost' ? 'Connect to Wi-Fi' : 'Connect now', exact: true })).toBeEnabled();
  expect(redeemed).toEqual(['ABCDEFGHJKLMNPQR']); expect(tries).toBe(name === 'while the service is down' ? 2 : 1);
  // With a usable bundle there is nothing more to look for.
  const looked = asked; await page.clock.runFor(130_000); expect(asked).toBe(looked);
});

// The page stays open here, so it still holds the code and the receipt when the first try fails.
for (const name of ['from the next screen', 'from the page loaded again', 'or let go once it was refunded'] as const) test(`a confirmed cash sale that could not be added at once is added ${name}`, async ({ page }) => {
  const state = { status: 'pending' }, customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; let reachable = false, refunded = false, tries = 0;
  await page.clock.install(); const redeemed = await customerApi(page, state);
  await page.route('**/api/capabilities', route => json(route, { ...capabilities, networkAccess: true }));
  await page.route(url => url.pathname === '/api/network/sites', route => json(route, { accessPoints: [{ nasId: saleId, siteId: kuwadzana.id, siteName: 'Kuwadzana', name: 'Shop', loginUrl: 'https://hotspot.example.test/login' }] }));
  await page.route(url => url.pathname === '/api/usage', route => json(route, usageSnapshot('0', redeemed.length ? { allowanceBytes: '2000000000', queuedBytes: '2000000000' } : { allowanceBytes: '0' })));
  await page.route(url => url.pathname === '/api/customer/invoices', route => json(route, { customerId, invoices: [{ id: saleId, saleId, ...(redeemed.length || refunded ? {} : { pairingId }) }], hasMore: false, nextOffset: null }));
  await page.route('**/api/vouchers/redeem', route => { tries++; return reachable ? route.fallback() : json(route, { error: 'service_unavailable' }, 503); });
  await page.goto('/#receipt?bundle=mini');
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.locator('.pairing-card').getByText(code, { exact: true })).toBeVisible();
  state.status = 'ready'; await page.clock.runFor(5_000);
  await expect.poll(() => tries).toBe(1);
  await expect(page.getByRole('button', { name: "Redeem this receipt's voucher" })).toBeEnabled();
  if (name === 'from the page loaded again') await page.reload();
  await page.evaluate(() => { location.hash = '#wifi'; });
  // It fails once more. Nothing on this screen may suggest buying again meanwhile.
  const waiting = page.getByText('Your payment has arrived. Your bundle will follow. Do not pay again.', { exact: true });
  const buy = page.getByText(/^You have no (data|bundle) left\.$/);
  await expect(waiting).toBeVisible(); await expect(buy).toHaveCount(0);
  if (name === 'or let go once it was refunded') { refunded = true; await page.clock.runFor(65_000); await expect(waiting).toHaveCount(0); await expect(buy).toBeVisible(); return; }
  reachable = true; await page.clock.runFor(65_000);
  await expect(page.getByText('Payment received. Your bundle is ready.', { exact: true })).toBeVisible(); await expect(waiting).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect now', exact: true })).toBeVisible();
  // On a slow machine one more refused try fits in before the service is back. What counts: it is added once, and then nothing tries again.
  expect(redeemed).toEqual(['ABCDEFGHJKLMNPQR']); expect(tries).toBeGreaterThanOrEqual(3);
  await expect(page.getByText('Your cash purchase is waiting', { exact: false })).toHaveCount(0);
  const tried = tries; await page.clock.runFor(65_000); expect(tries).toBe(tried);
});

test('a paid bundle is found while new cash sales are paused', async ({ page }) => {
  const redeemed = await customerApi(page, { status: 'ready' }), customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; let open = false;
  await page.route('**/api/capabilities', route => json(route, { ...capabilities, networkAccess: true, receiptPairing: false, staffSales: false, cashReceiptRecovery: true }));
  await page.route(url => url.pathname === '/api/network/sites', route => json(route, { accessPoints: [] }));
  await page.route(url => url.pathname === '/api/usage', route => json(route, usageSnapshot('0', redeemed.length ? { allowanceBytes: '2000000000', queuedBytes: '2000000000' } : { allowanceBytes: '0' })));
  await page.route(url => url.pathname === '/api/customer/invoices', route => json(route, { customerId, invoices: [{ id: saleId, saleId, ...(redeemed.length ? {} : { pairingId }) }], hasMore: false, nextOffset: null }));
  await page.route('**/api/vouchers/redeem', route => open ? route.fallback() : json(route, { error: 'service_unavailable' }, 503));
  await page.goto('/#wifi');
  await expect(page.getByText('Your payment has arrived. Your bundle will follow. Do not pay again.', { exact: true })).toBeVisible();
  await expect(page.getByText(/^You have no (data|bundle) left\.$/)).toHaveCount(0);
  open = true; await page.reload(); await expect.poll(() => redeemed).toEqual(['ABCDEFGHJKLMNPQR']);
  await expect(page.getByText(/^You have no (data|bundle) left\.$/)).toHaveCount(0);
});

for (const moment of ['while the purchases are looked up', 'while the bundle is added'] as const) test(`a paid bundle found by itself never takes the customer away from another screen (${moment})`, async ({ page }) => {
  const redeemed = await customerApi(page, { status: 'ready' });
  await page.clock.install();
  await page.route('**/api/capabilities', route => json(route, { ...capabilities, networkAccess: true }));
  await page.route(url => url.pathname === '/api/network/sites', route => json(route, { accessPoints: [] }));
  await page.route(url => url.pathname === '/api/usage', route => json(route, usageSnapshot('0', redeemed.length ? { allowanceBytes: '2000000000', queuedBytes: '2000000000' } : { allowanceBytes: '0' })));
  let answer = () => {}; const held = new Promise<void>(resolve => { answer = resolve; }); let waiting = 0;
  await page.route(url => url.pathname === '/api/customer/invoices', async route => {
    if (moment === 'while the purchases are looked up') { waiting++; await held; }
    return json(route, { customerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', invoices: [{ id: saleId, saleId, ...(redeemed.length ? {} : { pairingId }) }], hasMore: false, nextOffset: null });
  });
  await page.route('**/api/vouchers/redeem', async route => {
    if (moment === 'while the bundle is added') { waiting++; await held; }
    return route.fallback();
  });
  await page.goto('/#wifi'); await expect.poll(() => waiting).toBe(1);
  await page.evaluate(() => { location.hash = '#voucher'; });
  const field = await voucherField(page); await field.fill('BCDE');
  answer(); await page.clock.runFor(3_000);
  await expect(page).toHaveURL(/#voucher$/); await expect(field).toHaveValue(/^BCDE/);
  await expect(page.getByRole('button', { name: 'Redeem voucher', exact: true })).toBeEnabled();
  await page.evaluate(() => { location.hash = '#wifi'; });
  await expect(page.getByText('You have no data left.', { exact: false })).toHaveCount(0);
  await expect.poll(() => redeemed).toEqual(['ABCDEFGHJKLMNPQR']);
});

test('a dropped connection says the cash code still works, and only until it does not', async ({ page }) => {
  const state = { status: 'pending' }, redeemed = await customerApi(page, state);
  await page.clock.install(); await page.goto('/#receipt?bundle=mini');
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  const shown = page.locator('.pairing-card').getByText(code, { exact: true }), lost = page.getByText('Connection lost. Your code is still valid.', { exact: true });
  await expect(shown).toBeVisible();
  let reply: (route: Route) => Promise<void> = route => route.abort('internetdisconnected');
  await page.route(url => url.pathname === `/api/receipt-pairings/${pairingId}`, route => reply(route));
  await page.clock.runFor(5_000);
  await expect(lost).toBeVisible(); await expect(shown).toBeVisible();
  reply = route => route.fallback(); await page.clock.runFor(10_000);
  await expect(lost).toHaveCount(0); await expect(shown).toBeVisible();
  // Any other answer keeps its own words, and also goes once a check works again.
  const slow = page.getByText('Too many tries. Wait a minute, then try again.', { exact: true });
  reply = route => json(route, { error: 'rate_limited' }, 429); await page.clock.runFor(5_000);
  await expect(slow).toBeVisible(); await expect(lost).toHaveCount(0);
  reply = route => route.fallback(); await page.clock.runFor(10_000); await expect(slow).toHaveCount(0);
  reply = route => json(route, { error: 'service_unavailable' }, 503); await page.clock.runFor(5_000);
  await expect(lost).toBeVisible();
  await page.clock.runFor(5 * 60_000);
  await expect(page.getByText('Code expired · get a new code', { exact: true })).toBeVisible();
  await expect(lost).toHaveCount(0); expect(redeemed).toEqual([]);
});
