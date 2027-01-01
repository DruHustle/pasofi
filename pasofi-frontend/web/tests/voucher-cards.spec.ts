import { codeEntry, sellingAt, scanButton } from './agent-menu';
import { expect, test, type Page, type Route } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QRCodeSVG } from 'qrcode.react';
import type { Capabilities, Staff } from '../src/business';
import { printedVoucherUrl } from '../src/printed-voucher';

const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true };
const farm = { id: 'eeeeeeee-dddd-4ddd-8ddd-dddddddddddd', name: 'Lawfield Farm', cashSalesApproved: true };
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [site.id], version: 1, mfaVerified: true, mfaEnrolled: true };
const admin: Staff = { ...agent, staffId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'admin@staff.invalid', displayName: 'Owner', role: 'admin', siteIds: [] };
const product = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const capabilities: Capabilities = {
  demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true,
  paperCashReceipts: true, voucherCards: true, voucherCardPrinting: true, deliverySms: false, networkAccess: false, mobileCookies: false,
};
const code = 'ABCDEFGHJKLMNPQR';
const batchId = '22222222-2222-4222-8222-222222222222';
const now = new Date().toISOString();
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const card = { serial: '7K3Q-001', state: 'printed', bundleId: 'flex', priceMinor: 100, currency: 'USD', validitySeconds: 604800, byteLimit: '5000000000', allowanceType: 'metered', published: true, assignedAgentId: agent.staffId };

/** A fake rear camera that films the printed card's real QR code. */
async function cameraShowing(page: Page, value: string, native: boolean) {
  const markup = renderToStaticMarkup(createElement(QRCodeSVG, { value, size: 360, marginSize: 4, level: 'M' }));
  const svg = markup.includes('xmlns=') ? markup : markup.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  await page.addInitScript(({ svg, native, value }) => {
    if (native) {
      (window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = class {
        static async getSupportedFormats() { return ['qr_code']; }
        async detect() { return [{ rawValue: value }]; }
      };
    } else delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
    const getUserMedia = async () => {
      const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 640;
      const context = canvas.getContext('2d')!, image = new Image();
      image.src = `data:image/svg+xml;base64,${btoa(svg)}`;
      await image.decode();
      const draw = () => { context.fillStyle = '#fff'; context.fillRect(0, 0, 480, 640); context.drawImage(image, 60, 140, 360, 360); };
      draw(); setInterval(draw, 50);
      return canvas.captureStream(20);
    };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  }, { svg, native, value });
}

async function agentRoutes(page: Page, cardState: () => string = () => 'printed', sites = [site], shiftsAt: () => string[] = () => []) {
  const sales: unknown[] = [], lookups: unknown[] = [];
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/staff/session') return json(route, agent);
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites });
    if (path === '/api/bundles') return json(route, { products: [product] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: 'flex', quantity: 3 }] });
    if (path === '/api/staff/cash-shifts') return json(route, { currencies: ['USD'], shifts: shiftsAt().map((siteId, index) => ({ id: `99999999-9999-4999-8999-99999999999${index}`, agentId: agent.staffId, siteId, currency: 'USD', openingMinor: '0', openedAt: now, closedAt: null, countedMinor: null,
      expectedMinor: '0', closeNote: null, saleCount: '0', salesMinor: '0', commissionMinor: '0', refundsMinor: '0', commissionReversedMinor: '0' })) });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [] });
    if (path === '/api/staff/voucher-cards/lookup') { lookups.push(request.postDataJSON()); return json(route, { ...card, state: cardState() }); }
    if (path === '/api/staff/sales' && method === 'POST') {
      sales.push(request.postDataJSON());
      expect(request.headers()['idempotency-key']).toMatch(/^[a-f0-9-]{36}$/);
      return json(route, { replayed: false, invoice: null, card: { serial: card.serial }, sale: {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', agentId: agent.staffId, siteId: site.id, siteName: site.name, bundleId: 'flex', priceMinor: 100,
        commissionMinor: 0, commissionBps: 0, currency: 'USD', byteLimit: '5000000000', allowanceType: 'metered', validitySeconds: 604800,
        soldAt: now, startBy: now, delivery: 'card', simulation: false,
        payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: now, confirmedBy: agent.staffId } } }, 201);
    }
    if (path === '/api/staff/sales') return json(route, { sales: [], hasMore: false, nextOffset: null });
    return json(route, { error: 'not_found' }, 404);
  });
  return { sales, lookups };
}

