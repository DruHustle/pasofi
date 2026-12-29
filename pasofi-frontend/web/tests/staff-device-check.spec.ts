import { fileURLToPath } from 'node:url';
import { expect, test, type CDPSession, type Page, type Route } from '@playwright/test';
import { build, type Rollup } from 'vite';
import type { Capabilities, Staff } from '../src/business';
import { openAdminPage, savedOperations } from './admin-fixture';
import { openAgentSection } from './agent-menu';

// Synthetic staff only. Chromium's virtual authenticator stands in for Face ID, the
// fingerprint or the screen lock; the real check of its signature is the service's.
// A device check needs a host name, so these pages open on localhost.
test.use({ baseURL: (process.env.PAMOFI_BASE_URL || 'http://localhost:5173').replace('//127.0.0.1', '//localhost') });

const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Kuwadzana', cashSalesApproved: true, enabled: true, version: '1', kind: 'physical' };
const agent: Staff = { staffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'agent@staff.invalid', displayName: 'Tendai', status: 'approved', role: 'agent', siteIds: [site.id], version: 1, mfaVerified: true, managedSignIn: true };
const admin: Staff = { ...agent, staffId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'admin@staff.invalid', displayName: 'Owner', role: 'admin', siteIds: [] };
const product = { id: 'week-5gb-v2', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const capabilities: Capabilities = {
  demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: true, inventoryAllocation: true,
  paperCashReceipts: true, voucherCards: true, deliverySms: false, networkAccess: false, mobileCookies: false,
};
const now = new Date().toISOString(), shiftId = '77777777-7777-4777-8777-777777777777';
const saleId = (number: number) => `99999999-9999-4999-8999-${String(number).padStart(12, '0')}`;
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const answer = async (route: Route, body: unknown, status = 200) => { await json(route, body, status); return true; };
const base64 = (text: string) => Buffer.from(text).toString('base64url');

type Handler = (route: Route, path: string, method: string) => unknown;
/** `recent`: the service still accepts the last proof. `offer`: signed in with password and code a moment ago. */
async function open(page: Page, { as = agent, offer = true, recent = true, handle = () => false, path = '/admin' }: { as?: Staff; offer?: boolean; recent?: boolean; handle?: Handler; path?: string } = {}) {
  const state = { signedIn: true, offer, recent, key: '', challenge: '', prompts: 0, setUps: 0, proofs: 0, shift: false, refused: 0, modules: 0, removed: 0,
    shiftPosts: [] as { path: string; key: string }[], saleKeys: [] as string[], signIns: [] as unknown[] };
  await page.exposeFunction('deviceAsked', () => { state.prompts++; });
  await page.addInitScript(() => {
    if (!navigator.credentials) return;
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = async options => { await (window as unknown as { deviceAsked(): Promise<void> }).deviceAsked(); return get(options); };
  });
  page.on('request', request => { if (/staff-passkey|simplewebauthn/.test(request.url())) state.modules++; });
  const shift = () => ({ id: shiftId, agentId: agent.staffId, siteId: site.id, currency: 'USD', openingMinor: '500', openedAt: now, closedAt: null, countedMinor: null, expectedMinor: '500', differenceMinor: null, closeNote: null,
    saleCount: '0', salesMinor: '0', commissionMinor: '0', refundsMinor: '0', commissionReversedMinor: '0' });
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (await handle(route, path, method) === true) return;
    // The service refuses before it writes anything.
    const refused = () => { if (state.recent) return false; state.refused++; return answer(route, { error: 'staff_mfa_required' }, 428); };
    if (path === '/api/capabilities') return json(route, capabilities);
    if (path === '/api/session') return json(route, { error: 'not_authenticated' }, 401);
    if (path === '/api/staff/session') return state.signedIn ? json(route, { ...as, ...(state.offer && !state.key ? { offerPasskey: true } : {}) }) : json(route, { error: 'not_authenticated' }, 401);
    if (path === '/api/staff/onesa/availability') return json(route, { origin: null });
    if (path === '/api/staff/passkey/options') {
      const setUp = request.postDataJSON().setUp === true, host = new URL(request.url()).hostname;
      if (setUp && state.key) return json(route, { error: 'passkey_already_set_up' }, 409);
      if (setUp && !state.recent) return json(route, { error: 'staff_code_required' }, 428);
      if (!setUp && !state.key) return json(route, { error: 'passkey_not_set_up' }, 409);
      state.challenge = base64(crypto.randomUUID());
      const shared = { challenge: state.challenge, timeout: 60_000 };
      return json(route, setUp
        ? { ...shared, rp: { id: host, name: 'PasoFi' }, user: { id: base64(crypto.randomUUID()), name: as.displayName, displayName: as.displayName }, pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
          excludeCredentials: [], authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'discouraged', userVerification: 'required' }, attestation: 'none' }
        : { ...shared, rpId: host, allowCredentials: [{ id: state.key, type: 'public-key', transports: ['internal'] }], userVerification: 'required' });
    }
    if (path === '/api/staff/passkey') {
      if (request.postDataJSON().remove) { state.key = ''; state.recent = false; state.removed++; return route.fulfill({ status: 204 }); }
      const { setUp, response } = request.postDataJSON(), client = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString());
      if (client.challenge !== state.challenge || (!setUp && response.id !== state.key)) return json(route, { error: 'passkey_not_accepted' }, 400);
      state.challenge = '';
      if (setUp) { state.setUps++; state.key = response.id; } else { state.proofs++; state.recent = true; }
      return route.fulfill({ status: 204 });
    }
    if (path === '/api/staff/sites' || path === '/api/sites') return json(route, { sites: [site] });
    if (path === '/api/bundles' || path === '/api/admin/bundles') return json(route, { products: [{ ...product, published: true }], currencies: ['USD'] });
    if (path === '/api/staff/inventory') return json(route, { inventory: [{ agentId: agent.staffId, bundleId: product.id, quantity: 40 }] });
    if (path === '/api/staff/users') return json(route, { users: [admin, agent], nextCursor: null });
    if (path === '/api/staff/administration') return json(route, { requests: [] });
    if (path === '/api/admin/network/reviews') return json(route, { reviews: [], hasMore: false, nextOffset: null });
    if (path.startsWith('/api/staff/cash-shifts') && method === 'POST') {
      state.shiftPosts.push({ path, key: request.headers()['idempotency-key'] });
      if (await refused()) return;
      state.shift = !path.endsWith('/close');
      return json(route, state.shift ? { shift: shift() } : { shift: { ...shift(), closedAt: now, countedMinor: '500', differenceMinor: '0', closeNote: 'The count matches.' } }, 201);
    }
    if (path === '/api/staff/cash-shifts') return json(route, { shifts: state.shift ? [shift()] : [], currencies: ['USD'], nextCursor: null });
    if (path === '/api/staff/cash-refunds') return json(route, { refunds: [], nextCursor: null });
    if (path === '/api/staff/sales' && method === 'POST') {
      state.saleKeys.push(request.headers()['idempotency-key']);
      return json(route, { sale: { id: saleId(state.saleKeys.length), agentId: agent.staffId, siteId: site.id, siteName: site.name, bundleId: product.id, priceMinor: 100, commissionMinor: 0, commissionBps: 0, currency: 'USD', byteLimit: product.byte_limit,
        allowanceType: 'metered', validitySeconds: 604800, soldAt: now, startBy: now, delivery: 'paper', simulation: false, payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: now, confirmedBy: agent.staffId } }, replayed: false }, 201);
    }
    if (path === '/api/staff/sales') return json(route, { sales: [], hasMore: false, nextOffset: null });
    if (method === 'POST' && path === '/api/admin/sites') return await refused() || json(route, {}, 201);
    return json(route, { error: 'not_found' }, 404);
  });
  await page.goto(path);
  return state;
}
/** Signing in needs a secure address, so the same page is also served under a made-up one. */
async function secureStaffPage(page: Page, baseURL: string) {
  const origin = 'https://staff.example.invalid', starts: unknown[] = [];
  await page.route(`${origin}/**`, async route => { const { pathname, search } = new URL(route.request().url()); await route.fulfill({ response: await route.fetch({ url: baseURL + pathname + search }) }); });
  await page.route('https://sign-in.example.invalid/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Synthetic sign-in</h1>' }));
  const handle: Handler = (route, path) => {
    if (path === '/api/staff/onesa/availability') return answer(route, { origin });
    if (path !== '/api/staff/onesa/start') return false;
    starts.push(route.request().postDataJSON()); return answer(route, { authorizationUrl: 'https://sign-in.example.invalid/authorize' });
  };
  return { page: `${origin}/admin`, starts, handle };
}
type Device = { session: CDPSession; id: string };
/** A phone with a face, a finger or a screen lock. `may(false)` is the person who does not confirm. */
async function device(page: Page): Promise<Device & { may: (confirm: boolean) => Promise<void> }> {
  const session = await page.context().newCDPSession(page);
  await session.send('WebAuthn.enable');
  const { authenticatorId: id } = await session.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  return { session, id, may: async confirm => { await session.send('WebAuthn.setUserVerified', { authenticatorId: id, isUserVerified: confirm }); } };
}
const card = (page: Page) => page.getByRole('region', { name: 'Quicker confirmation' });
const turnOn = async (page: Page) => { await card(page).getByRole('button', { name: 'Turn on', exact: true }).click(); await expect(page.getByText(turnedOn, { exact: true })).toBeVisible(); };
const turnedOn = 'Done. PasoFi now asks for Face ID, your fingerprint or your screen lock.';
const deviceBar = 'Confirm it’s you with Face ID, your fingerprint or your screen lock.';
const codeBar = 'Verify with your authenticator before making this change. You’ll come back to this page.';
const confirmed = 'Confirmed. If your step isn’t done yet, press its button again.';
const notYet = 'Not confirmed yet. Press Confirm to try again. If nothing happens, check your connection.';
const confirmFirst = 'Confirm it’s you at the top of this page, then press the button again.', pressAgain = 'Press the button again.';
const cannotSignIn = 'Sign-in can’t be reached right now. Try again in a moment.';
const listNeedsCode = 'Confirm with your password and code to see access requests';
const usePassword = (page: Page) => page.getByRole('button', { name: 'Use password and code', exact: true });
async function fillShift(page: Page) {
  await openAgentSection(page, 'Cash shifts');
  await page.getByRole('textbox', { name: /^Cash in your box now/ }).fill('5.00');
  await page.getByRole('checkbox', { name: 'I have counted the cash and confirm this amount.' }).check();
}
const openShift = (page: Page) => page.getByRole('button', { name: 'Open shift', exact: true });

