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
      if (state.refuse === 'no answer') return route.abort();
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
const redeemButton = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true });
/** The large button, first in its card and as wide as the card, whatever happened before. */
async function scanStands(page: Page, main = true) {
  await expect(scan(page)).toBeEnabled(); await expect(scan(page)).toHaveClass(main ? 'primary' : 'secondary');
  const box = (await scan(page).boundingBox())!, card = (await page.locator('.customer-voucher-scan').boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(52); expect(Math.abs(box.width - card.width)).toBeLessThan(1); expect(Math.abs(box.y - card.y)).toBeLessThan(1);
}
const noCamera = (page: Page) => page.getByText('This window can’t open the camera. Scan the voucher with your phone’s Camera app, or enter the code.', { exact: true });
const connectButton = (page: Page) => page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
// The large button of a phone that PasoFi could not connect by itself.
const connectNow = (page: Page) => page.getByRole('button', { name: 'Connect now', exact: true });
const online = (page: Page) => expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 20_000 });

for (const shows of [printed, 'ABCD-EFGH-JKLM-NPQR']) test(`one tap and one scan put a phone on PasoFi Wi-Fi online (${shows === printed ? 'printed link' : 'bare code'})`, async ({ page }) => {
  const state = await phone(page, { shows });
  await page.goto(fromRouterPage);
  await expect(scan(page)).toBeInViewport();
  await expect(field(page)).toHaveCount(0);
  await scan(page).click();
  await online(page);
  expect(state.redeemed).toEqual([{ code, reopen: true }]);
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
  expect(state.redeemed).toEqual([{ code, reopen: true }]);
});

// Only the router's own page, opened in this browser a moment ago, says that this phone is there now.
// An earlier visit, or an account that is online on another phone, does not.
for (const [seen, link, hint] of [
  ['never', null, null], ['by an earlier visit only', null, 1], ['by a router page 16 minutes ago', 16, 16], ['by a router page 14 minutes ago', 14, 14],
] as const) test(`a phone placed at a hotspot ${seen} ${link === 14 ? 'is connected' : 'keeps its page and is asked'}`, async ({ page }) => {
  const state = await phone(page);
  await page.addInitScript(([nas, link, hint]) => {
    const note = (minutes: unknown) => JSON.stringify({ nas, at: Date.now() - Number(minutes) * 60_000 });
    if (link !== null) localStorage.setItem('pasofi.hotspotLinked.v1', note(link));
    if (hint !== null) localStorage.setItem('pasofi.hotspotHint.v1', note(hint));
  }, [kuwadzana.nasId, link, hint] as const);
  await page.goto('/#voucher'); await scan(page).click();
  if (link === 14) { await online(page); expect(state.credentials[0].nasId).toBe(kuwadzana.nasId); return; }
  await expect(page.getByText('Voucher redeemed. Its time starts when you first connect.')).toBeVisible();
  await expect(page.locator('.connection-state')).toHaveText('Not connected yet'); await expect(connectNow(page)).toBeVisible();
  await page.waitForTimeout(1_500);
  expect(state.credentials).toEqual([]); expect(state.router).toEqual([]);
});

test('a voucher scanned with the phone’s own camera opens another tab and still connects by itself', async ({ page, context }) => {
  await phone(page); await page.goto(fromRouterPage); await expect(scan(page)).toBeEnabled();
  const second = await context.newPage(), state = await phone(second);
  await second.goto(`/connect#voucher?code=${code}`); await expect(field(second)).toHaveValue(code);
  await second.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await online(second); expect(state.credentials.map(({ nasId }) => nasId)).toEqual([lawfield.nasId]);
});