for (const native of [false, true]) test(`agent scans a printed card${native ? ' with the browser detector' : ''}, takes the exact cash and activates it`, async ({ page }) => {
  await cameraShowing(page, printedVoucherUrl(code), native);
  const state = await agentRoutes(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin');
  const activate = page.getByRole('button', { name: 'Confirm cash and activate card' });
  await scanButton(page).click();
  await expect(page.getByText('Card 7K3Q-001', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('dialog', { name: 'Scan voucher or customer’s code' })).toHaveCount(0);
  expect(state.lookups).toEqual([{ code }]);
  // One card, one price: nothing else is left to choose or to mix up.
  await expect(page.locator('.sale-card .summary-tile')).toContainText('$1.00'); await expect(codeEntry(page)).toHaveCount(0);
  await expect(activate).toBeDisabled();
  await expect(page.getByLabel('Or sell a new voucher')).toHaveCount(0);
  await page.getByRole('checkbox', { name: /received .*1\.00 in cash/i }).check();
  await activate.click();
  await expect(page.getByText('Card 7K3Q-001 is active', { exact: false })).toBeVisible();
  expect(state.sales).toEqual([{ siteId: site.id, bundleId: 'flex', delivery: 'card', cardCode: code, payment: { method: 'cash', confirmed: true, amountMinor: 100, currency: 'USD' } }]);
  await expect(codeEntry(page)).toHaveValue('');
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(code);
});

test('an agent with a shift at two sites scans the card first, says where once, and is not asked again', async ({ page }) => {
  await cameraShowing(page, printedVoucherUrl(code), false);
  let shifts = [site.id, farm.id];
  const state = await agentRoutes(page, undefined, [site, farm], () => shifts);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin');
  const sites = sellingAt(page), scan = scanButton(page);
  const tick = page.getByRole('checkbox', { name: /received .*1\.00 in cash/i }), activate = page.getByRole('button', { name: 'Confirm cash and activate card' });
  await expect(sites).toHaveValue('');
  await expect(scanButton(page)).toBeEnabled();
  await scan.click();
  await expect(page.getByText('Card 7K3Q-001', { exact: true })).toBeVisible({ timeout: 10_000 });
  // Only the site is missing now, so that is where the page goes.
  await expect(sites).toBeFocused(); await expect(sites).toBeInViewport();
  await tick.check(); await expect(activate).toBeDisabled();
  await sites.selectOption(farm.id);
  await expect(page.locator('.sale-card .summary-tile')).toContainText('Card 7K3Q-001');
  // The cash is confirmed for a site, so the tick starts again with it.
  await expect(tick).not.toBeChecked(); await expect(activate).toBeDisabled();
  await tick.check(); await activate.click();
  await expect(page.getByText('Card 7K3Q-001 is active', { exact: false })).toBeVisible();
  expect(state.sales).toEqual([{ siteId: farm.id, bundleId: 'flex', delivery: 'card', cardCode: code, payment: { method: 'cash', confirmed: true, amountMinor: 100, currency: 'USD' } }]);

  await page.goto('about:blank'); await page.goto('/admin');
  await expect(page.getByText('Shift open', { exact: true })).toBeVisible();
  await expect(sites).toHaveValue(farm.id);
  // An open shift somewhere else says more about where the agent is than the last sale.
  shifts = [site.id];
  await page.goto('about:blank'); await page.goto('/admin');
  await expect(page.getByText('Shift open', { exact: true })).toBeVisible();
  await expect(sites).toHaveValue(site.id);
});

test('nothing can be scanned for a sale where no site takes cash', async ({ page }) => {
  await agentRoutes(page, undefined, [{ ...site, cashSalesApproved: false }, { ...farm, cashSalesApproved: false }]);
  await page.goto('/admin');
  await expect(sellingAt(page)).toBeVisible();
  await expect(page.getByText('Cash sales are paused at', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Scan/ })).toHaveCount(0);
  await expect(codeEntry(page)).toHaveCount(0); await expect(page.getByLabel('Or sell a new voucher')).toHaveCount(0);
});

/** An A4 sheet of cards as an upright phone films it, aimed at the middle card on the left. Without its code, that card is there but cannot be read. */
async function uncutSheet(page: Page, size: number, across: number, down: number, aimedIsReadable = true) {
  const codes = ['BBBBCCCCDDDDEEEE', 'CCCCDDDDEEEEFFFF', aimedIsReadable ? code : '', 'DDDDEEEEFFFFGGGG', 'EEEEFFFFGGGGHHHH', 'FFFFGGGGHHHHJJJJ'];
  const pictures = codes.map(printed => { if (!printed) return ''; const markup = renderToStaticMarkup(createElement(QRCodeSVG, { value: printedVoucherUrl(printed), size: 600, marginSize: 2, level: 'M' }));
    return `data:image/svg+xml;base64,${Buffer.from(markup.includes('xmlns=') ? markup : markup.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')).toString('base64')}`; });
  await page.addInitScript(({ pictures, size, across, down }) => {
    delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
    const getUserMedia = async () => {
      const canvas = document.createElement('canvas'); canvas.width = 1080; canvas.height = 1920;
      const context = canvas.getContext('2d')!;
      const images = await Promise.all(pictures.map(async source => { if (!source) return null; const image = new Image(); image.src = source; await image.decode(); return image; }));
      const draw = () => { context.fillStyle = '#fff'; context.fillRect(0, 0, 1080, 1920); images.forEach((image, at) => { if (image) context.drawImage(image, 540 - size / 2 + (at % 2) * across, 960 - size / 2 + (Math.floor(at / 2) - 1) * down, size, size); }); };
      draw(); setInterval(draw, 50);
      return canvas.captureStream(20);
    };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  }, { pictures, size, across, down });
}
for (const [distance, size, across, down] of [['near', 230, 520, 360], ['about 20 cm away', 150, 540, 324]] as const) test(`the scanner reads the card it points at on an uncut sheet, ${distance}`, async ({ page }) => {
  await uncutSheet(page, size, across, down);
  const { lookups } = await agentRoutes(page);
  await page.goto('/admin');
  await scanButton(page).click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(() => lookups).toEqual([{ code }]);
});

test('a card that cannot be read is never replaced by its neighbour on the sheet', async ({ page }) => {
  await uncutSheet(page, 150, 540, 324, false);
  const { lookups } = await agentRoutes(page);
  await page.goto('/admin');
  await scanButton(page).click();
  // Long enough for every part of the picture to be tried many times.
  await expect(page.getByRole('dialog')).toContainText('Hold still, about 20 cm from the code.', { timeout: 15_000 });
  expect(lookups).toEqual([]);
});

test('the browser’s own detector takes only the code in the middle', async ({ page }) => {
  await cameraShowing(page, 'unused', true);
  await page.addInitScript(({ aimed, neighbour }) => {
    let reads = 0;
    (window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = class {
      static async getSupportedFormats() { return ['qr_code']; }
      // At first only the card below is readable; then both are, in any order.
      async detect(picture: HTMLCanvasElement) {
        const box = (y: number) => ({ x: picture.width / 2 - 50, y: picture.height / 2 - 50 + y, width: 100, height: 100 });
        const below = { rawValue: neighbour, boundingBox: box(216) };
        return ++reads < 6 ? [below] : [below, { rawValue: aimed, boundingBox: box(20) }];
      }
    };
  }, { aimed: printedVoucherUrl(code), neighbour: printedVoucherUrl('DDDDEEEEFFFFGGGG') });
  const { lookups } = await agentRoutes(page);
  await page.goto('/admin');
  await scanButton(page).click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(() => lookups).toEqual([{ code }]);
});

test('a voucher card shown to the customer code scanner is still recognised as a card', async ({ page }) => {
  await cameraShowing(page, printedVoucherUrl(code), false);
  const state = await agentRoutes(page);
  await page.goto('/admin');
  await scanButton(page).click();
  await expect(page.getByText('Card 7K3Q-001', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: 'Confirm cash and activate card' })).toBeVisible();
  expect(state.lookups).toEqual([{ code }]); expect(state.sales).toEqual([]);
});

test('an administrator scans a card to check it, and the scanner asks only for a card', async ({ page }) => {
  await cameraShowing(page, printedVoucherUrl(code), false);
  const lookups: unknown[] = [];
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === '/api/capabilities') return json(route, { ...capabilities, salesSearch: true });
    if (path === '/api/staff/session') return json(route, admin);
    if (path === '/api/staff/users') return json(route, { users: [admin, agent], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [site] });
    if (path === '/api/admin/bundles') return json(route, { products: [{ ...product, published: true }], currencies: ['USD'] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [] });
    if (path === '/api/admin/voucher-cards/batches') return json(route, { batches: [] });
    if (path === '/api/staff/voucher-cards/lookup') { lookups.push(request.postDataJSON()); return json(route, card); }
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto('/admin'); await page.locator('#admin-nav').getByRole('button', { name: 'Voucher cards', exact: true }).click();
  await page.getByRole('button', { name: 'Scan a card', exact: true }).click();
  await expect(page.getByText('Card 7K3Q-001: Not activated yet.', { exact: true })).toBeFocused(); expect(lookups).toEqual([{ code }]);
  await expect(page.getByRole('dialog', { name: 'Scan voucher card' })).toHaveCount(0);
});