test('a shift opens with one tap and one look at the phone', async ({ page }) => {
  await device(page); const state = await open(page);
  await turnOn(page); expect(state.setUps).toBe(1);
  state.recent = false;
  await fillShift(page); await openShift(page).click();
  await expect(page.getByText('Shift opened at Kuwadzana.', { exact: true })).toBeVisible();
  // The same request went out twice. The service refused the first before it wrote anything.
  expect(state.shiftPosts).toHaveLength(2); expect(state.shiftPosts[1]).toEqual(state.shiftPosts[0]); expect(state.refused).toBe(1);
  expect(state).toMatchObject({ prompts: 1, proofs: 1 });
  await expect(page.locator('.reauth-bar')).toHaveCount(0); expect(await savedOperations(page)).toEqual([]);
});

test('a cancelled look sends nothing, and Confirm then clears the way', async ({ page }) => {
  const phone = await device(page), state = await open(page);
  await turnOn(page); state.recent = false; await phone.may(false);
  await fillShift(page); await openShift(page).click();
  await expect(page.getByText(deviceBar, { exact: true })).toBeVisible();
  const confirm = page.getByRole('button', { name: 'Confirm', exact: true });
  await expect(confirm).toBeFocused(); await expect(usePassword(page)).toBeVisible(); await expect(page.getByText(codeBar)).toHaveCount(0);
  expect(state.shiftPosts).toHaveLength(1); expect(await savedOperations(page)).toEqual([]);
  await confirm.click(); await expect.poll(() => state.prompts).toBe(2); await expect(confirm).toBeEnabled(); await expect(page.getByText(notYet, { exact: true })).toBeVisible();
  await phone.may(true); await confirm.click();
  await expect(page.getByText(confirmed, { exact: true })).toBeFocused(); await expect(page.locator('.reauth-bar')).toHaveCount(0);
  expect(state.shiftPosts).toHaveLength(1);
  // The page was never left, so the amount and the tick are still there and the button works.
  await expect(page.getByRole('textbox', { name: /^Cash in your box now/ })).toHaveValue('5.00');
  await expect(page.getByRole('checkbox', { name: /^I have counted the cash/ })).toBeChecked(); await openShift(page).click();
  await expect(page.getByText('Shift opened at Kuwadzana.', { exact: true })).toBeVisible();
  await expect(page.getByText(confirmed)).toHaveCount(0); expect(state).toMatchObject({ prompts: 3, proofs: 1 });
});

