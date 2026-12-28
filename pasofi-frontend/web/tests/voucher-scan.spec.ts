import { expect, test, type Page, type Route } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QRCodeSVG } from 'qrcode.react';
import { usageCustomerId as customerId, usageEntitlementId as entitlementId, usageSnapshot } from './usage-fixture';

// Synthetic evidence only. A voucher is scanned, not typed, and a phone that is on
// PasoFi Wi-Fi is then connected without another tap.
const code = 'ABCDEFGHJKLMNPQR', printed = `https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=${code}`;
const routerLogin = 'https://login.pasofi.mobile.onesa.eu/login';
const kuwadzana = { nasId: '11111111-1111-4111-8111-111111111111', siteId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: routerLogin };
const lawfield = { nasId: '22222222-2222-4222-8222-222222222222', siteId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', siteName: 'Lawfield Farm', name: 'Farm hotspot', loginUrl: routerLogin };
const capabilities = { demo: false, paymentMode: 'production', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false };
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = () => new Date(Date.now() + 86400_000).toISOString();

async function camera(page: Page, shows: string | { fails: string } | null) {
  const markup = typeof shows === 'string' ? renderToStaticMarkup(createElement(QRCodeSVG, { value: shows, size: 360, marginSize: 4, level: 'M' })) : '';
  const svg = markup.includes('xmlns=') ? markup : markup.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  await page.addInitScript(({ svg, fails, none }) => {
    delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
    const getUserMedia = async () => {
      if (fails) throw new DOMException('no', fails);
      const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 640;
      const context = canvas.getContext('2d')!, image = new Image();
      image.src = `data:image/svg+xml;base64,${btoa(svg)}`; await image.decode();
      const draw = () => { context.fillStyle = '#fff'; context.fillRect(0, 0, 480, 640); context.drawImage(image, 60, 140, 360, 360); };
      draw(); setInterval(draw, 50);
      return canvas.captureStream(20);
    };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: none ? undefined : { getUserMedia } });
  }, { svg, fails: shows && typeof shows === 'object' ? shows.fails : '', none: shows === null });
}

type Start = { shows?: string | { fails: string } | null; refuse?: string; lateBalance?: number; connected?: boolean };
async function phone(page: Page, { shows = printed, refuse, lateBalance = 0, connected = false }: Start = {}) {
  const state = { redeemed: [] as unknown[], credentials: [] as { nasId: string }[], router: [] as string[], late: lateBalance, refuse, connected, asked: [] as string[] };
  await page.setViewportSize({ width: 390, height: 844 });
  await camera(page, shows);
  await page.route(routerLogin, route => { state.router.push(route.request().method()); return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Router</title><h1>You are online</h1>' }); });
  await page.route('**/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    state.asked.push(path);
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/session') return json(route, { customerId, guest: true });
    if (path === '/api/bundles') return json(route, { products: [], candidate: false });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/orders') return json(route, { customerId, orders: [] });
    if (path === '/api/customer/invoices') return json(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === '/api/vouchers/redeem') {
      state.redeemed.push(request.postDataJSON());
      return state.refuse ? json(route, { error: state.refuse }, 409) : json(route, { entitlementId, replayed: false });
    }
    const added = state.redeemed.length > 0 && !state.refuse;
    if (path === '/api/access') return json(route, { customerId, entitlements: added || state.connected ? [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: later() }] : [], hasMore: false, nextOffset: null });
    if (path === '/api/usage') {
      // The balance can be read once more before it knows the new bundle.
      const ready = state.connected || added && state.late-- <= 0;
      const snapshot = usageSnapshot('0', { allowanceBytes: ready ? '5000000000' : '0' });
      if (state.connected) {
        const now = new Date().toISOString();
        snapshot.connectivity = 'recent_accounting';
        snapshot.session = { grantId: '33333333-3333-4333-8333-333333333333', entitlementId, siteId: kuwadzana.siteId, nasId: kuwadzana.nasId, state: 'active', connected: true, issuedAt: now, deadline: later(), lastAccountingAt: now, reservedBytes: '0', chargedBytes: '0', reservationOutstandingBytes: '0', disconnectRequested: false, accountingAnomaly: false, accountingStale: false, allowanceType: 'metered' };
      }
      return json(route, snapshot);
    }
    if (path === '/api/network/sites') return json(route, { accessPoints: [kuwadzana, lawfield] });
    if (path === '/api/network/credentials') {
      const body = request.postDataJSON(); state.credentials.push(body);
      return json(route, { siteId: body.siteId, nasId: body.nasId, username: 'private-user', password: 'private-password', expiresAt: later(), loginUrl: routerLogin, accessContractVersion: 1 });
    }
    return json(route, { error: 'not_found' }, 404);
  });
  return state;
}
const fromRouterPage = `/connect#voucher?nas=${lawfield.nasId}`;
const scan = (page: Page) => page.getByRole('button', { name: 'Scan voucher', exact: true });
const field = (page: Page) => page.getByLabel('Voucher code', { exact: true });
const connectButton = (page: Page) => page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
const online = (page: Page) => expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 20_000 });