test('agent can type the card code when the camera is unavailable, and sold cards are refused', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => { throw new DOMException('denied', 'NotAllowedError'); } } }));
  let sold = false;
  const state = await agentRoutes(page, () => sold ? 'sold' : 'printed');
  await page.goto('/admin');
  const entry = codeEntry(page), check = page.getByRole('button', { name: 'Check code', exact: true });
  await expect(check).toBeDisabled();
  await scanButton(page).click();
  await expect(page.getByText('The camera is blocked. Allow the camera for this website in your browser, then scan again. Or type the code.', { exact: true })).toBeVisible();
  // The short number at the top of the card is not the code.
  await entry.fill('7K3Q-001'); await check.click();
  await expect(page.getByText('That code is not complete. A voucher card has 16 letters and numbers; a customer’s phone shows 10.', { exact: true })).toBeVisible();
  expect(state.lookups).toEqual([]);
  await entry.fill('abcd efgh jklm npqr'); await entry.press('Enter');
  await expect(page.getByText('Card 7K3Q-001', { exact: true })).toBeVisible();
  sold = true;
  // It starts again and opens the camera at once. Without a camera the scan button and the field are back.
  await page.getByRole('button', { name: 'Scan another', exact: true }).click();
  await expect(page.getByText('The camera is blocked.', { exact: false })).toBeVisible(); await expect(scanButton(page)).toBeFocused();
  await expect(entry).toHaveValue(''); await entry.fill(code); await check.click();
  await expect(page.getByText('Card 7K3Q-001 is already activated', { exact: false })).toBeVisible(); await expect(page.locator('.feedback-failed .failure-mark')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm cash and activate card' })).toHaveCount(0);
  expect(state.lookups).toEqual([{ code }, { code }]);
  expect(state.sales).toEqual([]);
});