test('pressing the button itself again after a cancelled look also works and removes the bar', async ({ page }) => {
  const phone = await device(page), state = await open(page);
  await turnOn(page); state.recent = false; await phone.may(false);
  await fillShift(page); await openShift(page).click(); await expect(page.getByText(deviceBar, { exact: true })).toBeVisible();
  await phone.may(true); await openShift(page).click();
  await expect(page.getByText('Shift opened at Kuwadzana.', { exact: true })).toBeVisible(); await expect(page.locator('.reauth-bar')).toHaveCount(0);
});

test('the bar stays behind with its step when another section opens', async ({ page }) => {
  const phone = await device(page), state = await open(page);
  await turnOn(page); state.recent = false; await phone.may(false);
  await fillShift(page); await openShift(page).click(); await expect(page.getByText(deviceBar, { exact: true })).toBeVisible();
  // A customer is waiting. The sale needs no proof, and nothing above it says otherwise.
  await openAgentSection(page, 'Sell'); await expect(page.locator('.reauth-bar')).toHaveCount(0);
  await page.getByRole('checkbox', { name: /^I have received/ }).check(); await page.getByRole('button', { name: 'Confirm cash and issue voucher', exact: true }).click();
  await expect.poll(() => state.saleKeys.length).toBe(1); await expect(page.locator('.reauth-bar')).toHaveCount(0);
  // The form waited with its answer, which no longer names a button that is gone.
  await openAgentSection(page, 'Cash shifts'); await expect(page.getByText('Nothing was sent yet.', { exact: false })).toHaveText(`Nothing was sent yet. ${pressAgain}`);
  await fillShift(page); await openShift(page).click(); await expect(page.getByText(deviceBar, { exact: true })).toBeVisible();
  await page.goBack(); await expect(page.locator('.reauth-bar')).toHaveCount(0);
});

test('a lost download of the device check is made up for by Confirm', async ({ page }) => {
  await device(page); const state = await open(page); await turnOn(page);
  let lost = 0;
  // Neither the early fetch nor the one for the shift gets through.
  await page.route(/staff-passkey/, route => lost < 2 ? (lost++, route.abort('connectionreset')) : route.fallback());
  Object.assign(state, { offer: false, recent: false }); await page.reload();
  await expect.poll(() => lost).toBe(1);
  await fillShift(page); await openShift(page).click();
  await expect(page.getByText(deviceBar, { exact: true })).toBeVisible(); await expect(page.getByText(codeBar)).toHaveCount(0);
  expect(lost).toBe(2); expect(state.prompts).toBe(0);
  await page.getByRole('button', { name: 'Confirm', exact: true }).click(); await expect(page.getByText(confirmed, { exact: true })).toBeVisible();
  await openShift(page).click(); await expect(page.getByText('Shift opened at Kuwadzana.', { exact: true })).toBeVisible();
  expect(state).toMatchObject({ prompts: 1, proofs: 1, removed: 0 });
});

