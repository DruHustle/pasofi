import { expect, test, type Page, type Route } from '@playwright/test';
import { usageSnapshot } from './usage-fixture';
import { voucherField } from './voucher-field';

// Synthetic evidence only. A phone can close the window that redeemed a voucher. The same
// code, entered again in a new and empty window, opens the guest who holds the bundle.
const empty = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', former = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', another = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const code = 'ABCDEFGHJKLMNPQR', entitlementId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', nasId = '11111111-1111-4111-8111-111111111111', siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const nextId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2', login = 'https://login.pasofi.mobile.onesa.eu';
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const later = () => new Date(Date.now() + 86400_000).toISOString();

type Answer = 'opens' | 'opens, answer lost' | 'repeats' | 'adds' | { refuses: string };
/** From the redemption on, nobody says who is here: the line is too weak, or the service is away. */
type Silence = 'lost' | 503;
async function service(page: Page, { who = empty, guest = true, answer = 'opens', left = '4000000000', firstUsedAt = null, older = false, silence }: { who?: string | null; guest?: boolean; answer?: Answer; left?: string; firstUsedAt?: string | null; older?: boolean; silence?: Silence } = {}) {
  const state = { who, guest, answer, left, asked: [] as string[], redeemed: [] as { by: string | null; body: unknown }[], credentials: [] as unknown[], created: 0, added: false, codes: false };
  await page.setViewportSize({ width: 375, height: 812 });
  await page.route(login + '/**', route => route.request().resourceType() === 'document' ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Router</title><h1>You are online</h1>' }) : route.abort('failed'));
  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v2/', '/api/'), { who } = state;
    state.asked.push(`${request.method()} ${path}`);
    if (path === '/api/capabilities') return json(route, { demo: false, paymentMode: 'production', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false });
    if (path === '/api/bundles') return json(route, { products: [], candidate: false });
    if (path === '/api/help') return json(route, { articles: [] });
    if (path === '/api/sites') return json(route, { sites: [] });
    if (path === '/api/network/sites') return json(route, { accessPoints: [{ nasId, siteId, siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: login + '/login' }] });
    if (path === '/api/session' && request.method() === 'POST' && !who) { state.created++; state.who = another; return json(route, { customerId: another, guest: true }); }
    if (!who) return json(route, { error: 'not_authenticated' }, 401);
    const holds = who === former;
    if (path === '/api/session' && silence && state.redeemed.length) return silence === 'lost' ? route.abort() : json(route, { error: 'unavailable' }, silence);
    if (path === '/api/session') return json(route, { customerId: who, guest: state.guest });
    if (path === '/api/orders') return json(route, { customerId: who, orders: [] });
    if (path === '/api/customer/invoices') return json(route, { invoices: [], hasMore: false, nextOffset: null });
    if (path === '/api/vouchers/redeem') {
      state.redeemed.push({ by: who, body: request.postDataJSON() });
      if (typeof state.answer === 'object') return json(route, { error: state.answer.refuses }, 409);
      if (state.answer === 'opens, answer lost') { state.who = null; state.answer = 'opens'; return route.abort(); }
      if (state.answer === 'opens') state.who = former;
      // The answer names the customer this browser now belongs to; an older service does not.
      if (state.answer === 'adds') state.added = true;
      return json(route, { entitlementId: state.added ? nextId : entitlementId, replayed: state.answer !== 'adds', ...(older || !state.guest ? {} : { customerId: state.who, ...(state.answer === 'opens' ? { firstUsedAt } : {}) }) });
    }
    const row = (id: string, more: object) => ({ id, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: later(), ...more });
    if (path === '/api/access') return json(route, { customerId: who, entitlements: [...holds ? [row(entitlementId, { consumed_bytes: String(5000000000 - Number(state.left)), activated_at: new Date().toISOString() })] : [], ...state.added ? [row(nextId, state.codes ? { returnCode: 'ABCD-EFGH-JKLM-NPQR' } : {})] : []], hasMore: false, nextOffset: null });
    if (path === '/api/usage') return json(route, usageSnapshot(holds ? String(5000000000 - Number(state.left)) : '0', { customerId: who, allowanceBytes: holds || state.added ? '5000000000' : '0', queuedBytes: !holds && state.added ? '5000000000' : '0' }));
    if (path === '/api/network/credentials') { state.credentials.push(request.postDataJSON()); return json(route, { siteId, nasId, username: 'private-user', password: 'private-password', expiresAt: later(), loginUrl: login + '/login', accessContractVersion: 1 }); }
    return json(route, { error: 'not_found' }, 404);
  });
  return state;
}
const redeem = async (page: Page) => { await (await voucherField(page)).fill(code); await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click(); };
const offer = (page: Page) => page.locator('.customer-voucher-back');