for (const { terms, headline, phones = '' } of [
  { terms: { validitySeconds: 604800, byteLimit: '5000000000', allowanceType: 'metered' }, headline: '5 GB · 7 days' },
  { terms: { validitySeconds: 604800, byteLimit: '10000000000', allowanceType: 'metered', phones: 1 }, headline: '10 GB · 7 days' },
  { terms: { validitySeconds: 604800, byteLimit: '10000000000', allowanceType: 'metered', phones: 3 }, headline: '10 GB · 7 days', phones: '3 phones at once' },
  // The longest headlines that are sold must fit the same card.
  { terms: { validitySeconds: 1800, byteLimit: null, allowanceType: 'time_only' }, headline: 'Unlimited data · 30 minutes' },
  { terms: { validitySeconds: 2592000, byteLimit: null, allowanceType: 'time_only', phones: 5 }, headline: 'Unlimited data · 30 days', phones: '5 phones at once' },
]) test(`administrator prints ten ${headline}${'phones' in terms ? ` · phones ${terms.phones}` : ''} cards per A4 sheet and never reprints sold codes`, async ({ page }) => {
  const created: unknown[] = [];
  const cards = Array.from({ length: 12 }, (_, index) => ({ number: index + 1, serial: `7K3Q-${String(index + 1).padStart(3, '0')}`,
    state: index === 0 ? 'sold' : 'printed', code: index === 0 ? null : `ABCD-EFGH-JKLM-${'NPQRSTUVWXYZ'[index]}${'NPQRSTUVWXYZ'[index]}${'NPQRSTUVWXYZ'[index]}${'NPQRSTUVWXYZ'[index]}` }));
  const batch = { id: batchId, label: '7K3Q', bundleId: 'flex', agentId: agent.staffId, quantity: 12, reason: 'Cards for Kuwadzana weekend', createdAt: now, createdBy: admin.staffId,
    priceMinor: 100, currency: 'USD', ...terms, published: true, counts: { printed: 11, sold: 1, void: 0 } };
  await page.addInitScript(() => {
    window.print = () => {
      const sheets = [...document.querySelectorAll('.voucher-card-print .voucher-sheet')];
      const articles = [...document.querySelectorAll('.voucher-card-print .voucher-card')];
      const first = articles[0]?.getBoundingClientRect();
      document.body.dataset.printed = JSON.stringify({
        sheets: sheets.length, cards: articles.length, text: articles.map(article => article.textContent),
        qrs: document.querySelectorAll('.voucher-card-print .voucher-card-qr').length,
        phones: articles.map(article => article.querySelector('.voucher-card-phones')?.textContent ?? null),
        plans: articles.map(article => article.querySelector('.voucher-card-plan')?.textContent),
        // Nothing may be cut off at the edge of a card, or lie on top of something else.
        cutOff: articles.flatMap(article => {
          const edge = article.getBoundingClientRect(), qr = article.querySelector('.voucher-card-qr')!.getBoundingClientRect(), words = article.querySelector('.voucher-card-terms')!.getBoundingClientRect();
          return [...(words.right > qr.left ? ['terms over the QR code'] : []), ...[...article.querySelectorAll('header, header *, .voucher-card-body, .voucher-card-terms *, .voucher-card-qr, ol, li, footer')]
            .filter(item => { const box = item.getBoundingClientRect(); return box.right > edge.right || box.bottom > edge.bottom; }).map(item => item.className || item.tagName)];
        }),
        widthMm: first ? first.width * 25.4 / 96 : 0, heightMm: first ? first.height * 25.4 / 96 : 0,
      });
      window.dispatchEvent(new Event('afterprint'));
    };
  });
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/api/v2/', '/api/'), method = request.method();
    if (path === '/api/capabilities') return json(route, { ...capabilities, allowanceContractVersion: 2 });
    if (path === '/api/staff/session') return json(route, admin);
    if (path === '/api/staff/users') return json(route, { users: [admin, agent], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [site] });
    if (path === '/api/admin/bundles' || path === '/api/bundles') return json(route, { products: [{ ...product, allowance_type: 'metered', published: true }], currencies: ['USD'] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [] });
    if (path === '/api/admin/voucher-cards/batches' && method === 'POST') { created.push(request.postDataJSON()); return json(route, { batch, replayed: false }, 201); }
    if (path === '/api/admin/voucher-cards/batches') return json(route, { batches: [] });
    if (path === `/api/admin/voucher-cards/batches/${batchId}/sheet`) return json(route, { batch, cards });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ media: 'print' });
  await page.goto('/admin');
  await page.locator('#admin-nav').getByRole('button', { name: 'Voucher cards' }).click();
  await page.getByLabel('Bundle').selectOption('flex');
  await page.getByLabel('Agent').selectOption(agent.staffId);
  await page.getByLabel('Number of cards').fill('12');
  await expect(page.getByText(/2 A4 sheets · face value .*12\.00/)).toBeVisible();
  await page.getByLabel('Reason').fill('Cards for Kuwadzana weekend');
  await page.getByRole('button', { name: 'Create and print cards' }).click();
  await expect(page.getByText('Printing 11 cards from batch 7K3Q on 2 A4 sheets', { exact: false })).toBeVisible();
  expect(created).toEqual([{ bundleId: 'flex', agentId: agent.staffId, quantity: 12, reason: 'Cards for Kuwadzana weekend' }]);
  const printed = JSON.parse((await page.locator('body').getAttribute('data-printed'))!);
  expect(printed).toMatchObject({ sheets: 2, cards: 11, qrs: 11, cutOff: [], plans: Array(11).fill(headline) });
  expect(printed.text.join('\n')).not.toContain('FLEX');
  // How many phones, and how the others come in. A card for one phone says nothing about it, as before.
  expect(printed.phones).toEqual(Array(11).fill(phones || null));
  for (const text of printed.text) expect(text.includes('Enter the same code on each phone.')).toBe(phones !== '');
  if (!phones) expect(printed.text.join('\n')).not.toMatch(/phone/i);
  expect(printed.widthMm).toBeCloseTo(95, 0);
  expect(printed.heightMm).toBeCloseTo(54, 0);
  expect(printed.text.join('\n')).not.toContain('7K3Q-001');
  expect(printed.text[0]).toContain('Card 7K3Q-002');
  expect(printed.text[0]).toContain('ABCD-EFGH-JKLM-PPPP');
  expect(printed.text[0]).toContain('Not valid until activated');
  await expect(page.locator('.voucher-card-print')).toHaveCount(0);
  await expect(page.getByRole('row', { name: /7K3Q/ })).toContainText('11 unsold');
});