for (const shows of [printed, 'ABCD-EFGH-JKLM-NPQR']) test(`one tap and one scan put a phone on PasoFi Wi-Fi online (${shows === printed ? 'printed link' : 'bare code'})`, async ({ page }) => {
  const state = await phone(page, { shows });
  await page.goto(fromRouterPage);
  await expect(scan(page)).toBeInViewport();
  await expect(field(page)).toHaveCount(0);
  await scan(page).click();
  await online(page);
  expect(state.redeemed).toEqual([{ code }]);
  // The hotspot named by the router's page, once.
  expect(state.credentials.map(({ nasId }) => nasId)).toEqual([lawfield.nasId]);
  expect(state.router).toEqual(['POST']);
});

test('the balance may know the new bundle a moment later; the phone still connects by itself', async ({ page }) => {
  const state = await phone(page, { lateBalance: 2 });
  await page.goto(fromRouterPage); await scan(page).click();
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…')).toBeVisible();
  await page.getByRole('button', { name: 'Check connection' }).click();
  await online(page);
  expect(state.credentials).toHaveLength(1);
});

test('a typed voucher connects as well', async ({ page }) => {
  const state = await phone(page);
  await page.goto(fromRouterPage);
  await page.getByRole('button', { name: 'Enter the code instead' }).click();
  await expect(field(page)).toBeFocused();
  await field(page).fill('abcd-efgh-jklm-npqr');
  await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await online(page);
  expect(state.redeemed).toEqual([{ code }]);
});

for (const minutes of [null, 31, 29]) test(minutes === null ? 'away from PasoFi Wi-Fi the bundle is saved and the page stays' : `a phone last seen at a hotspot ${minutes} minutes ago ${minutes < 30 ? 'is connected' : 'is asked first'}`, async ({ page }) => {
  const state = await phone(page);
  if (minutes !== null) await page.addInitScript(([nas, minutes]) => localStorage.setItem('pasofi.hotspotHint.v1', JSON.stringify({ nas, at: Date.now() - Number(minutes) * 60_000 })), [kuwadzana.nasId, minutes] as const);
  await page.goto('/#voucher'); await scan(page).click();
  if (minutes === 29) { await online(page); expect(state.credentials[0].nasId).toBe(kuwadzana.nasId); return; }
  await expect(page.getByText('Voucher redeemed. Your bundle is ready; its time starts when you first connect.')).toBeVisible();
  await expect(connectButton(page)).toBeVisible();
  await page.waitForTimeout(1_500);
  expect(state.credentials).toEqual([]); expect(state.router).toEqual([]);
});

test('success is shown: first the redeemed voucher, then the connection', async ({ page }) => {
  const state = await phone(page);
  await page.goto('/#voucher'); await scan(page).click();
  const redeemed = page.locator('.feedback-success');
  await expect(redeemed).toHaveText('Voucher redeemed. Your bundle is ready; its time starts when you first connect.');
  await expect(redeemed.locator('.success-mark')).toBeVisible();
  // The router's page takes this one's place and leads back here.
  await page.getByLabel('Where are you?').selectOption(kuwadzana.nasId); await connectButton(page).click(); await online(page);
  state.connected = true;
  await page.goto('/#wifi');
  const arrived = page.locator('.feedback-success');
  await expect(arrived).toHaveText('You’re online. Your bundle is now active.'); await expect(arrived.locator('.success-mark')).toBeVisible();
  await expect(page.locator('.connection-state')).toHaveText('Connected');
  // It belongs to this moment: opening the page again later shows the connection alone.
  await page.reload();
  await expect(page.locator('.connection-state')).toHaveText('Connected'); await expect(arrived).toHaveCount(0);
});