test('the way with password and code asks for a fresh code and brings the form back', async ({ page, baseURL }) => {
  const phone = await device(page), signIn = await secureStaffPage(page, baseURL!), state = await open(page, { path: signIn.page, handle: signIn.handle });
  await turnOn(page); state.recent = false; await phone.may(false);
  await fillShift(page); await openShift(page).click(); await expect(page.getByText(deviceBar, { exact: true })).toBeVisible();
  await usePassword(page).click(); await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible();
  expect(signIn.starts).toEqual([{ reauthenticate: true }]);
  // The device did not confirm, so its key goes and the check is offered anew.
  await expect.poll(() => state.removed).toBe(1);
  state.recent = true; await page.goto(signIn.page); await expect(card(page)).toBeVisible();
  await expect(page.locator('.admin-page-head h3')).toHaveText('Cash shifts'); await expect(page.getByRole('textbox', { name: /^Cash in your box now/ })).toHaveValue('5.00');
  await page.getByRole('checkbox', { name: /^I have counted the cash/ }).check(); await openShift(page).click();
  await expect(page.getByText('Shift opened at Kuwadzana.', { exact: true })).toBeVisible(); expect(state).toMatchObject({ prompts: 1, setUps: 1 });
});

test('two requests that need a proof at the same time share one look', async ({ page }) => {
  await device(page); const state = await open(page, { as: admin });
  await turnOn(page); state.recent = false;
  const results = await page.evaluate(async () => {
    const { api } = await import('/src/api.ts' as string) as typeof import('../src/api');
    const save = () => api('/api/admin/sites', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(() => 'saved', () => 'refused');
    return Promise.all([save(), save()]);
  });
  expect(results).toEqual(['saved', 'saved']); expect(state).toMatchObject({ refused: 2, prompts: 1, proofs: 1 });
});

test('approving a person asks for the code at once, never for the device first', async ({ page }) => {
  await device(page); let posts = 0;
  const state = await open(page, { as: admin, handle: (route, path, method) => {
    if (path !== '/api/staff/administration') return false;
    if (method === 'POST') { posts++; return answer(route, { error: 'staff_code_required' }, 428); }
    return answer(route, { requests: [{ id: '1', email: 'someone@staff.invalid', revision: 1, kind: 'staff', status: 'pending' }] });
  } });
  await turnOn(page); await openAdminPage(page, 'Team');
  await page.getByRole('button', { name: 'Approve staff access' }).click();
  await expect(page.getByText(codeBar, { exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: 'Verify staff sign-in' })).toBeFocused();
  expect(posts).toBe(1); expect(state).toMatchObject({ prompts: 0, proofs: 0 });
  // An invitation needs the code as well. The address is still there afterwards.
  await page.getByLabel('Agent’s email').fill('new.agent@staff.invalid'); await page.getByRole('button', { name: 'Create invitation' }).click();
  await expect.poll(() => posts).toBe(2); await expect(page.getByRole('button', { name: 'Create invitation' })).toBeEnabled();
  await page.getByRole('button', { name: 'Verify staff sign-in' }).click(); await page.reload();
  await expect(page.locator('.admin-page-head h3')).toHaveText('Team'); await expect(page.getByLabel('Agent’s email')).toHaveValue('new.agent@staff.invalid');
  expect(state.prompts).toBe(0);
});

test('a list that needs the code says so in its own card, and nothing else is disturbed', async ({ page }) => {
  await device(page); let locked = true;
  const state = await open(page, { as: admin, handle: (route, path) => path !== '/api/staff/administration' ? false
    : locked ? answer(route, { error: 'staff_code_required' }, 428) : answer(route, { requests: [{ id: '1', email: 'someone@staff.invalid', revision: 1, kind: 'staff', status: 'pending' }] }) });
  await turnOn(page);
  const attention = page.getByRole('region', { name: 'Needs attention' });
  // Nobody knows whether anyone is waiting, so it is a quiet note and not something to do.
  await expect(attention.getByText('Nothing needs your attention right now.')).toBeVisible(); await expect(attention.getByRole('listitem')).toHaveCount(0);
  await expect(attention.getByText('Access requests are shown after your password and code.')).toBeVisible();
  await expect(attention.getByRole('button', { name: 'Show access requests' })).toBeVisible();
  await expect(attention.getByRole('alert')).toHaveCount(0); await expect(attention.getByRole('button', { name: 'Retry unavailable sections' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Site sales' }).getByText('Kuwadzana', { exact: true })).toBeVisible();
  await openAdminPage(page, 'Team');
  const requests = page.getByRole('region', { name: 'Staff invitations and requests' });
  await expect(requests.getByText(`${listNeedsCode}.`, { exact: true })).toBeVisible();
  await expect(requests.getByText('No access requests.')).toHaveCount(0); await expect(requests.getByRole('button', { name: 'Refresh access requests' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Team members' }).getByText('Tendai')).toBeVisible();
  await expect(page.locator('.reauth-bar')).toHaveCount(0); expect(state.prompts).toBe(0);
  await requests.getByRole('button', { name: 'Use password and code' }).click();
  // The sign-in cannot be reached here. The person is still signed in, so the workspace stays.
  await expect(page.getByText(cannotSignIn, { exact: true })).toBeFocused(); await expect(requests).toBeVisible();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('pasofi.staff-return') ?? '')).toContain('"tab":"people"');
  expect(state.removed).toBe(0);
  locked = false; await page.reload();
  await expect(requests.getByRole('button', { name: 'Approve staff access' })).toBeVisible(); await expect(page.getByText(listNeedsCode, { exact: false })).toHaveCount(0);
});

test('a normal day asks for exactly two looks: opening and closing the shift', async ({ page }) => {
  test.setTimeout(90_000);
  await device(page); const state = await open(page);
  await turnOn(page);
  // The next morning: still signed in, but the last proof is old.
  Object.assign(state, { offer: false, recent: false }); await page.reload();
  await fillShift(page); await openShift(page).click();
  await expect(page.getByText('Shift opened at Kuwadzana.', { exact: true })).toBeVisible(); expect(state.prompts).toBe(1);
  state.recent = false; await openAgentSection(page, 'Sell');
  const sell = page.getByRole('button', { name: 'Confirm cash and issue voucher', exact: true });
  for (let sale = 1; sale <= 20; sale++) {
    await page.getByRole('checkbox', { name: /^I have received/ }).check(); await sell.click();
    await expect.poll(() => state.saleKeys.length).toBe(sale); await expect(sell).toBeDisabled();
  }
  expect(new Set(state.saleKeys).size).toBe(20); expect(state.prompts).toBe(1);
  await openAgentSection(page, 'Cash shifts'); await page.getByRole('button', { name: 'Count and close' }).click();
  await page.getByRole('textbox', { name: 'Counted cash' }).fill('5.00');
  await page.getByRole('checkbox', { name: /^I have counted the cash/ }).check(); await page.getByRole('button', { name: 'Confirm counted cash and close' }).click();
  await expect(page.getByText('Shift closed. Your count is saved.', { exact: true })).toBeVisible();
  expect(state).toMatchObject({ prompts: 2, proofs: 2, setUps: 1 }); await expect(page.locator('.reauth-bar')).toHaveCount(0);
});

for (const [when, code, status, bar] of [
  ['this sign-in has no key', 'passkey_not_set_up', 409, codeBar], ['the service does not know the check yet', 'not_found', 404, codeBar],
  ['the service is not there', 'service_unavailable', 503, deviceBar], ['the person was blocked meanwhile', 'not_authenticated', 401, 'Your staff sign-in has ended or changed. Sign in again to continue where you were.'],
] as const) test(`when ${when}, one bar says how to go on`, async ({ page }) => {
  await device(page);
  const state = await open(page, { offer: false, recent: false, handle: (route, path) => path === '/api/staff/passkey/options' && answer(route, { error: code }, status) });
  await fillShift(page); await openShift(page).click();
  await expect(page.locator('.reauth-bar').getByText(bar, { exact: true })).toBeVisible(); await expect(page.locator('.reauth-bar')).toHaveCount(1);
  expect(state.shiftPosts).toHaveLength(1); expect(state.prompts).toBe(0); expect(await savedOperations(page)).toEqual([]);
});

test('no connection during the proof keeps the form and offers it again', async ({ page }) => {
  await device(page);
  await open(page, { offer: false, recent: false, handle: async (route, path) => { if (path !== '/api/staff/passkey/options') return false; await route.abort('internetdisconnected'); return true; } });
  await fillShift(page); await openShift(page).click();
  await expect(page.getByText(deviceBar, { exact: true })).toBeVisible();
});

test('a proof the service does not count leads to password and code instead of a second look', async ({ page }) => {
  await device(page); const state = await open(page, { handle: (route, path, method) => path === '/api/staff/cash-shifts' && method === 'POST' && answer(route, { error: 'staff_mfa_required' }, 428) });
  await turnOn(page); await fillShift(page); await openShift(page).click();
  await expect(page.getByText(codeBar, { exact: true })).toBeVisible(); expect(state.prompts).toBe(1);
});

test('the offer holds Not now until the next sign-in with password and code', async ({ page, baseURL }) => {
  await device(page); const signIn = await secureStaffPage(page, baseURL!), state = await open(page, { path: signIn.page, handle: signIn.handle });
  await expect(card(page)).toContainText('From now on, confirm with Face ID, your fingerprint or your screen lock instead of your password and code. Turn this on only if nobody else unlocks this device.');
  await card(page).getByRole('button', { name: 'Not now' }).click(); await expect(card(page)).toHaveCount(0);
  await page.reload(); await expect(page.locator('#agent-nav')).toBeAttached(); await page.waitForLoadState('networkidle'); await expect(card(page)).toHaveCount(0);
  state.recent = false; await fillShift(page); await openShift(page).click(); await page.getByRole('button', { name: 'Verify staff sign-in' }).click();
  await expect(page.getByRole('heading', { name: 'Synthetic sign-in' })).toBeVisible();
  state.recent = true; await page.goto(signIn.page); await expect(card(page)).toBeVisible(); expect(state).toMatchObject({ prompts: 0, setUps: 0 });
});

test('without a fresh code nothing is offered, and the check is fetched ahead for a weak connection', async ({ page }) => {
  await device(page); const state = await open(page, { offer: false });
  await expect(page.locator('#agent-nav')).toBeAttached(); await page.waitForLoadState('networkidle');
  await expect(card(page)).toHaveCount(0); expect(state.modules).toBeGreaterThan(0);
});

test('a device without a face, a finger or a screen lock goes on with password and code', async ({ page }) => {
  const state = await open(page);
  await expect(page.locator('#agent-nav')).toBeAttached(); await page.waitForLoadState('networkidle');
  await expect(card(page)).toHaveCount(0); await expect.poll(() => state.modules).toBeGreaterThan(0);
  state.recent = false; await fillShift(page); await openShift(page).click();
  await expect(page.getByText(codeBar, { exact: true })).toBeVisible(); expect(state.prompts).toBe(0);
});

test('an old browser downloads nothing extra and keeps the way with password and code', async ({ page }) => {
  await page.addInitScript(() => { delete (window as { PublicKeyCredential?: unknown }).PublicKeyCredential; });
  const state = await open(page);
  await expect(page.locator('#agent-nav')).toBeAttached(); state.recent = false;
  await fillShift(page); await openShift(page).click();
  await expect(page.getByText(codeBar, { exact: true })).toBeVisible(); await expect(card(page)).toHaveCount(0); expect(state.modules).toBe(0);
});

test('the offer waits while a customer’s cash code waits', async ({ page }) => {
  await device(page); const state = await open(page, { path: '/admin#cash?code=ABCDE23456' });
  await expect(page.locator('#agent-nav')).toBeAttached(); await page.waitForLoadState('networkidle');
  await expect(page.getByLabel(/^Or type the code from/)).toHaveValue(/ABCDE.?23456/);
  await expect(card(page)).toHaveCount(0); expect(state.setUps).toBe(0);
  await page.goto('/'); await page.goto('/admin'); await expect(card(page)).toBeVisible();
  // Scanned with the phone's own camera while the offer is open.
  await page.evaluate(() => window.dispatchEvent(new Event('pasofi:cash-code-scanned'))); await expect(card(page)).toHaveCount(0);
});

test('a set-up that was cancelled changes nothing', async ({ page }) => {
  const phone = await device(page); await phone.may(false); const state = await open(page);
  await card(page).getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(page.getByText('That was not turned on. You can go on with your password and code.', { exact: true })).toBeFocused(); await expect(card(page)).toHaveCount(0);
  expect(state.setUps).toBe(0);
  await openAgentSection(page, 'Cash shifts'); await expect(page.getByText('That was not turned on.', { exact: false })).toHaveCount(0);
});

test('a set-up after the code has become old asks for the code again', async ({ page }) => {
  await device(page); const state = await open(page); await expect(card(page)).toBeVisible();
  state.recent = false; await card(page).getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(page.getByText(codeBar, { exact: true })).toBeVisible(); await expect(card(page)).toHaveCount(0); await expect(page.getByText('That was not turned on.', { exact: false })).toHaveCount(0);
});

test('customers never see the offer and never download it', async ({ page }) => {
  await device(page); const state = await open(page, { path: '/' });
  for (const name of ['Bundles', 'History', 'Account', 'Home']) await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name, exact: true }).click();
  await page.waitForLoadState('networkidle'); await expect(card(page)).toHaveCount(0); expect(state.modules).toBe(0);
});

test('the hotspot page is built without the device check', async () => {
  test.setTimeout(90_000);
  const previous = process.env.VITE_PASOFI_HOTSPOT_PORTAL, reached: Record<string, boolean> = {};
  try {
    for (const portal of ['0', '1']) {
      process.env.VITE_PASOFI_HOTSPOT_PORTAL = portal;
      const { output } = await build({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', build: { write: false } }) as Rollup.RollupOutput;
      const chunks = output.filter(file => file.type === 'chunk'), first = chunks.find(chunk => chunk.isEntry)!;
      reached[portal] = first.dynamicImports.some(name => name.includes('staff-passkey'));
      expect(chunks.filter(chunk => !chunk.name.includes('staff-passkey')).some(chunk => Object.keys(chunk.modules).some(id => id.includes('simplewebauthn')))).toBe(false);
    }
  } finally { if (previous === undefined) delete process.env.VITE_PASOFI_HOTSPOT_PORTAL; else process.env.VITE_PASOFI_HOTSPOT_PORTAL = previous; }
  expect(reached).toEqual({ 0: true, 1: false });
});

test('an administrator can end their own lost phone, and nothing else on their own row', async ({ page }) => {
  await device(page); const sent: unknown[] = [];
  const state = await open(page, { as: admin, handle: (route, path) => {
    if (path !== `/api/staff/users/${admin.staffId}/revoke-sessions`) return false;
    if (!state.recent) return answer(route, { error: 'staff_mfa_required' }, 428);
    sent.push(route.request().postDataJSON()); state.signedIn = false; return answer(route, { ...admin, version: 2 });
  } });
  await turnOn(page); state.recent = false; await openAdminPage(page, 'Team');
  await page.getByRole('row').filter({ hasText: 'Tendai' }).getByRole('button', { name: 'Review access' }).click();
  const decision = page.getByRole('combobox', { name: 'Decision' });
  await expect(decision.getByRole('option')).toHaveText(['Approve or update access', 'Reject application', 'Disable access', 'Sign out on all devices (lost phone)']);
  await page.getByRole('row').filter({ hasText: 'Owner' }).getByRole('button', { name: 'Your account' }).click();
  await expect(decision.getByRole('option')).toHaveText(['Sign out on all devices']); await expect(decision).toHaveValue('revoke_sessions');
  await page.getByRole('textbox', { name: 'Reason', exact: true }).fill('Phone lost on the bus'); await page.getByRole('button', { name: 'Save staff decision' }).click();
  await expect(page.getByText('Saved. You are signed out on all devices, this one too.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in again' })).toBeVisible();
  expect(sent).toEqual([{ expectedVersion: 1, reason: 'Phone lost on the bus' }]); expect(state.prompts).toBe(1);
});

async function fits(page: Page, width: number, file: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const button of await page.locator('.quiet-bar button, .reauth-bar button').all()) { const box = (await button.boundingBox())!; expect(box.height).toBeGreaterThanOrEqual(44); expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width); }
  await page.screenshot({ path: file });
}
for (const width of [320, 390, 820, 1280]) test(`the offer and the bar fit a page ${width} pixels wide`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 }); const phone = await device(page), state = await open(page);
  const picture = (name: string) => fits(page, width, info.outputPath(`${name}-${width}.png`));
  await expect(card(page)).toBeVisible(); await expect(page.getByRole('button', { name: 'Scan voucher or customer’s code' })).toBeVisible(); await picture('card');
  await turnOn(page); await picture('turned-on'); state.recent = false; await phone.may(false);
  await fillShift(page); await openShift(page).click(); await expect(page.getByText(deviceBar, { exact: true })).toBeVisible(); await picture('bar');
  await phone.may(true); await page.getByRole('button', { name: 'Confirm', exact: true }).click(); await expect(page.getByText(confirmed, { exact: true })).toBeVisible(); await picture('confirmed');
  await page.evaluate(() => window.dispatchEvent(new Event('pasofi:staff-mfa-required'))); await expect(page.getByText(codeBar, { exact: true })).toBeVisible(); await picture('code-bar');
});