test('a customer who scans a card before paying is told to ask the agent to activate it', async ({ page }) => {
  await page.route(/\/(?:portal-)?api\//, route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace(/^\/portal-api\//, '/api/');
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/session') return json(route, { customerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', guest: true });
    if (path === '/api/vouchers/redeem') return json(route, { error: 'card_not_activated' }, 409);
    if (path === '/api/bundles') return json(route, { products: [] });
    if (path === '/api/access') return json(route, { customerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', entitlements: [], hasMore: false });
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto(`/connect#voucher?code=${code}`);
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  const refused = page.getByText('This card isn’t active yet. Pay a PasoFi agent and ask them to scan it', { exact: false });
  await expect(refused).toBeVisible();
  // A refusal must not look like a success.
  await expect(refused).toHaveClass(/feedback-failed/);
});

test('older card batches are loaded page by page, and an older service shows no button', async ({ page }) => {
  const batch = (label: string, id: string) => ({ id, label, bundleId: 'flex', agentId: 'bbbbbbbb-9999-4bbb-8bbb-bbbbbbbbbbbb', quantity: 10, reason: 'Cards for the weekend', createdAt: now, createdBy: admin.staffId, priceMinor: 100, currency: 'USD',
    validitySeconds: 604800, byteLimit: '5000000000', allowanceType: 'metered', published: true, counts: { printed: 10, sold: 0, void: 0 } });
  const newest = batch('7K3Q', batchId), older = batch('4M2P', batchId.replace(/^./, '9')); let cursors = true; const reads: string[] = [];
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/staff/session') return json(route, admin);
    if (path === '/api/staff/users') return json(route, { users: [admin, agent], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [site] });
    if (path === '/api/admin/bundles') return json(route, { products: [{ ...product, published: true }], currencies: ['USD'] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [] });
    if (path !== '/api/admin/voucher-cards/batches') return json(route, { error: 'not_found' }, 404);
    reads.push(url.search);
    return json(route, !cursors ? { batches: [newest] } : url.searchParams.get('before') === newest.id ? { batches: [older], nextCursor: null } : { batches: [newest], nextCursor: newest.id });
  });
  await page.goto('/admin'); await page.locator('#admin-nav').getByRole('button', { name: 'Voucher cards', exact: true }).click();
  const rows = page.locator('.table-scroll tbody tr td:first-child > strong'), more = page.getByRole('button', { name: 'Load more batches' });
  await expect(rows).toHaveText(['7K3Q']); await more.click(); await expect(rows).toHaveText(['7K3Q', '4M2P']); await expect(more).toHaveCount(0);
  expect(reads.at(-1)).toBe(`?before=${newest.id}`);
  cursors = false; await page.getByRole('region', { name: 'Card batches' }).or(page.locator('.workspace-card')).filter({ has: page.getByRole('heading', { name: 'Card batches' }) }).getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(rows).toHaveText(['7K3Q']); await expect(more).toHaveCount(0);
});