// Under the router's name a phone on mobile data, or an iPhone with Private Relay, reaches our public server,
// and the browser would put a certificate warning in this page's place. So the router is asked first.
for (const [what, { cellular = false, permission = '', answers = false, connects, asked }] of Object.entries({
  'mobile data': { cellular: true, connects: false, asked: true },
  // Android's own Wi-Fi sign-in window: the page is on the hotspot, the phone still says mobile data.
  'the Wi-Fi sign-in window of a phone with mobile data': { cellular: true, answers: true, connects: true, asked: true },
  'mobile data in a browser that would question its user': { cellular: true, permission: 'prompt', connects: false, asked: false },
  'a router that refuses': { connects: false, asked: true },
  'a router that is slow': { answers: 'late', connects: true, asked: true },
  'mobile data that is slow': { cellular: true, answers: 'late', connects: false, asked: true },
  'a router that answers': { answers: true, connects: true, asked: true },
  'a browser that would question its user first': { permission: 'prompt', connects: true, asked: false },
  'a browser that may ask': { permission: 'granted', connects: false, asked: true },
} as Record<string, { cellular?: boolean; permission?: string; answers?: boolean | 'late'; connects: boolean; asked: boolean }>)) test(`a redeemed voucher and ${what}: ${connects ? 'the phone connects' : 'the page stays and says what to do'}`, async ({ page }) => {
  const state = await phone(page); let requests = 0;
  await page.addInitScript(({ cellular, permission }) => {
    if (cellular) Object.defineProperty(navigator, 'connection', { configurable: true, value: { type: 'cellular' } });
    navigator.permissions.query = async ({ name }) => { if (!permission || String(name) !== 'local-network-access') throw new TypeError(name); return { state: permission } as PermissionStatus; };
  }, { cellular, permission });
  await page.route('https://login.pasofi.mobile.onesa.eu/pasofi.css', route => { requests++; return answers === 'late' ? undefined : answers ? route.fulfill({ contentType: 'text/css', body: '' }) : route.abort('failed'); });
  await page.goto(fromRouterPage); await scan(page).click();
  if (connects) { await online(page); expect(requests > 0).toBe(asked); return; }
  await expect(page.getByText('Join PasoFi Wi-Fi on this phone and turn off mobile data, then tap Connect now.')).toBeVisible({ timeout: 12_000 });
  await expect(page.locator('.feedback-success')).toHaveText('Voucher redeemed. Its time starts when you first connect.');
  expect(requests > 0).toBe(asked); expect(state.credentials).toEqual([]); expect(state.router).toEqual([]);
  // The customer's own tap still goes.
  await connectNow(page).click(); await online(page);
});

test('signing in to an account on the way does not lose the hotspot this phone is at', async ({ page }) => {
  const state = await phone(page);
  await page.goto(fromRouterPage); await expect(scan(page)).toBeEnabled();
  // The sign-in page takes this one's place and leads back to a new one.
  await page.goto(routerLogin); await page.goto('/#voucher');
  await scan(page).click(); await online(page);
  expect(state.credentials.map(({ nasId }) => nasId)).toEqual([lawfield.nasId]);
});