for (const width of [320, 390, 820, 1280]) test(`the hint for access requests and the own row fit a page ${width} pixels wide`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await open(page, { as: admin, offer: false, handle: (route, path) => path === '/api/staff/administration' && answer(route, { error: 'staff_code_required' }, 428) });
  const note = page.getByRole('button', { name: 'Show access requests' }); await expect(note).toBeVisible(); await note.scrollIntoViewIfNeeded(); await fits(page, width, info.outputPath(`overview-${width}.png`));
  await openAdminPage(page, 'Team');
  const hint = page.getByText(`${listNeedsCode}.`, { exact: true }); await hint.scrollIntoViewIfNeeded(); await fits(page, width, info.outputPath(`requests-${width}.png`));
  await page.getByRole('row').filter({ hasText: 'Owner' }).getByRole('button', { name: 'Your account' }).click();
  await page.getByRole('button', { name: 'Save staff decision' }).scrollIntoViewIfNeeded(); await fits(page, width, info.outputPath(`own-row-${width}.png`));
});

test('after confirming, the form no longer sends anybody to a button that is gone', async ({ page }) => {
  const phone = await device(page), state = await open(page);
  await turnOn(page); state.recent = false; await phone.may(false);
  await fillShift(page); await openShift(page).click();
  const answered = page.getByText('Nothing was sent yet.', { exact: false });
  await expect(answered).toHaveText('Nothing was sent yet. Confirm it’s you at the top of this page, then press the button again.');
  await phone.may(true); await page.getByRole('button', { name: 'Confirm', exact: true }).click(); await expect(page.getByText(confirmed, { exact: true })).toBeVisible();
  await expect(answered).toHaveText('Nothing was sent yet. Press the button again.');
  // A later stop asks for the whole way again.
  state.recent = false; await phone.may(false); await openShift(page).click();
  await expect(answered).toHaveText('Nothing was sent yet. Confirm it’s you at the top of this page, then press the button again.');
});