test('an empty window says how a bundle comes back, and the code brings it back', async ({ page }) => {
  const state = await service(page);
  await page.goto('/#wifi');
  await expect(offer(page).getByText('Have a code?')).toBeVisible();
  await offer(page).getByRole('button', { name: 'Enter voucher code' }).click();
  await expect(page).toHaveURL(/#voucher$/);
  // Something private the empty guest left in this tab.
  await page.evaluate(id => sessionStorage.setItem(`pamofi.operation:customer:${id}:receipt-pairing`, '{}'), empty);
  state.asked.length = 0;
  await redeem(page);
  await expect(page).toHaveURL(/#wifi$/);
  await expect(page.locator('.feedback')).toHaveText('Your bundle is back.');
  // The phone is not online yet, so there is no tick.
  await expect(page.locator('.feedback-success, .success-mark')).toHaveCount(0);
  expect(state.redeemed).toEqual([{ by: empty, body: { code, reopen: true } }]);
  // The answer says who is here now, and nothing of the one before is left.
  expect(state.asked[0]).toBe('POST /api/vouchers/redeem');
  await expect(page.getByText('First used on', { exact: false })).toHaveCount(0);
  expect(await page.evaluate(id => Object.keys(sessionStorage).filter(key => key.includes(id)), empty)).toEqual([]);
  await expect(offer(page)).toHaveCount(0);
  await page.goto('/#usage');
  await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB');
  // A browser finds this page again by itself; only the Wi-Fi window needs an address for later.
  await expect(page.locator('.customer-follow-usage')).toHaveCount(0);
  expect(state.created).toBe(0);
});

test('the phone that got its bundle back goes online at its hotspot without another tap', async ({ page }) => {
  const state = await service(page);
  await page.goto(`/connect#voucher?nas=${nasId}`); await redeem(page);
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 20_000 });
  expect(state.credentials).toEqual([expect.objectContaining({ siteId, nasId })]);
});

for (const silence of ['lost', 503] as const) {
  test(`the bundle comes back although nobody says who is here (${silence})`, async ({ page }) => {
    const state = await service(page, { silence });
    await page.goto(`/connect#voucher?nas=${nasId}`); await redeem(page);
    await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 20_000 });
    expect(state.credentials).toEqual([expect.objectContaining({ siteId, nasId })]);
  });
  for (const older of [false, true]) test(`a new voucher connects although nobody says who is here (${silence}${older ? ', older service' : ''})`, async ({ page }) => {
    const state = await service(page, { who: former, answer: 'adds', older, silence });
    await page.goto(`/connect#voucher?nas=${nasId}`); await redeem(page);
    await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 20_000 });
    expect(state.credentials).toHaveLength(1);
  });
}

for (const [what, who, words] of [['while a bundle runs', former, 'Voucher redeemed. It starts when your present bundle ends.'], ['on its own', another, 'Voucher redeemed. Its time starts when you first connect.']] as const) test(`a voucher redeemed ${what} says when it starts`, async ({ page }) => {
  await service(page, { who, answer: 'adds' });
  await page.goto('/#voucher'); await redeem(page);
  await expect(page.locator('.feedback-success')).toHaveText(words);
});