test('a slow phone waits for nothing it does not need between the scan and the connection', async ({ page }) => {
  const state = await phone(page);
  await page.goto(fromRouterPage); await expect(scan(page)).toBeEnabled();
  await expect.poll(() => state.asked.includes('/api/access')).toBe(true); await page.waitForTimeout(500);
  state.asked.length = 0;
  await scan(page).click(); await online(page);
  // The voucher goes out first, and the only answer the connection waits for is the balance.
  expect(state.asked[0], state.asked.join(' ')).toBe('/api/vouchers/redeem');
  expect(state.asked.indexOf('/api/network/credentials'), state.asked.join(' ')).toBeGreaterThan(0);
  expect(state.asked.filter(path => path === '/api/access').length).toBeLessThanOrEqual(1);
});

test('a phone that is online already stays online', async ({ page }) => {
  const state = await phone(page, { connected: true });
  await page.goto(fromRouterPage); await scan(page).click();
  await expect(page.getByText('Voucher redeemed.', { exact: false })).toBeVisible();
  await expect(page.locator('.connection-state')).toHaveText('Connected');
  await page.waitForTimeout(1_500);
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…')).toHaveCount(0);
  expect(state.credentials).toEqual([]); expect(state.router).toEqual([]);
});

test('connecting by itself can be cancelled', async ({ page }) => {
  const state = await phone(page, { lateBalance: 1000 });
  await page.goto(fromRouterPage); await scan(page).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByText('Automatic sign-in cancelled.', { exact: false })).toBeVisible();
  state.late = 0; await page.getByRole('button', { name: 'Check connection' }).click();
  await expect(connectButton(page)).toBeEnabled();
  expect(state.credentials).toEqual([]);
});

for (const [reason, says] of [['NotAllowedError', 'The camera is blocked. Allow the camera for this website in your browser, then scan again. Or enter the code.'], ['NotFoundError', 'The camera could not start. Type the code instead.']] as const) {
  test(`when the camera fails (${reason}) the code can be typed at once`, async ({ page }) => {
    const state = await phone(page, { shows: { fails: reason } });
    await page.goto('/#voucher'); await scan(page).click();
    await expect(page.getByText(says)).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Scan voucher' })).toHaveCount(0);
    await expect(field(page)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Scan the voucher instead' })).toBeVisible();
    expect(state.redeemed).toEqual([]);
  });
}

test('closing the camera leads to the field, and scanning stays possible', async ({ page }) => {
  await phone(page, { shows: 'https://example.com/other' });
  await page.goto('/#voucher'); await scan(page).click();
  const view = page.getByRole('dialog', { name: 'Scan voucher' });
  await expect(view.getByRole('status')).toHaveText('That isn’t a PasoFi voucher.');
  const close = view.getByRole('button', { name: 'Close camera' });
  await expect(close).toBeFocused(); await expect(close).toBeInViewport();
  await close.click();
  await expect(view).toHaveCount(0); await expect(field(page)).toBeFocused();
  await page.getByRole('button', { name: 'Scan the voucher instead' }).click();
  await expect(view).toBeVisible();
  await page.keyboard.press('Escape'); await expect(view).toHaveCount(0);
});

test('a refused voucher says why and keeps the scanned code for another try', async ({ page }) => {
  const state = await phone(page, { refuse: 'voucher_unavailable' });
  await page.goto(fromRouterPage); await scan(page).click();
  await expect(field(page)).toHaveValue(code);
  await expect(page.locator('.feedback-problem')).toBeVisible();
  expect(state.redeemed).toHaveLength(1);
  state.refuse = undefined;
  await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await online(page);
});

test('a window without a camera offers the field alone', async ({ page }) => {
  await phone(page, { shows: null });
  await page.goto('/#voucher');
  await expect(field(page)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Scan/ })).toHaveCount(0);
});

test('a voucher opened from its QR code is filled in and only needs the button', async ({ page }) => {
  const state = await phone(page);
  await page.goto(`/connect#voucher?code=${code}`);
  await expect(field(page)).toHaveValue(code);
  await expect(scan(page)).toHaveCount(0);
  expect(state.redeemed).toEqual([]);
});

test.describe('in a phone’s Wi-Fi sign-in window', () => {
  test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148' });
  test('the field comes first, because that window opens no camera', async ({ page }) => {
    const state = await phone(page);
    await page.goto(fromRouterPage);
    await field(page).fill(code);
    await expect(page.getByRole('button', { name: /^Scan/ })).toHaveCount(0);
    await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
    await online(page);
    expect(state.credentials.map(({ nasId }) => nasId)).toEqual([lawfield.nasId]);
  });
});