const batch = { id: '22222222-2222-4222-8222-222222222222', label: '7K3Q', bundleId: product.id, agentId: null, quantity: 10, reason: 'Cards for the market', createdAt: now, createdBy: admin.staffId, priceMinor: 100, currency: 'USD',
  validitySeconds: 604800, byteLimit: product.byte_limit, allowanceType: 'metered', published: true, counts: { printed: 10, sold: 0, void: 0 } };
const printer = { id: '33333333-3333-4333-8333-333333333333', siteId: site.id, name: 'Counter printer', transport: 'epson_epos', address: '192.0.2.20', paperWidth: 58, copies: 1, autoPrint: false, isDefault: true, enabled: true, lastSeenAt: null, deviceStatus: null, deviceStatusAt: null };
const payment = { id: '44444444-4444-4444-8444-444444444444', orderId: '55555555-5555-4555-8555-555555555555', state: 'confirmed', code: 'PP261226.1327.P50037', submission: 1, submittedAt: now, amountMinor: 100, currency: 'USD', number: '0770000000', name: 'PasoFi Example', bundleId: product.id,
  byteLimit: product.byte_limit, validitySeconds: 604800, allowanceType: 'metered', siteName: site.name, codeUsed: false, sameCodeWaiting: 0, reason: null, receivedMinor: 100, checkedAt: now, checkedByYou: true, checkedBy: admin.staffId, reversalKind: null, reversalNote: null, reversedAt: null, bundleAdded: true };