// The phone went online a moment ago, and opening the screen again still notices that. It is not the new voucher that started.
test('a further voucher redeemed just after connecting is still confirmed', async ({ page }) => {
  await service(page, { who: former, answer: 'adds' }); const grantId = '33333333-3333-4333-8333-333333333331', ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  await page.route(url => /^\/api\/(v2\/)?usage$/.test(url.pathname) && !url.search.includes('activity'), route => json(route, { ...usageSnapshot('1000000000', { customerId: former }), connectivity: 'recent_accounting', session: { grantId, entitlementId, siteId, nasId, state: 'active', connected: true, issuedAt: ago(30_000), deadline: later(), lastAccountingAt: ago(0), reservedBytes: '1000000', chargedBytes: '0', reservationOutstandingBytes: '1000000', disconnectRequested: false, accountingAnomaly: false, accountingStale: false } }));
  await page.addInitScript(([customerId, mine, request]) => { localStorage.setItem('pasofi.thisPhone.v1', JSON.stringify({ customerId, mine })); sessionStorage.setItem('pamofi.networkRequest.v1', request); }, [former, grantId, JSON.stringify({ customerId: former, siteId, nasId, key: grantId, preparedAt: Date.now() - 20_000 })]);
  await page.goto('/#voucher'); await redeem(page); await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible(); await page.waitForTimeout(500);
  await expect(page.locator('.feedback-success')).toHaveText('Voucher redeemed. It starts when your present bundle ends.');
});
// The code is the way back to its bundle. Only a bundle without one still needs an account to be kept.
for (const [what, who, codes, kept] of [['alone', another, true, false], ['next to a bundle without a code', former, true, true], ['from an older service', another, false, true]] as const) test(`after redeeming, the page asks to keep only what the code does not keep: ${what}`, async ({ page }) => {
  const state = await service(page, { who, answer: 'adds' }); state.codes = codes;
  await page.route('**/api/onesa/availability', route => json(route, { origin: new URL(route.request().url()).origin, signup: true }));
  await page.goto('/#voucher'); await redeem(page); await expect(page.locator('.feedback-success')).toContainText('Voucher redeemed.');
  const reminder = page.locator('.customer-recovery-reminder'), code = page.getByTestId('return-code');
  await expect(reminder).toHaveCount(kept ? 1 : 0); await expect(code).toHaveCount(0);
  await page.evaluate(() => { location.hash = 'usage'; }); await expect(page.getByTestId('usage-remaining')).toBeVisible();
  await expect(code).toHaveCount(codes ? 1 : 0); await expect(reminder).toHaveCount(0);
});

test('an older service is asked who is here, before anything else', async ({ page }) => {
  const state = await service(page, { older: true });
  await page.goto('/#voucher'); await expect(await voucherField(page)).toBeVisible(); state.asked.length = 0; await redeem(page);
  await expect(page.locator('.feedback')).toHaveText('Your bundle is back.');
  expect(state.asked.slice(0, 2), state.asked.join(', ')).toEqual(['POST /api/vouchers/redeem', 'GET /api/session']);
});

// Somebody else may have used the code. The day tells the customer, and the number is one tap away.
test('a bundle that was in use before says since when, and whom to call', async ({ page }, info) => {
  await service(page, { firstUsedAt: '2026-12-30T10:00:00.000Z' });
  await page.goto('/#voucher'); await redeem(page);
  await expect(page.locator('.feedback')).toHaveText('Your bundle is back.');
  const line = page.getByText('First used on 30 December. Not you? Please call PasoFi.', { exact: true }), call = line.getByRole('link', { name: 'call PasoFi' });
  await expect(call).toHaveAttribute('href', 'tel:+263715092221');
  for (const width of [320, 375, 820]) {
    await page.setViewportSize({ width, height: 812 }); await expect(line).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`first-used-${width}.png`), fullPage: true });
  }
  // It belongs to that message and goes with it.
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'History', exact: true }).click(); await expect(page.locator('.feedback')).toHaveCount(0); await expect(line).toHaveCount(0);
});