const added = 'You already added this voucher on this phone.', usedUp = 'This bundle is used up.';
/** The same code once more on the phone that added it before. `left`: what the phone can still use, from this bundle or another one. */
async function sameCodeAgain(page: Page, { started = true, left = false } = {}) {
  const day = 86400_000, at = (days: number) => new Date(Date.now() + days * day).toISOString();
  const state = await phone(page, { lateBalance: left ? 0 : 1000 });
  await page.route('**/api/vouchers/redeem', route => { state.redeemed.push(route.request().postDataJSON()); return json(route, { entitlementId, replayed: true }); });
  await page.route(url => url.pathname === '/api/access', route => json(route, { customerId, entitlements: [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: started ? '5000000000' : '0', validity_seconds: 604800, purchased_at: at(-31), activated_at: started ? at(-2) : null, revoked_at: null, start_by: at(started ? 20 : -1) }], hasMore: false, nextOffset: null }));
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto('/#voucher'); await scan(page).click();
  return state;
}
test('a voucher that was used up before says so first and leads to the bundles', async ({ page }) => {
  const state = await sameCodeAgain(page), says = page.getByText(usedUp, { exact: true });
  await expect(says).toBeVisible();
  await expect(page.getByText('You have no data left.')).toBeVisible({ timeout: 5_000 });
  // Nothing promises a way back, and the way on is on the first screen.
  await expect(page.getByText(added, { exact: true })).toHaveCount(0); await expect(page.getByText('Sign up if you are new', { exact: false })).toHaveCount(0);
  const answer = (await says.boundingBox())!, heading = (await page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true }).boundingBox())!;
  expect(answer.y - heading.y - heading.height).toBeLessThan(80); await expect(page.getByRole('main').getByRole('button', { name: 'Browse bundles', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…')).toHaveCount(0);
  expect(state.credentials).toEqual([]);
});
test('a voucher that was added but never started in time is called expired, not used up', async ({ page }) => {
  await sameCodeAgain(page, { started: false });
  await expect(page.getByText('This voucher has expired. It had to be started within 30 days.', { exact: true })).toBeVisible();
  await expect(page.getByText(usedUp, { exact: true })).toHaveCount(0); await expect(page.getByText(added, { exact: true })).toHaveCount(0);
});
test('the same voucher again, with a bundle that still has data, is not called used up', async ({ page }) => {
  await sameCodeAgain(page, { left: true });
  await expect(page.getByText(added, { exact: true })).toBeVisible(); await expect(page.getByLabel('Where are you?')).toBeVisible({ timeout: 8_000 });
  await page.waitForTimeout(1_500); await expect(page.getByText(usedUp, { exact: true })).toHaveCount(0);
});

test('after a visit to another tab the account is asked again before a voucher is spent', async ({ page }) => {
  const state = await phone(page);
  await page.goto('/#voucher'); await expect(scan(page)).toBeEnabled();
  await expect.poll(() => state.asked.includes('/api/access')).toBe(true); await page.waitForTimeout(500);
  await page.evaluate(() => {
    let hidden = true; Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange')); hidden = false; document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(500); state.asked.length = 0;
  await scan(page).click();
  await expect(page.getByText('Voucher redeemed.', { exact: false })).toBeVisible();
  const spent = state.asked.indexOf('/api/vouchers/redeem');
  expect(state.asked.slice(0, spent), state.asked.join(' ')).toContain('/api/session');
});

test('success is shown: first the redeemed voucher, then the connection', async ({ page }) => {
  const state = await phone(page);
  await page.goto('/#voucher'); await scan(page).click();
  const redeemed = page.locator('.feedback-success');
  await expect(redeemed).toHaveText('Voucher redeemed. Its time starts when you first connect.');
  await expect(redeemed.locator('.success-mark')).toBeVisible();
  // The router's page takes this one's place and leads back here.
  await page.getByLabel('Where are you?').selectOption(kuwadzana.nasId); await connectNow(page).click(); await online(page);
  state.connected = true;
  await page.goto('/#wifi');
  const arrived = page.locator('.feedback-success');
  // One word with its tick, in the place where the connection is always told.
  await expect(arrived).toHaveText('Connected'); await expect(arrived).toHaveCount(1); await expect(arrived).toHaveClass(/connection-state/); await expect(arrived.locator('.success-mark')).toBeVisible();
  await expect(page.getByText('is now active', { exact: false })).toHaveCount(0);
  // It belongs to this moment: someone who leaves the page and returns finds the connection alone.
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(arrived).toHaveCount(0); await expect(page.locator('.connection-state')).toHaveText('Connected');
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
  await expect(page.locator('.connection-state')).toHaveText('Your bundle is in use');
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
    // The button stays, so the camera can be tried again at once after allowing it.
    await scanStands(page); await expect(noCamera(page)).toHaveCount(0);
    await scan(page).click(); await expect(page.getByText(says)).toBeVisible(); await scanStands(page);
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
  await scanStands(page);
  await scan(page).click();
  await expect(view).toBeVisible();
  await page.keyboard.press('Escape'); await expect(view).toHaveCount(0);
  await scanStands(page);
});

test('the scan button stays in its place while a code is typed, and the code is then redeemed first', async ({ page }) => {
  await phone(page); await page.goto('/#voucher'); await scanStands(page);
  const before = (await scan(page).boundingBox())!;
  await page.getByRole('button', { name: 'Enter the code instead' }).click(); await expect(field(page)).toBeFocused();
  await scanStands(page); await expect(redeemButton(page)).toHaveClass('secondary');
  await field(page).pressSequentially('ABCD'); await expect(field(page)).toBeFocused();
  await scanStands(page, false); await expect(redeemButton(page)).toHaveClass('primary');
  await field(page).fill(''); await scanStands(page); await expect(field(page)).toBeFocused();
  expect((await scan(page).boundingBox())!).toEqual(before);
  // With the keyboard it comes before the field, and neither small phones nor large text push it out of the card.
  await page.keyboard.press('Shift+Tab'); await expect(scan(page)).toBeFocused();
  await page.setViewportSize({ width: 320, height: 568 }); await page.addStyleTag({ content: 'html{font-size:200%}.customer-voucher-card :is(button,p,h3,label){font-size:28px!important}' });
  await scanStands(page); expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('a refused voucher says why and keeps the scanned code for another try', async ({ page }) => {
  const state = await phone(page, { refuse: 'voucher_unavailable' });
  await page.goto(fromRouterPage); await scan(page).click();
  await expect(field(page)).toHaveValue(code);
  const failed = page.locator('.feedback-failed'); await expect(failed).toBeVisible(); await expect(failed.locator('.failure-mark')).toBeVisible();
  expect(state.redeemed).toHaveLength(1);
  state.refuse = undefined;
  await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await online(page);
});

test('a red cross says that a voucher failed, and only when that is certain', async ({ page }) => {
  const state = await phone(page, { shows: null, refuse: 'invalid_or_used' }), failed = page.locator('.feedback-failed');
  const redeem = page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true });
  await page.goto('/#voucher');
  // A code that is too short is never sent.
  await field(page).fill('ABCD'); await redeem.click();
  await expect(failed.locator('.failure-mark')).toBeVisible(); expect(state.redeemed).toEqual([]);
  await field(page).fill(code); await redeem.click();
  await expect(failed).toContainText('This code did not work.'); await expect(failed.locator('.failure-mark')).toBeVisible(); await expect(page.locator('.feedback-success')).toHaveCount(0);
  // The same answer to a second try is a new cross, not the old one left standing.
  await failed.evaluate(element => { element.id = 'first-answer'; });
  await redeem.click(); await expect.poll(() => state.redeemed.length).toBe(2);
  await expect(failed).toBeVisible(); await expect(page.locator('#first-answer')).toHaveCount(0);
  // Without an answer the voucher may have worked, so there is neither a cross nor a tick.
  state.refuse = 'no answer'; await redeem.click();
  await expect(page.getByText('PasoFi did not answer. Try the same code again; it only counts once.', { exact: false })).toBeVisible();
  await expect(page.locator('.failure-mark, .success-mark')).toHaveCount(0);
  state.refuse = undefined; await redeem.click();
  await expect(page.locator('.feedback-success .success-mark')).toBeVisible(); await expect(failed).toHaveCount(0);
});
test('the tick and the cross stand still for people who asked for less motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await phone(page, { shows: null, refuse: 'invalid_or_used' }); await page.goto('/#voucher');
  await field(page).fill(code); await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  const mark = page.locator('.failure-mark'); await expect(mark).toBeVisible();
  expect(await mark.evaluate(element => [element, ...element.querySelectorAll('path')].map(part => getComputedStyle(part).animationName))).toEqual(['none', 'none', 'none']);
});

test('a window without a camera says in the button’s place how to scan, with the field below', async ({ page }) => {
  await phone(page, { shows: null });
  await page.goto('/#voucher');
  await expect(field(page)).toBeVisible();
  await expect(page.getByRole('button', { name: /^Scan/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Scan voucher', exact: true })).toBeVisible(); await expect(noCamera(page)).toBeVisible();
  expect((await noCamera(page).boundingBox())!.y).toBeLessThan((await field(page).boundingBox())!.y); await expect(redeemButton(page)).toHaveClass('primary');
});

test('a voucher opened from its QR code is filled in and only needs the button', async ({ page }) => {
  const state = await phone(page);
  await page.goto(`/connect#voucher?code=${code}`);
  await expect(field(page)).toHaveValue(code); await expect(redeemButton(page)).toHaveClass('primary');
  // Another voucher can be scanned as well, with the same large button in the same place.
  await scanStands(page, false);
  expect(state.redeemed).toEqual([]);
});

// Android's sign-in window and a page inside another app have the camera function and refuse it; they look the same.
const iphoneWindow = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const androidWindow = 'Mozilla/5.0 (Linux; Android 14; SM-A155F; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36';
for (const [what, userAgent, shows] of [['an iPhone', iphoneWindow, null], ['an Android phone', androidWindow, { fails: 'NotAllowedError' }]] as const) test.describe(`in the Wi-Fi sign-in window of ${what}`, () => {
  test.use({ userAgent });
  test('the page says how to scan instead of offering a button that never works', async ({ page }) => {
    const state = await phone(page, { shows });
    await page.goto(fromRouterPage);
    await expect(noCamera(page)).toBeVisible(); await expect(page.getByRole('heading', { name: 'Scan voucher', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Scan/ })).toHaveCount(0);
    await field(page).fill(code); await redeemButton(page).click();
    await online(page);
    expect(state.credentials.map(({ nasId }) => nasId)).toEqual([lawfield.nasId]);
  });
});
test.describe('in a page opened inside another app on an iPhone', () => {
  test.use({ userAgent: iphoneWindow });
  test('the scan button is there when that window has a camera', async ({ page }) => {
    const state = await phone(page);
    await page.goto(fromRouterPage); await scanStands(page); await scan(page).click(); await online(page);
    expect(state.redeemed).toEqual([{ code, reopen: true }]);
  });
  test('a refused camera leads to the phone’s own camera, because such a window has no setting for it', async ({ page }) => {
    await phone(page, { shows: { fails: 'NotAllowedError' } });
    await page.goto('/#voucher'); await scan(page).click();
    await expect(noCamera(page)).toBeVisible(); await expect(field(page)).toBeVisible();
    await expect(page.getByText('Allow the camera', { exact: false })).toHaveCount(0); await expect(scan(page)).toHaveCount(0);
    // A screen reader goes on at the explanation, not at the top of the page.
    await expect(page.locator('.customer-voucher-no-camera')).toBeFocused();
  });
});