const why = 'Agreed with the owner', press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
const reasonIn = (page: Page, form: string) => page.locator('form').filter({ has: page.getByRole('button', { name: form, exact: true }) }).getByRole('textbox', { name: 'Reason', exact: true }).fill(why);
/** The administrator’s steps behind the sign-in check: where they are, what they need, and their button. */
const stopped: { step: string; section: string; button: string; fill?: (page: Page) => Promise<unknown>; saved?: boolean }[] = [
  { step: 'a decision about a person', section: 'Team', button: 'Save staff decision', fill: async page => { await page.getByRole('row').filter({ hasText: 'Tendai' }).getByRole('button', { name: 'Review access' }).click(); await reasonIn(page, 'Save staff decision'); } },
  { step: 'a new site', section: 'Sites', button: 'Create site', fill: page => page.getByLabel('Site name').fill('Goromonzi') },
  { step: 'a draft bundle', section: 'Bundles', button: 'Save draft bundle', fill: async page => {
    await page.getByLabel('Unique version ID').fill('week-v3'); await page.getByLabel('Price', { exact: true }).fill('1.00'); await page.getByLabel('Data allowance in GB').fill('5'); await page.getByLabel('Validity in days').fill('7'); await reasonIn(page, 'Save draft bundle'); } },
  { step: 'a bundle going off sale', section: 'Bundles', button: 'Unpublish bundle', fill: async page => { await press(page, `Unpublish ${product.id}`); await page.getByLabel('Publication reason').fill(why); } },
  { step: 'printing the unsold cards', section: 'Voucher cards', button: 'Print unsold cards' },
  { step: 'cancelling the unsold cards', section: 'Voucher cards', button: 'Cancel 10 unsold cards', fill: async page => { await press(page, 'Cancel unsold cards'); await reasonIn(page, 'Cancel 10 unsold cards'); } },
  // These two say only the next step: an earlier try may still be without an answer.
  { step: 'a print worker', section: 'Printers', button: 'Create worker credential', saved: true, fill: async page => { await press(page, 'Set up print worker'); } },
  { step: 'a reversed EcoCash payment', section: 'EcoCash payments', button: 'Reverse payment', saved: true, fill: async page => {
    await press(page, 'Checked'); await press(page, 'Reverse'); await page.getByRole('radio', { name: /^It was confirmed by mistake/ }).check(); await page.getByLabel(/^Note/).fill(why); } },
];
for (const { step, section, button, fill, saved } of stopped) test(`the answer beside ${step} names Confirm only while it is there`, async ({ page }) => {
  let stops = 0, done = 0;
  const phone = await device(page), state = await open(page, { as: admin, handle: (route, path, method) => {
    if (path === '/api/capabilities') return answer(route, { ...capabilities, voucherCardPrinting: true, receiptPrinting: true, ecocashManualReview: true });
    if (path === '/api/admin/voucher-cards/batches') return answer(route, { batches: [batch], nextCursor: null });
    if (method === 'GET' && path === '/api/staff/printers') return answer(route, { printers: [printer] });
    if (method === 'GET' && path === '/api/staff/ecocash-payments') return answer(route, { open: true, simulation: false, hours: null, waitingCount: 0, payments: [payment], nextCursor: null });
    if (path.startsWith('/api/staff/passkey') || (method === 'GET' && !path.endsWith('/sheet'))) return false;
    if (!state.recent) { stops++; return answer(route, { error: 'staff_mfa_required' }, 428); }
    done++; return answer(route, {});
  } });
  await turnOn(page); state.recent = false; await phone.may(false);
  await openAdminPage(page, section); await fill?.(page);
  const send = page.getByRole('button', { name: button, exact: true }), told = page.locator('.admin-panel').getByText(/(?:^|[.] )(?:Confirm it’s you at the top|Press the button again)/), lead = saved ? '' : 'Nothing was sent yet. ';
  await send.click(); await expect(told).toHaveText(lead + confirmFirst); await expect(page.getByText(deviceBar, { exact: true })).toBeVisible();
  // Checking the own access puts the question away as well, and the next press brings it back.
  await press(page, 'Refresh staff access'); await expect(page.locator('.reauth-bar')).toHaveCount(0); await expect(told).toHaveText(lead + pressAgain);
  if (section === 'Printers') await press(page, 'Set up print worker');
  await send.click(); await expect(told).toHaveText(lead + confirmFirst); await expect(page.getByText(deviceBar, { exact: true })).toBeVisible();
  await phone.may(true); await press(page, 'Confirm'); await expect(page.getByText(confirmed, { exact: true })).toBeVisible(); await expect(told).toHaveText(lead + pressAgain);
  expect({ stops, done }).toEqual({ stops: 2, done: 0 });
  if (section === 'Printers') await press(page, 'Set up print worker');
  await send.click(); await expect.poll(() => done).toBe(1); expect(stops).toBe(2);
});

test('a repeated step without an answer also names Confirm only while it is there', async ({ page }) => {
  let tries = 0; const phone = await device(page), state = await open(page, { handle: async (route, path, method) => { if (path !== '/api/staff/cash-shifts' || method !== 'POST' || ++tries > 1) return false; await route.abort('connectionreset'); return true; } });
  await turnOn(page); await fillShift(page); await openShift(page).click(); const again = page.getByRole('button', { name: 'Send it again', exact: true }); await expect(again).toBeVisible();
  // Whether the first try was written is not known, so nothing is said about it.
  state.recent = false; await phone.may(false); await again.click(); await expect(page.getByText(confirmFirst, { exact: true })).toBeVisible();
  await phone.may(true); await press(page, 'Confirm'); await expect(page.getByText(pressAgain, { exact: true })).toBeVisible(); await expect(page.getByText(confirmFirst)).toHaveCount(0);
  await again.click(); await expect(page.getByText('Shift opened at Kuwadzana.', { exact: true })).toBeVisible(); expect(new Set(state.shiftPosts.map(post => post.key)).size).toBe(1);
});