test('another open tab learns that somebody else is here now', async ({ page, context }) => {
  const state = await service(page), other = await context.newPage();
  await other.addInitScript(() => { const heard: unknown[] = []; (window as unknown as { heard: unknown[] }).heard = heard; new BroadcastChannel('pamofi.session').onmessage = event => heard.push(event.data); });
  await service(other); await other.goto('/#home'); await page.bringToFront();
  await page.goto('/#voucher'); await redeem(page);
  await expect(page.locator('.feedback')).toHaveText('Your bundle is back.');
  expect(await other.evaluate(() => (window as unknown as { heard: unknown[] }).heard)).toContain('recovered');
  expect(state.redeemed).toHaveLength(1);
});

test('a bundle that is used up by now is not announced as back', async ({ page }) => {
  await service(page, { left: '0' });
  await page.goto('/#voucher'); await redeem(page);
  await expect(page.getByText('You have no data left.')).toBeVisible();
  await expect(page.getByText('Your bundle is back.')).toHaveCount(0);
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…')).toHaveCount(0);
});

test('when the answer is lost, the same code works again from a new window', async ({ page }) => {
  const state = await service(page, { answer: 'opens, answer lost' });
  await page.goto('/#voucher'); await redeem(page);
  await expect(page.getByText('PasoFi did not answer. Try the same code again; it only counts once.', { exact: false })).toBeVisible();
  // The code is still in the field, and the ended session of the empty guest is no obstacle.
  await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.locator('.feedback')).toHaveText('Your bundle is back.');
  expect(state.created).toBe(1);
  expect(state.redeemed.map(({ body }) => body)).toEqual([{ code, reopen: true }, { code, reopen: true }]);
});

for (const [refuses, says] of [
  ['voucher_expired', 'This voucher has expired. It had to be started within 30 days.'],
  ['voucher_used_up', 'This bundle is used up.'],
  ['voucher_in_account', 'This voucher is in a PasoFi account. Sign in to use it.'],
  ['voucher_signed_in', 'This voucher was used without an account. To get its bundle back, sign out and enter the code again.'],
  ['voucher_window_in_use', 'You already have a bundle or a payment here. Enter this code again when yours is used up.'],
  ['voucher_needs_help', 'We can bring this bundle back with you. Please call PasoFi on +263 715 092 221.'],
  ['voucher_open_limit', 'This code was entered too often today. Try again tomorrow, or call PasoFi on +263 715 092 221.'],
]) test(`a code that cannot bring the bundle back says why (${refuses})`, async ({ page }) => {
  const state = await service(page, { answer: { refuses } });
  await page.goto('/#voucher'); await redeem(page);
  await expect(page.locator('.feedback-failed')).toHaveText(says);
  await expect(await voucherField(page)).toHaveValue(code); await expect(page).toHaveURL(/#voucher$/);
  expect(state.who).toBe(empty); expect(state.redeemed).toHaveLength(1);
});

test('a signed-in customer keeps their account when they enter their own code again', async ({ page }) => {
  const state = await service(page, { who: former, guest: false, answer: 'repeats' });
  await page.goto('/#voucher'); await redeem(page);
  await expect(page.getByText('This voucher was already redeemed into your account.')).toBeVisible();
  await expect(page.getByText('Your bundle is back.')).toHaveCount(0);
  expect(state.who).toBe(former);
});

for (const [who, holds] of [['nobody yet', null], ['a guest with a bundle', former], ['a signed-in customer without one', empty]] as const) test(`the line about a lost bundle is ${holds === null ? 'there for' : 'not shown to'} ${who}`, async ({ page }) => {
  await service(page, { who: holds, guest: holds !== empty });
  await page.goto('/#wifi');
  if (holds === null) { await expect(offer(page)).toBeVisible(); return; }
  await expect(page.locator('.connection-state')).toBeVisible(); await expect(page.locator('.connection-state')).toHaveText('Not connected');
  await expect(offer(page)).toHaveCount(0);
});

test('guests are told to keep their code, because it is the way back', async ({ page }) => {
  await service(page); await page.goto('/#voucher');
  await expect(page.getByText('Keep your code private. It opens your bundle on any phone.')).toBeVisible();
});
