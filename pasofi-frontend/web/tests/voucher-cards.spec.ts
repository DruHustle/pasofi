import { expect, test, type Page, type Route } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QRCodeSVG } from 'qrcode.react';
import type { Capabilities, Staff } from '../src/business';
import { printedVoucherUrl } from '../src/printed-voucher';

const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true };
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

async function agentRoutes(page: Page, cardState: () => string = () => 'printed') {
  const sales: unknown[] = [], lookups: unknown[] = [];
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/staff/session') return json(route, agent);
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [site] });
    if (path === '/api/bundles') return json(route, { products: [product] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: 'flex', quantity: 3 }] });
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: [], currencies: ['USD'] });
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
  await page.getByLabel('Customer delivery').selectOption('card');
  const activate = page.getByRole('button', { name: 'Confirm cash and activate card' });
  await expect(activate).toBeDisabled();
  await page.getByRole('button', { name: 'Scan card' }).click();
  await expect(page.getByText('Ready: card 7K3Q-001', { exact: false })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('dialog', { name: 'Scan a voucher card' })).toHaveCount(0);
  expect(state.lookups).toEqual([{ code }]);
  await expect(page.getByLabel('Card code')).toHaveValue('ABCD-EFGH-JKLM-NPQR');
  await expect(page.getByLabel('Bundle')).toBeDisabled();
  await page.getByRole('checkbox', { name: /received .*1\.00 in cash/i }).check();
  await activate.click();
  await expect(page.getByText('Card 7K3Q-001 is now active', { exact: false })).toBeVisible();
  expect(state.sales).toEqual([{ siteId: site.id, bundleId: 'flex', delivery: 'card', cardCode: code, payment: { method: 'cash', confirmed: true, amountMinor: 100, currency: 'USD' } }]);
  await expect(page.getByLabel('Card code')).toHaveValue('');
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(code);
});

test('a voucher card shown to the customer code scanner is still recognised as a card', async ({ page }) => {
  await cameraShowing(page, printedVoucherUrl(code), false);
  const state = await agentRoutes(page);
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Scan customer’s code' }).click();
  await expect(page.getByText('Ready: card 7K3Q-001', { exact: false })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByLabel('Customer delivery')).toHaveValue('card');
  expect(state.lookups).toEqual([{ code }]); expect(state.sales).toEqual([]);
});

test('agent can type the card code when the camera is unavailable, and sold cards are refused', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => { throw new DOMException('denied', 'NotAllowedError'); } } }));
  let sold = false;
  const state = await agentRoutes(page, () => sold ? 'sold' : 'printed');
  await page.goto('/admin');
  await page.getByLabel('Customer delivery').selectOption('card');
  await page.getByRole('button', { name: 'Scan card' }).click();
  await expect(page.getByText('The camera is blocked or unavailable', { exact: false })).toBeVisible();
  await page.getByLabel('Card code').fill('abcd efgh jklm npqr');
  await page.getByRole('button', { name: 'Check card' }).click();
  await expect(page.getByText('Ready: card 7K3Q-001', { exact: false })).toBeVisible();
  sold = true;
  await page.getByRole('button', { name: 'Check card' }).click();
  await expect(page.getByText('Card 7K3Q-001 is already activated', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm cash and activate card' })).toBeDisabled();
  expect(state.lookups).toEqual([{ code }, { code }]);
  expect(state.sales).toEqual([]);
});

test('administrator prints ten cards per A4 sheet and never reprints sold codes', async ({ page }) => {
  const created: unknown[] = [];
  const cards = Array.from({ length: 12 }, (_, index) => ({ number: index + 1, serial: `7K3Q-${String(index + 1).padStart(3, '0')}`,
    state: index === 0 ? 'sold' : 'printed', code: index === 0 ? null : `ABCD-EFGH-JKLM-${'NPQRSTUVWXYZ'[index]}${'NPQRSTUVWXYZ'[index]}${'NPQRSTUVWXYZ'[index]}${'NPQRSTUVWXYZ'[index]}` }));
  const batch = { id: batchId, label: '7K3Q', bundleId: 'flex', agentId: agent.staffId, quantity: 12, reason: 'Cards for Kuwadzana weekend', createdAt: now, createdBy: admin.staffId,
    priceMinor: 100, currency: 'USD', validitySeconds: 604800, byteLimit: '5000000000', allowanceType: 'metered', published: true, counts: { printed: 11, sold: 1, void: 0 } };
  await page.addInitScript(() => {
    window.print = () => {
      const sheets = [...document.querySelectorAll('.voucher-card-print .voucher-sheet')];
      const articles = [...document.querySelectorAll('.voucher-card-print .voucher-card')];
      const first = articles[0]?.getBoundingClientRect();
      document.body.dataset.printed = JSON.stringify({
        sheets: sheets.length, cards: articles.length, text: articles.map(article => article.textContent),
        qrs: document.querySelectorAll('.voucher-card-print .voucher-card-qr').length,
        widthMm: first ? first.width * 25.4 / 96 : 0, heightMm: first ? first.height * 25.4 / 96 : 0,
      });
      window.dispatchEvent(new Event('afterprint'));
    };
  });
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/staff/session') return json(route, admin);
    if (path === '/api/staff/users') return json(route, { users: [admin, agent], nextCursor: null });
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [site] });
    if (path === '/api/admin/bundles' || path === '/api/bundles') return json(route, { products: [{ ...product, published: true }], currencies: ['USD'] });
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
  expect(printed).toMatchObject({ sheets: 2, cards: 11, qrs: 11 });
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
  await expect(refused).toHaveClass(/feedback-problem/);
});
