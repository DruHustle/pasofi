import { test as base, expect, type Locator, type Page } from '@playwright/test';
import jsQR from 'jsqr';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { usageEntitlementId, usageSnapshot } from './usage-fixture';
import { voucherField } from './voucher-field';

// What the installed app keeps, asks again and gives up after an interruption.
// Only the Capacitor boundary is synthetic. Like the native transport, it stops
// other requests while the session changes.
const apiOrigin = 'https://api.pamofi.test';
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff', attemptId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Synthetic location' };
type Sent = { path: string; method: string; data?: string; idempotencyKey?: string };
/** `opens`: the answer of a voucher code that brought another guest back. */
type Reply = { status: number; data: unknown; opens?: boolean };
const reply = (data: unknown, status = 200): Reply => ({ status, data });
const capabilities = { demo: false, paymentMode: 'production', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true,
  staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: true, nativeCustomerApiVersion: 1 };
const products = [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }, { id: 'plus', price_minor: 300, currency: 'USD', byte_limit: '9000000000', validity_seconds: 604800 }];
const card = { enabled: true, methods: [{ code: 'STRIPE_CARD', name: 'Card', currency: 'USD', minMinor: 100, maxMinor: 50000 }] };
const inFuture = (ms: number) => new Date(Date.now() + ms).toISOString();
const order = { id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800, status: 'awaiting_payment', purchase_mode: 'checkout', created_at: inFuture(-60_000), quote_expires_at: inFuture(900_000) };
const statusOf = (attempts: { state: string; failureCode?: string | null }[], more: Record<string, unknown> = {}) =>
  ({ order, attempts: attempts.map(attempt => ({ id: attemptId, provider: 'STRIPE_CARD', ...attempt })), entitlementId: null, entitlementRevokedAt: null, fulfillmentState: 'unconfirmed', safeToRequote: false, simulation: false, ...more });

const test = base.extend<{}, { appURL: string }>({
  appURL: [async ({}, use) => {
    const port = await new Promise<number>((resolve, reject) => {
      const socket = createServer(); socket.once('error', reject);
      socket.listen(0, '127.0.0.1', () => { const { port } = socket.address() as { port: number }; socket.close(error => error ? reject(error) : resolve(port)); });
    });
    const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      { cwd: fileURLToPath(new URL('../', import.meta.url)), env: { ...process.env, VITE_PAMOFI_API_BASE_URL: apiOrigin }, stdio: 'ignore' });
    const origin = `http://127.0.0.1:${port}`;
    try {
      await expect.poll(() => fetch(origin).then(response => response.ok, () => false), { timeout: 20_000 }).toBe(true);
      await use(origin);
    } finally { server.kill('SIGTERM'); await new Promise(resolve => server.exitCode !== null || server.signalCode ? resolve(null) : server.once('exit', resolve)); }
  }, { scope: 'worker' }],
});

function account({ path, method }: Sent): Reply {
  if (path === '/api/capabilities') return reply(capabilities);
  if (path === '/api/bundles') return reply({ products });
  if (path === '/api/session') return reply({ customerId, guest: false, email: 'customer@example.test' });
  if (path === '/api/recovery/status') return reply({ customerId, configured: true });
  if (path.startsWith('/api/usage?view=activity')) return reply(accountActivity(customerId));
  if (path.startsWith('/api/usage')) return reply(usageSnapshot('1000000000'));
  if (/^\/api\/(v2\/)?access/.test(path)) return reply({ customerId, entitlements: [], hasMore: false, nextOffset: null });
  if (path === '/api/sites') return reply({ sites: [site], purchaseContext: purchaseContext([site]) });
  if (path === '/api/network/session') return reply({ customerId, session: null, purchaseContext: purchaseContext([site]) });
  if (path === '/api/network/sites') return reply({ accessPoints: [] });
  if (path.startsWith('/api/payments/methods')) return reply(card);
  if (path === '/api/orders' && method === 'GET') return reply({ customerId, orders: [] });
  if (path === '/api/help/chat/availability') return reply({ version: 1, available: false });
  return reply({ error: 'not_found' }, 404);
}
type Options = { platform?: 'ios' | 'android'; launchUrl?: string; routerSheet?: boolean; nearby?: boolean | 'silent' | 'broken'; hotspot?: string };
async function nativeApp(page: Page, respond: (request: Sent) => Reply | null | Promise<Reply | null> = () => null, { platform = 'android', launchUrl, routerSheet = false, nearby, hotspot }: Options = {}) {
  const requests: Sent[] = [];
  await page.exposeFunction('__request', async (input: Sent) => { requests.push(input); return await respond(input) ?? account(input); });
  await page.addInitScript(({ platform, apiOrigin, launchUrl, routerSheet, nearby, hotspot }) => {
    const runtime = window as any, promise = (name: string) => ({ name, rtype: 'promise' });
    const active = new Set<(reason: string) => void>(); let changing = false, listener = 0;
    const failure = (code: string) => Object.assign(new Error(code), { code });
    runtime.CapacitorCustomPlatform = { name: platform };
    runtime.Capacitor = {
      PluginHeaders: [
        { name: 'PasoFiCustomerApi', methods: ['availability', 'request', 'cancel'].map(promise) },
        { name: 'App', methods: [{ name: 'addListener', rtype: 'callback' }, promise('removeListener'), promise('minimizeApp'), promise('getLaunchUrl')] },
        ...(routerSheet ? [{ name: 'PasoFiRouterLogin', methods: [promise('signIn')] }] : []),
        { name: 'Clipboard', methods: [promise('write')] },
        ...(nearby === undefined ? [] : [{ name: 'PasoFiHotspot', methods: [promise('nearby')] }]),
        { name: 'Browser', methods: [{ name: 'addListener', rtype: 'callback' }, promise('removeListener'), promise('open')] },
      ],
      nativeCallback: (_plugin: string, _method: string, options: { eventName?: string } | undefined, callback: () => void) => { if (options?.eventName === 'backButton') runtime.pressBack = callback; if (options?.eventName === 'browserFinished') runtime.closeBrowser = callback; return String(++listener); },
      nativePromise: async (plugin: string, method: string, input: Record<string, any>) => {
        if (plugin === 'App') return method === 'getLaunchUrl' && launchUrl ? { url: launchUrl } : undefined;
        if (plugin === 'PasoFiHotspot') { runtime.askedNearby = (runtime.askedNearby ?? 0) + 1; if (nearby === 'silent') return new Promise(() => {}); if (nearby === 'broken') throw failure('unavailable'); return { nearby: nearby && await runtime.__nearby?.() !== false, ...(hotspot && { nas: hotspot }) }; }
        if (plugin === 'Clipboard') { runtime.copied = input.string; return undefined; }
        if (plugin === 'Browser' && method !== 'open') return undefined;
        if (plugin === 'Browser') { (runtime.browserPages ??= []).push(input.url); if (runtime.browserFails) throw failure('unavailable'); return undefined; }
        if (plugin === 'PasoFiRouterLogin') { (runtime.sheets ??= []).push(input.username); if (runtime.sheetFails) throw failure('not_opened'); return { loaded: true }; }
        if (method === 'availability') return { requestId: input.requestId, configured: true, origin: apiOrigin, protocol: 1 };
        if (method === 'cancel') return { requestId: input.requestId };
        if (changing) throw failure('session_changed');
        const identity = input.path === '/api/session' && input.method !== 'GET';
        if (identity) { changing = true; for (const stop of [...active]) stop('session_changed'); }
        let stop!: (reason: string) => void;
        const stopped = new Promise<never>((_resolve, reject) => { stop = reason => reject(failure(reason)); });
        active.add(stop);
        try {
          const { opens, ...answer } = await Promise.race([stopped, runtime.__request({ path: input.path, method: input.method, data: input.data, idempotencyKey: input.idempotencyKey })]);
          if (opens) for (const other of [...active]) if (other !== stop) other('request_failed');
          return { requestId: input.requestId, contentType: 'application/json', ...answer };
        } finally { active.delete(stop); if (identity) changing = false; }
      },
    };
  }, { platform, apiOrigin, launchUrl, routerSheet, nearby, hotspot });
  return requests;
}
const navigation = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' });
const openAccount = async (page: Page) => navigation(page).getByRole('button', { name: 'Account', exact: true }).click();
/** Home's own button; the card about a waiting bundle has one of the same name. */
const homeTask = (page: Page, task: string) => page.getByRole('region', { name: 'Quick actions', exact: true }).getByRole('button', { name: task, exact: true });
async function openCheckout(page: Page, appURL: string) {
  await page.goto(appURL);
  await navigation(page).getByRole('button', { name: 'Bundles', exact: true }).click();
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await page.getByRole('navigation', { name: 'Payment options' }).getByRole('button', { name: 'Online payment', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Checkout', exact: true })).toBeVisible();
}
const pay = (page: Page) => page.getByRole('button', { name: /^Continue to pay/ });
/** The system closed the app: tab storage is gone, private native and local storage are not. */
async function closedBySystem(page: Page) { await page.evaluate(() => sessionStorage.clear()); await page.reload(); }
const saved = (page: Page, suffix: string) => page.evaluate(suffix => Object.keys(sessionStorage).filter(key => key.endsWith(suffix)).length, suffix);
const sent = (requests: Sent[], method: string, path: string) => requests.filter(request => request.method === method && request.path === path);

test('a guest session is extended once a day and confirmed before anything else is read', async ({ page, appURL }) => {
  const requests = await nativeApp(page, async ({ path, method }) => {
    if (path === '/api/session' && method === 'POST') await new Promise(resolve => setTimeout(resolve, 400));
    return path === '/api/session' ? reply({ customerId, guest: true }) : null;
  });
  await openCheckout(page, appURL);
  await expect(pay(page)).toBeEnabled();
  // Purchase options wait for the renewal instead of failing with it.
  await expect(page.getByText('Purchase options could not be loaded', { exact: false })).toHaveCount(0);
  expect(sent(requests, 'POST', '/api/session')).toHaveLength(1);
  expect(sent(requests, 'POST', '/api/session')[0].idempotencyKey).toBeUndefined();
  const at = requests.findIndex(request => request.method === 'POST');
  expect(requests[at + 1]).toMatchObject({ method: 'GET', path: '/api/session' });
  expect(requests.slice(0, at).some(request => /^\/api\/(usage|access|orders)/.test(request.path))).toBe(false);
  await page.reload(); await openAccount(page);
  await expect(page.getByText('If you bought something in this app, sign up to keep it.', { exact: true })).toBeVisible();
  expect(sent(requests, 'POST', '/api/session')).toHaveLength(1);
});
test('a signed-in customer is never sent the guest renewal', async ({ page, appURL }) => {
  const requests = await nativeApp(page);
  await page.goto(appURL); await openAccount(page);
  await expect(page.getByText('Signed in', { exact: true })).toBeVisible();
  expect(sent(requests, 'POST', '/api/session')).toHaveLength(0);
});
test('a failed guest renewal leaves the account open', async ({ page, appURL }) => {
  const requests = await nativeApp(page, ({ path, method }) => path !== '/api/session' ? null : method === 'POST' ? reply({ error: 'unavailable' }, 503) : reply({ customerId, guest: true }));
  await page.goto(appURL); await openAccount(page);
  await expect(page.getByText('If you bought something in this app, sign up to keep it.', { exact: true })).toBeVisible();
  expect(sent(requests, 'POST', '/api/session')).toHaveLength(1);
});
test('a renewal that returns another customer never shows the earlier account', async ({ page, appURL }) => {
  let renewed = false;
  await nativeApp(page, ({ path, method }) => {
    if (path !== '/api/session') return null;
    if (method === 'POST') renewed = true;
    return reply({ customerId: renewed ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : customerId, guest: true });
  });
  await page.goto(appURL); await openAccount(page);
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
  await expect(page.getByText('If you bought something in this app, sign up to keep it.', { exact: true })).toHaveCount(0);
});

const signInReturn = 'com.onesa.pasofi.identity://login/callback?code=used&state=fixture-state';
const signInFailed = (page: Page) => page.getByText('Sign-in could not finish. Please try again.', { exact: false });
const signInAvailability = (path: string) => path === '/api/onesa/availability' ? reply({ native: { issuer: 'https://id.pasofi.test/', audience: apiOrigin, ios: 'pasofi_apple_test_client', android: 'pasofi_android_test_client' } }) : null;
test('the address that opened the app is handled once', async ({ page, appURL }) => {
  const requests = await nativeApp(page, ({ path }) => signInAvailability(path), { launchUrl: signInReturn });
  await page.goto(appURL); await openAccount(page);
  await expect(signInFailed(page)).toBeVisible();
  const checks = sent(requests, 'GET', '/api/onesa/availability').length;
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
  await openAccount(page);
  await expect(page.getByText('Signed in', { exact: true })).toBeVisible();
  await expect(signInFailed(page)).toHaveCount(0);
  // Reopened from the recent apps, the system repeats the same address.
  await closedBySystem(page); await openAccount(page);
  await expect(page.getByText('Signed in', { exact: true })).toBeVisible();
  await expect(signInFailed(page)).toHaveCount(0);
  expect(sent(requests, 'GET', '/api/onesa/availability')).toHaveLength(checks);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('code=used');
});
test('a waiting sign-in can use the same return again after a failed service check', async ({ page, appURL }) => {
  const requests = await nativeApp(page, ({ path }) => path === '/api/onesa/availability' ? reply({ error: 'unavailable' }, 503) : null, { launchUrl: signInReturn });
  await page.addInitScript(() => sessionStorage.setItem('pasofi-native-oidc-v1', JSON.stringify({ state: 'fixture-state', created: Date.now(), destination: 'access' })));
  const checks = () => sent(requests, 'GET', '/api/onesa/availability').length;
  await page.goto(appURL);
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect.poll(checks).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => localStorage.getItem('pasofi-native-return-handled'))).toBeNull();
  const before = checks();
  await page.reload();
  await expect.poll(checks).toBeGreaterThan(before);
});

test('a payment left open when the app was closed is settled before a new checkout', async ({ page, appURL }) => {
  let cancelled = false; const second = { ...order, id: '99999999-9999-4999-8999-999999999999' };
  const requests = await nativeApp(page, ({ path, method }) => {
    if (path === '/api/orders' && method === 'GET') return reply({ customerId, orders: [order] });
    if (path === `/api/orders/${orderId}/status`) return reply(statusOf([{ state: cancelled ? 'failed' : 'pending', failureCode: null }], { safeToRequote: cancelled }));
    if (path === `/api/orders/${orderId}/expire-unused`) { cancelled = true; return reply({ orderId, state: 'expired_unused', safeToRequote: true, replayed: false }); }
    if (path === '/api/orders' && method === 'POST') return reply({ order: second }, 201);
    if (path === `/api/orders/${second.id}/checkout`) return reply({ attemptId, state: 'unknown', redirectUrl: null, simulation: false });
    if (path === `/api/orders/${second.id}/status`) return reply({ ...statusOf([{ state: 'unknown' }]), order: second });
    return null;
  });
  await page.goto(appURL);
  await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByText('Order ffffffff', { exact: true })).toBeVisible();
  await expect(page.getByText('Your earlier payment is still open.', { exact: false })).toBeVisible();
  // Its original request is gone, so continuing could only create a second order.
  await expect(page.getByRole('button', { name: 'Continue saved checkout' })).toHaveCount(0);
  await expect(pay(page)).toHaveCount(0);
  await page.locator('form.form-grid').first().evaluate(form => (form as HTMLFormElement).requestSubmit());
  expect(sent(requests, 'POST', '/api/orders')).toHaveLength(0);
  await page.getByRole('button', { name: 'Cancel this unpaid checkout' }).click();
  await expect(page.getByText('Your unpaid checkout was cancelled.', { exact: false })).toBeVisible();
  await openCheckout(page, appURL); await pay(page).click();
  await expect(page.getByText('Order 99999999', { exact: true })).toBeVisible();
  expect(sent(requests, 'POST', '/api/orders')).toHaveLength(1);
});
test('a new checkout waits until earlier payments could be checked', async ({ page, appURL }) => {
  let unavailable = true;
  const requests = await nativeApp(page, ({ path, method }) => {
    if (path === '/api/orders' && method === 'GET') return unavailable ? reply({ error: 'unavailable' }, 503) : reply({ customerId, orders: [
      { ...order, id: '11111111-1111-4111-8111-111111111111', created_at: inFuture(-30_000) }, { ...order, id: '22222222-2222-4222-8222-222222222222' }] });
    // Never started, and already failed: neither can still take a payment.
    if (path === '/api/orders/11111111-1111-4111-8111-111111111111/status') return reply({ ...statusOf([]), order: { ...order, id: '11111111-1111-4111-8111-111111111111' } });
    if (path === '/api/orders/22222222-2222-4222-8222-222222222222/status') return reply({ ...statusOf([{ state: 'failed', failureCode: 'card_declined' }]), order: { ...order, id: '22222222-2222-4222-8222-222222222222' } });
    if (path === '/api/orders' && method === 'POST') return reply({ order }, 201);
    if (path === `/api/orders/${orderId}/checkout`) return reply({ attemptId, state: 'unknown', redirectUrl: null, simulation: false });
    if (path === `/api/orders/${orderId}/status`) return reply(statusOf([{ state: 'unknown' }]));
    return null;
  });
  await openCheckout(page, appURL); await pay(page).click();
  await expect(page.getByText('PasoFi could not check for an earlier payment, so this checkout was not started. Nothing was charged. Try again.', { exact: true })).toBeVisible();
  expect(sent(requests, 'POST', '/api/orders')).toHaveLength(0);
  expect(await saved(page, ':purchase-details')).toBe(0);
  unavailable = false; await pay(page).click();
  await expect(page.getByText('Order ffffffff', { exact: true })).toBeVisible();
  expect(sent(requests, 'POST', '/api/orders')).toHaveLength(1);
});

const pairing = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', code: 'ABCD-EFGH-JK', expiresAt: inFuture(300_000), status: 'pending', quote: null };
async function openCash(page: Page, appURL: string) {
  await page.goto(appURL);
  await navigation(page).getByRole('button', { name: 'Bundles', exact: true }).click();
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Buy with an agent', exact: true })).toBeVisible();
}
test('a waiting cash code comes back after the app was closed without being stored', async ({ page, appURL }) => {
  let cancelled = false;
  const requests = await nativeApp(page, ({ path }) => path === '/api/receipt-pairings' ? reply({ pairing })
    : path === `/api/receipt-pairings/${pairing.id}/cancel` ? (cancelled = true, reply({ cancelled: true })) : path === `/api/receipt-pairings/${pairing.id}` ? reply({ status: cancelled ? 'cancelled' : 'pending', quote: null }) : null);
  await openCash(page, appURL);
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText(pairing.code, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(pairing.code);
  await closedBySystem(page);
  await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByText(pairing.code, { exact: true })).toBeVisible();
  // The person icon opens Account, which says that the code is still waiting, however often it is opened.
  await closedBySystem(page);
  for (let visit = 0; visit < 2; visit++) {
    await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
    const waiting = page.getByRole('button', { name: /^Your cash purchase is waiting/ });
    await expect(waiting).toBeVisible(); await waiting.click();
    await expect(page.getByText(pairing.code, { exact: true })).toBeVisible(); await expect(waiting).toHaveCount(0);
    if (!visit) await page.getByRole('button', { name: 'PasoFi home', exact: true }).click();
  }
  const created = sent(requests, 'POST', '/api/receipt-pairings');
  expect(created.length).toBeGreaterThanOrEqual(2);
  expect(new Set(created.map(request => request.idempotencyKey)).size).toBe(1); expect(new Set(created.map(request => request.data)).size).toBe(1);
  await page.getByRole('button', { name: 'Cancel this code' }).click();
  await expect(page.getByText('Your code was cancelled. You can choose another bundle.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('pasofi.cashReference.v1'))).toBeNull();
});
test('a guest finds a waiting cash code in History, while Account only shows how to sign in', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest: true }) : path === '/api/receipt-pairings' ? reply({ pairing })
    : path === `/api/receipt-pairings/${pairing.id}` ? reply({ status: 'pending', quote: null }) : null);
  await openCash(page, appURL);
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText(pairing.code, { exact: true })).toBeVisible();
  await closedBySystem(page);
  await openAccount(page);
  await expect(page.getByRole('region', { name: 'Sign up or sign in', exact: true })).toBeVisible();
  const waiting = page.getByRole('button', { name: /^Your cash purchase is waiting/ });
  await expect(waiting).toHaveCount(0);
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await waiting.click();
  await expect(page.getByText(pairing.code, { exact: true })).toBeVisible();
});

test('a guest finds an open payment in History, and Account says nothing about it', async ({ page, appURL }) => {
  const requests = await nativeApp(page, ({ path, method }) => path === '/api/session' ? reply({ customerId, guest: true })
    : path === '/api/orders' && method === 'GET' ? reply({ customerId, orders: [order] })
    : path === `/api/orders/${orderId}/status` ? reply(statusOf([{ state: 'pending', failureCode: null }])) : null);
  await page.goto(appURL); await openAccount(page);
  await expect(page.getByRole('region', { name: 'Sign up or sign in', exact: true })).toBeVisible();
  await expect.poll(() => sent(requests, 'GET', `/api/orders/${orderId}/status`).length).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  await expect(page.locator('.feedback')).toHaveCount(0);
  await expect(page.locator('.customer-pending-checkout')).toHaveCount(0);
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('button', { name: /^Your checkout is saved/ }).click();
  await expect(page.getByText('Order ffffffff', { exact: true })).toBeVisible();
});

test('signing out forgets a waiting cash code, and another customer never receives it', async ({ page, appURL }) => {
  let owner = customerId;
  const requests = await nativeApp(page, ({ path, method }) => {
    if (path === '/api/session') return method === 'DELETE' ? reply(null, 204) : reply({ customerId: owner, guest: false });
    if (path.startsWith('/api/access')) return reply({ customerId: owner, entitlements: [], hasMore: false, nextOffset: null });
    if (path.startsWith('/api/usage') && !path.includes('activity')) return reply(usageSnapshot('0', { customerId: owner }));
    if (path === '/api/receipt-pairings') return reply({ pairing });
    return path === `/api/receipt-pairings/${pairing.id}` ? reply({ status: 'pending', quote: null }) : null;
  });
  await openCash(page, appURL);
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText(pairing.code, { exact: true })).toBeVisible();
  const asked = () => sent(requests, 'POST', '/api/receipt-pairings').length, before = asked();
  owner = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await closedBySystem(page); await openAccount(page);
  await expect(page.getByText('Signed in', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('pasofi.cashReference.v1'))).toBeNull();
  expect(asked()).toBe(before);
  await page.evaluate(() => localStorage.setItem('pasofi.cashReference.v1', '{}'));
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByText('You have signed out of PasoFi on this device.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('pasofi.cashReference.v1'))).toBeNull();
});
test('a cash code stays on screen when this phone’s clock is ten minutes fast', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/receipt-pairings' ? reply({ pairing: { ...pairing, expiresAt: inFuture(300_000) } }) : path === `/api/receipt-pairings/${pairing.id}` ? reply({ status: 'pending', quote: null }) : null);
  await page.clock.setFixedTime(Date.now() + 600_000);
  await openCash(page, appURL);
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText('Waiting for the agent · code works for up to 5 minutes', { exact: true })).toBeVisible();
  await expect(page.getByText('Code expired', { exact: false })).toHaveCount(0);
});
test('the agent can scan the cash code, and the paid bundle is added without another tap', async ({ page, appURL }) => {
  let state = 'pending', redeemed = false;
  const saleId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', terms = { priceMinor: 100, currency: 'USD', byteLimit: '5000000000', validitySeconds: 604800, allowanceType: 'metered' };
  const requests = await nativeApp(page, ({ path }) => path === '/api/receipt-pairings' ? reply({ pairing })
    : path === `/api/receipt-pairings/${pairing.id}` ? reply(state === 'ready' ? { status: 'ready', receipt: { sale: { id: saleId, siteName: 'Kuwadzana', bundleId: 'flex', soldAt: inFuture(0), startBy: inFuture(600_000), delivery: 'receipt', simulation: false, ...terms,
      payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 100, currency: 'USD', confirmedAt: inFuture(0) } }, voucher: { id: saleId, code: 'ABCDEFGHJKLMNPQR', state: 'valid' } } } : { status: state, quote: null })
    : path === '/api/vouchers/redeem' ? (redeemed = true, reply({ entitlementId: saleId, replayed: false })) : null);
  await openCash(page, appURL);
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  const qr = page.locator('.pairing-card .pairing-qr');
  await expect(qr).toBeVisible(); await expect(page.getByText(pairing.code, { exact: true })).toBeVisible();
  const shot = await qr.screenshot();
  const picture = await page.evaluate(async source => {
    const image = new Image(); image.src = `data:image/png;base64,${source}`; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0);
    return { data: [...context.getImageData(0, 0, canvas.width, canvas.height).data], width: canvas.width, height: canvas.height };
  }, shot.toString('base64'));
  expect(jsQR(new Uint8ClampedArray(picture.data), picture.width, picture.height)?.data).toBe('https://pasofi.mobile.onesa.eu/admin#cash?code=ABCDEFGHJK');
  expect(redeemed).toBe(false); state = 'ready';
  await expect(page.getByText('Payment received. Your bundle is ready;', { exact: false })).toBeVisible({ timeout: 15_000 });
  await expect(qr).toHaveCount(0);
  expect(sent(requests, 'POST', '/api/vouchers/redeem')).toHaveLength(1);
});
const cashRefused = 'Agents cannot sell this bundle right now. Do not pay cash.';
for (const [code, status] of [['time_only_unavailable', 409], ['time_only_site_unavailable', 409], ['site_or_bundle_unavailable', 409], ['cash_site_not_accepted', 409], ['cash_sales_not_ready', 404]] as const) test(`a cash code refused with ${code} can be requested for another bundle`, async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/receipt-pairings' ? reply({ error: code }, status) : null);
  await openCash(page, appURL);
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText(`${cashRefused} Try another bundle, or pay online.`, { exact: true })).toBeVisible();
  await expect(page.getByText('Check your connection', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Cash bundle' })).toBeEnabled();
  expect(await saved(page, ':receipt-pairing')).toBe(0);
  expect(await page.evaluate(() => localStorage.getItem('pasofi.cashReference.v1'))).toBeNull();
});
test('a refused cash code suggests paying online only when that bundle can be paid online', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/receipt-pairings' ? reply({ error: 'site_or_bundle_unavailable' }, 409) : path === '/api/capabilities' ? reply({ ...capabilities, paymentCheckout: false }) : null);
  await openCash(page, appURL);
  await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText(`${cashRefused} Try another bundle.`, { exact: true })).toBeVisible();
});
test('a refusal on a later try keeps the request, because an earlier one may still have made a code', async ({ page, appURL }) => {
  let answer = reply({ error: 'service_unavailable' }, 503);
  const requests = await nativeApp(page, ({ path }) => path === '/api/receipt-pairings' ? answer : path === `/api/receipt-pairings/${pairing.id}` ? reply({ status: 'pending', quote: null }) : null);
  await openCash(page, appURL); await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText('We could not get your code. Do not pay yet.', { exact: false })).toBeVisible();
  answer = reply({ error: 'cash_sales_not_ready' }, 404);
  const again = page.getByRole('button', { name: 'Get my code again' }); await again.click();
  await expect(page.getByText(`${cashRefused} Your request is saved, so you can try again later.`, { exact: true })).toBeVisible();
  expect(await saved(page, ':receipt-pairing')).toBe(1);
  answer = reply({ pairing }); await again.click();
  await expect(page.getByText(pairing.code, { exact: true })).toBeVisible();
  expect(new Set(sent(requests, 'POST', '/api/receipt-pairings').map(request => request.idempotencyKey)).size).toBe(1);
});
test('a dropped connection says the cash code still works, and only until it does not', async ({ page, appURL }) => {
  let check = () => reply({ status: 'pending', quote: null });
  await nativeApp(page, ({ path }) => path === '/api/receipt-pairings' ? reply({ pairing }) : path === `/api/receipt-pairings/${pairing.id}` ? check() : null);
  await page.clock.install(); await openCash(page, appURL); await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  const shown = page.getByText(pairing.code, { exact: true }), lost = page.getByText('Connection lost. Your code is still valid; we will keep checking.', { exact: true });
  await expect(shown).toBeVisible();
  check = () => { throw Error('offline'); }; await page.clock.runFor(5_000);
  await expect(lost).toBeVisible(); await expect(shown).toBeVisible();
  check = () => reply({ status: 'pending', quote: null }); await page.clock.runFor(10_000);
  await expect(lost).toHaveCount(0); await expect(shown).toBeVisible();
  // Any other answer keeps its own words, and also goes once a check works again.
  const slow = page.getByText('Too many attempts. Wait a minute before trying again.', { exact: true });
  check = () => reply({ error: 'rate_limited' }, 429); await page.clock.runFor(5_000);
  await expect(slow).toBeVisible(); await expect(lost).toHaveCount(0);
  check = () => reply({ status: 'pending', quote: null }); await page.clock.runFor(10_000); await expect(slow).toHaveCount(0);
  check = () => reply({ error: 'service_unavailable' }, 503); await page.clock.runFor(5_000); await expect(lost).toBeVisible();
  await page.clock.runFor(5 * 60_000);
  await expect(page.getByText('Code expired · get a new code', { exact: true })).toBeVisible(); await expect(lost).toHaveCount(0);
});
for (const name of ['before the app is opened again', 'a little later', 'while the service is down', 'but the answer is lost'] as const) test(`cash confirmed after the app was closed still brings the bundle (${name})`, async ({ page, appURL }) => {
  let paid = false, added = false, looked = 0; const tries: string[] = [];
  await nativeApp(page, ({ path, data }) => {
    if (path === '/api/capabilities') return reply({ ...capabilities, invoices: true });
    if (path === '/api/session') return reply({ customerId, guest: true });
    if (path === '/api/network/sites') return reply({ accessPoints: [here] });
    if (path.startsWith('/api/usage') && !path.includes('activity')) return reply(usageSnapshot('0', added ? { allowanceBytes: '5000000000', queuedBytes: '5000000000' } : { allowanceBytes: '0' }));
    if (path === '/api/receipt-pairings') return reply({ pairing });
    if (path === `/api/receipt-pairings/${pairing.id}`) return reply(paid ? paidAnswer('mini') : { status: 'pending', quote: null });
    // The service names the pairing only while its voucher is paid and unused.
    if (path.startsWith('/api/customer/invoices')) { looked++; return reply({ customerId, invoices: paid ? [{ id: orderId, saleId: orderId, ...(added ? {} : { pairingId: pairing.id }) }] : [], hasMore: false, nextOffset: null }); }
    if (path !== '/api/vouchers/redeem') return null;
    tries.push(JSON.parse(data!).code);
    if (tries.length === 1 && name === 'while the service is down') return reply({ error: 'service_unavailable' }, 503);
    added = true; if (tries.length === 1 && name === 'but the answer is lost') throw Error('offline');
    return reply({ entitlementId: attemptId, replayed: false });
  });
  await page.addInitScript(() => localStorage.setItem('pamofi.guestSessionRenewedAt', String(Date.now())));
  await page.clock.install(); await openCash(page, appURL); await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText(pairing.code, { exact: true })).toBeVisible();
  // The system closed the app, and the request it kept for this code is gone as well.
  await page.evaluate(() => localStorage.removeItem('pasofi.cashReference.v1')); await closedBySystem(page);
  if (name !== 'a little later') paid = true;
  await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  if (name === 'a little later') {
    await expect(page.getByTestId('usage-remaining')).toBeVisible(); await expect.poll(() => looked).toBeGreaterThan(0); expect(tries).toEqual([]);
    paid = true; await page.clock.runFor(65_000);
  }
  if (name === 'while the service is down' || name === 'but the answer is lost') {
    await expect(page.getByText('Your payment has arrived, but your bundle could not be added yet. Do not pay again; PasoFi keeps trying.', { exact: true })).toBeVisible();
    await page.clock.runFor(65_000);
  }
  await expect(page.getByText('Payment received. Your bundle is ready.', { exact: true })).toBeVisible();
  expect(tries).toEqual(Array(name === 'while the service is down' ? 2 : 1).fill('ABCDEFGHJKLMNPQR'));
  if (name !== 'but the answer is lost') await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toBeEnabled();
  await expect(page.getByText('Buy a bundle to get back online.', { exact: false })).toHaveCount(0);
  // With a usable bundle there is nothing more to look for.
  const asked = looked; await page.clock.runFor(130_000); expect(looked).toBe(asked);
});
for (const name of ['from the next screen', 'from the app opened again', 'or let go once it was refunded'] as const) test(`a confirmed cash sale that could not be added at once is added ${name}`, async ({ page, appURL }) => {
  let state = 'pending', reachable = false, added = false, refunded = false;
  const requests = await nativeApp(page, ({ path }) => {
    if (path === '/api/capabilities') return reply({ ...capabilities, invoices: true });
    if (path === '/api/network/sites') return reply({ accessPoints: [here] });
    if (path.startsWith('/api/usage') && !path.includes('activity')) return reply(usageSnapshot('0', added ? { allowanceBytes: '5000000000', queuedBytes: '5000000000' } : { allowanceBytes: '0' }));
    if (path === '/api/receipt-pairings') return reply({ pairing });
    if (path === `/api/receipt-pairings/${pairing.id}`) return reply(state === 'ready' ? paidAnswer('mini') : { status: 'pending', quote: null });
    if (path.startsWith('/api/customer/invoices')) return reply({ customerId, invoices: [{ id: orderId, saleId: orderId, ...(added || refunded ? {} : { pairingId: pairing.id }) }], hasMore: false, nextOffset: null });
    if (path !== '/api/vouchers/redeem') return null;
    if (!reachable) return reply({ error: 'service_unavailable' }, 503);
    added = true; return reply({ entitlementId: attemptId, replayed: false });
  });
  await page.clock.install(); await openCash(page, appURL); await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText(pairing.code, { exact: true })).toBeVisible(); state = 'ready'; await page.clock.runFor(5_000);
  await expect.poll(() => sent(requests, 'POST', '/api/vouchers/redeem').length).toBe(1);
  await expect(page.getByRole('button', { name: /^Redeem this receipt/ })).toBeEnabled();
  if (name === 'from the app opened again') await page.reload();
  const open = async (task: string) => { await page.getByRole('button', { name: 'PasoFi home', exact: true }).click(); await homeTask(page, task).click(); };
  await open('Redeem voucher'); await (await voucherField(page)).fill('ZZZZYYYY23456789'); await open('Connect to Wi-Fi');
  // It fails once more. Nothing on this screen may suggest buying again meanwhile, also after a look at Usage.
  const waiting = page.getByText('Your payment has arrived, but your bundle could not be added yet. Do not pay again; PasoFi keeps trying.', { exact: true });
  const buy = page.getByRole('main').getByRole('button', { name: 'Browse bundles', exact: true });
  await expect(waiting).toBeVisible(); await expect(buy).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'History', exact: true }).click(); await expect(waiting).toHaveCount(0);
  await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Usage', exact: true }).click(); await expect(waiting).toBeVisible(); await expect(buy).toHaveCount(0);
  if (name === 'or let go once it was refunded') { refunded = true; await page.clock.runFor(65_000); await expect(waiting).toHaveCount(0); await open('Connect to Wi-Fi'); await expect(buy).toBeVisible(); return; }
  reachable = true; await page.clock.runFor(65_000);
  await expect(page.getByText('Payment received. Your bundle is ready.', { exact: true })).toBeVisible(); await expect(waiting).toHaveCount(0);
  await expect(connect(page)).toBeEnabled(); expect(sent(requests, 'POST', '/api/vouchers/redeem')).toHaveLength(3);
  // Another code the customer had begun to type is not touched by this.
  await open('Redeem voucher'); await expect(page.getByLabel('Voucher code', { exact: true })).toHaveValue('ZZZZYYYY23456789');
});

test('a paid bundle is found while new cash sales are paused', async ({ page, appURL }) => {
  let added = false;
  const requests = await nativeApp(page, ({ path }) => {
    if (path === '/api/capabilities') return reply({ ...capabilities, invoices: true, receiptPairing: false, staffSales: false, cashReceiptRecovery: true });
    if (path === '/api/session') return reply({ customerId, guest: true });
    if (path === '/api/network/sites') return reply({ accessPoints: [here] });
    if (path.startsWith('/api/usage') && !path.includes('activity')) return reply(usageSnapshot('0', added ? { allowanceBytes: '5000000000', queuedBytes: '5000000000' } : { allowanceBytes: '0' }));
    if (path === `/api/receipt-pairings/${pairing.id}`) return reply(paidAnswer('mini'));
    if (path.startsWith('/api/customer/invoices')) return reply({ customerId, invoices: [{ id: orderId, saleId: orderId, ...(added ? {} : { pairingId: pairing.id }) }], hasMore: false, nextOffset: null });
    if (path !== '/api/vouchers/redeem') return null;
    added = true; return reply({ entitlementId: attemptId, replayed: false });
  });
  await page.goto(appURL); await openAccount(page); await openWifi(page);
  await expect(connect(page)).toBeEnabled(); expect(sent(requests, 'POST', '/api/vouchers/redeem')).toHaveLength(1);
});

for (const moment of ['while the purchases are looked up', 'while the bundle is added'] as const) test(`a paid bundle found by itself never takes the customer away from another screen (${moment})`, async ({ page, appURL }) => {
  let answer = () => {}, waiting = 0, added = false; const held = new Promise<void>(resolve => { answer = resolve; }), tries: string[] = [];
  await nativeApp(page, async ({ path, data }) => {
    if (path === '/api/capabilities') return reply({ ...capabilities, invoices: true });
    if (path === '/api/session') return reply({ customerId, guest: true });
    if (path === '/api/network/sites') return reply({ accessPoints: [here] });
    if (path.startsWith('/api/usage') && !path.includes('activity')) return reply(usageSnapshot('0', added ? { allowanceBytes: '5000000000', queuedBytes: '5000000000' } : { allowanceBytes: '0' }));
    if (path === `/api/receipt-pairings/${pairing.id}`) return reply(paidAnswer('mini'));
    if (path.startsWith('/api/customer/invoices')) {
      if (moment === 'while the purchases are looked up') { waiting++; await held; }
      return reply({ customerId, invoices: [{ id: orderId, saleId: orderId, ...(added ? {} : { pairingId: pairing.id }) }], hasMore: false, nextOffset: null });
    }
    if (path !== '/api/vouchers/redeem') return null;
    if (moment === 'while the bundle is added') { waiting++; await held; }
    tries.push(JSON.parse(data!).code); added = true; return reply({ entitlementId: attemptId, replayed: false });
  });
  await page.addInitScript(() => localStorage.setItem('pamofi.guestSessionRenewedAt', String(Date.now())));
  await page.clock.install(); await page.goto(appURL);
  const open = async (task: string) => { await page.getByRole('button', { name: 'PasoFi home', exact: true }).click(); await homeTask(page, task).click(); };
  await homeTask(page, 'Connect to Wi-Fi').click(); await expect.poll(() => waiting).toBeGreaterThan(0);
  await open('Redeem voucher'); const field = await voucherField(page); await field.fill('BCDE');
  answer(); await page.clock.runFor(3_000);
  await expect(page.getByRole('heading', { name: 'Redeem a voucher', exact: true })).toBeVisible(); await expect(field).toHaveValue(/^BCDE/);
  await open('Connect to Wi-Fi');
  await expect(page.getByText('Buy a bundle to get back online.', { exact: false })).toHaveCount(0);
  await expect.poll(() => tries).toEqual(['ABCDEFGHJKLMNPQR']);
});

// A connection that only PasoFi can clear: the customer reads out what administrators see in their review list.
test('a connection under review names the purchase to tell the agent', async ({ page, appURL }) => {
  let reference: Record<string, unknown> | undefined;
  await nativeApp(page, ({ path }) => {
    if (path === '/api/network/sites') return reply({ accessPoints: [here] });
    if (!path.startsWith('/api/usage') || path.includes('activity')) return null;
    const snapshot = usageSnapshot('0'); return reply({ ...snapshot, connectivity: 'held', hold: { active: true, reason: 'usage_after_final_stop', since: snapshot.asOf, ...(reference && { reference }) } });
  });
  await page.goto(appURL); await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  const review = page.getByText('A previous connection needs review', { exact: false }), check = page.getByRole('button', { name: 'Check connection', exact: true });
  await expect(review).toBeVisible(); await expect(review).not.toContainText('Tell them');
  const bought = { bundleId: 'mini', purchasedAt: '2026-12-28T10:00:00.000Z', invoiceNumber: null, cardSerial: null };
  for (const [named, told] of [[{ invoiceNumber: 'PFI-20261228-0007', cardSerial: '2026-A-001' }, 'Tell them: invoice PFI-20261228-0007.'], [{ cardSerial: '2026-A-001' }, 'Tell them: card 2026-A-001.'], [{}, 'Tell them: the bundle from ']] as const) {
    reference = { ...bought, ...named }; await check.click(); await expect(review).toContainText(told);
  }
});

// Two bundles as they are sold today: the small one is chosen first, then the unlimited one.
const small = { id: 'mini', allowance_type: 'metered', price_minor: 50, currency: 'USD', byte_limit: '1000000000', validity_seconds: 86400 };
const unlimited = { id: 'unlimited-1d-v1', allowance_type: 'time_only', price_minor: 200, currency: 'USD', byte_limit: null, validity_seconds: 86400 };
const paidAnswer = (bundleId: string) => ({ status: 'ready', receipt: { sale: { id: orderId, siteName: 'Kuwadzana', soldAt: inFuture(0), startBy: inFuture(600_000), delivery: 'receipt', simulation: false, ...quoteFor(bundleId),
  payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 50, currency: 'USD', confirmedAt: inFuture(0) } }, voucher: { id: orderId, code: 'ABCDEFGHJKLMNPQR', state: 'valid' } } });
/** The service's own rules for cash codes: one per request key, for one bundle, and none is cancelled after it was paid. */
function cashDesk() {
  const codes: { key: string; id: string; code: string; bundleId: string; status: string }[] = [], cancels: string[] = [], redeemed: string[] = [];
  const desk = { codes, cancels, redeemed, refuseCancel: null as Reply | null, respond: ({ path, method, data, idempotencyKey }: Sent): Reply | null => {
    if (path === '/api/capabilities') return reply({ ...capabilities, allowanceContractVersion: 2 });
    if (path === '/api/v2/bundles' || path === '/api/bundles') return reply({ products: [small, unlimited] });
    if (path === '/api/vouchers/redeem' || path === '/api/v2/vouchers/redeem') { redeemed.push(data!); return reply({ entitlementId: orderId, replayed: false }); }
    const found = /^\/api(?:\/v2)?\/receipt-pairings(?:\/([^/]+))?(\/cancel)?$/.exec(path);
    if (!found) return null;
    const [, id, cancel] = found;
    if (!id) {
      const { bundleId } = JSON.parse(data!) as { bundleId: string };
      let row = codes.find(item => item.key === idempotencyKey);
      if (row && row.bundleId !== bundleId) return reply({ error: 'idempotency_conflict' }, 409);
      if (!row) codes.push(row = { key: idempotencyKey!, id: `cccccccc-cccc-4ccc-8ccc-${String(codes.length + 1).padStart(12, '0')}`, code: `CODE${'ABCDEFGH'[codes.length].repeat(6)}`, bundleId, status: 'pending' });
      return reply({ pairing: { id: row.id, code: row.code, expiresAt: inFuture(300_000), status: row.status, quote: quoteFor(row.bundleId) } }, 201);
    }
    const row = codes.find(item => item.id === id)!;
    if (cancel) {
      cancels.push(id);
      if (desk.refuseCancel) return desk.refuseCancel;
      if (row.status === 'ready') return reply({ error: 'pairing_already_paid' }, 409);
      row.status = 'cancelled'; return reply({ status: 'cancelled' });
    }
    // The payment shows only once its cancel was tried, so a slow run cannot see it earlier in the regular check.
    const seen = row.status === 'ready' && !cancels.includes(id) ? 'pending' : row.status;
    return seen === 'ready' ? reply(paidAnswer(row.bundleId)) : reply({ status: seen, quote: quoteFor(row.bundleId) });
  } };
  return desk;
}
const quoteFor = (bundleId: string) => { const item = bundleId === small.id ? small : unlimited; return { bundleId, siteId: null, siteName: null, priceMinor: item.price_minor, currency: 'USD', byteLimit: item.byte_limit, validitySeconds: item.validity_seconds, allowanceType: item.allowance_type }; };
// The same bar has its own name inside the account.
const anyNavigation = (page: Page) => page.getByRole('navigation', { name: /^(Main|Account) navigation$/ });
async function chooseInCatalogue(page: Page, item: typeof small | typeof unlimited) {
  await anyNavigation(page).getByRole('button', { name: 'Bundles', exact: true }).click();
  if (item === unlimited) await page.getByRole('tab', { name: 'Unlimited Bundles' }).click();
  await page.getByRole('button', { name: item === unlimited ? 'Buy 1 day unlimited bundle' : 'Buy 1 GB for 1 day', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Buy with an agent', exact: true })).toBeVisible();
}
const getCode = (page: Page) => page.getByRole('button', { name: 'Get a code for the agent' });
const codeCard = (page: Page) => page.locator('.pairing-card');
const chosen = (page: Page) => page.getByRole('combobox', { name: 'Cash bundle' });

for (const platform of ['ios', 'android'] as const) for (const [name, before] of [
  ['is still open', async () => {}],
  ['has expired', async (page: Page, desk: ReturnType<typeof cashDesk>) => {
    // It runs out after its screen was left, so nothing here has noticed yet.
    await anyNavigation(page).getByRole('button', { name: 'Bundles', exact: true }).click(); await expect(codeCard(page)).toHaveCount(0); desk.codes[0].status = 'expired';
  }],
  ['is still open after the app was closed', closedBySystem],
] as const) test(`${platform}: the agent’s code is for the bundle just chosen when an earlier code ${name}`, async ({ page, appURL }) => {
  const desk = cashDesk(); await nativeApp(page, desk.respond, { platform });
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click();
  await expect(codeCard(page)).toContainText('$0.50'); expect(desk.codes).toHaveLength(1);
  await before(page, desk);
  await chooseInCatalogue(page, unlimited);
  // The new choice stays, and the earlier code is not shown under it.
  await expect(getCode(page)).toBeEnabled(); await expect(chosen(page)).toHaveValue(unlimited.id);
  await expect(chosen(page).locator('option:checked')).toContainText('$2.00');
  await expect(codeCard(page)).toHaveCount(0); await expect(page.getByText(desk.codes[0].code)).toHaveCount(0);
  await getCode(page).click();
  await expect(codeCard(page).locator('.pairing-qr')).toBeVisible();
  await expect(codeCard(page)).toContainText('$2.00'); await expect(codeCard(page)).not.toContainText('$0.50');
  expect(desk.codes.map(item => item.bundleId)).toEqual([small.id, unlimited.id]);
  await expect(codeCard(page).getByText(desk.codes[1].code, { exact: true })).toBeVisible();
  // Nobody can take money for the earlier code any more, and the new one is what a closed app brings back.
  expect(desk.codes[0].status).toBe(name === 'has expired' ? 'expired' : 'cancelled'); expect(desk.codes[1].status).toBe('pending');
  await closedBySystem(page); await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(codeCard(page).getByText(desk.codes[1].code, { exact: true })).toBeVisible(); await expect(codeCard(page)).toContainText('$2.00');
  expect(desk.codes).toHaveLength(2);
});
test('choosing the first bundle again shows its open code, and History leads back to it', async ({ page, appURL }) => {
  const desk = cashDesk(); await nativeApp(page, desk.respond);
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click();
  await expect(codeCard(page)).toContainText('$0.50');
  await chooseInCatalogue(page, unlimited); await expect(getCode(page)).toBeEnabled();
  await chosen(page).selectOption(small.id);
  await expect(codeCard(page).getByText(desk.codes[0].code, { exact: true })).toBeVisible(); await expect(codeCard(page)).toContainText('$0.50');
  await chooseInCatalogue(page, unlimited); await expect(getCode(page)).toBeEnabled();
  await anyNavigation(page).getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('button', { name: /^Your cash purchase is waiting/ }).click();
  await expect(codeCard(page).getByText(desk.codes[0].code, { exact: true })).toBeVisible();
  expect(desk.codes).toHaveLength(1); expect(desk.cancels).toEqual([]);
});
test('an earlier code the agent was just paid for is kept, and its bundle is added', async ({ page, appURL }) => {
  const desk = cashDesk(); await nativeApp(page, desk.respond);
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click();
  await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, unlimited); await expect(getCode(page)).toBeEnabled();
  desk.codes[0].status = 'ready'; await getCode(page).click();
  await expect(page.getByText('Your bundle is ready;', { exact: false })).toBeVisible({ timeout: 15_000 });
  expect(desk.codes).toHaveLength(1); expect(desk.redeemed).toHaveLength(1);
  await chooseInCatalogue(page, unlimited); await getCode(page).click();
  await expect(codeCard(page)).toContainText('$2.00'); expect(desk.codes.map(item => item.bundleId)).toEqual([small.id, unlimited.id]);
});
test('no second code is made while the earlier one could not be cancelled', async ({ page, appURL }) => {
  const desk = cashDesk(); await nativeApp(page, desk.respond);
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click();
  await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, unlimited); await expect(getCode(page)).toBeEnabled();
  desk.refuseCancel = reply({ error: 'service_unavailable' }, 503); await getCode(page).click();
  await expect.poll(() => desk.cancels.length).toBe(1); await expect(getCode(page)).toBeEnabled();
  await expect(codeCard(page)).toHaveCount(0); expect(desk.codes).toHaveLength(1);
  await expect(page.getByText('We could not get your code. Do not pay yet. Check your connection and try again.', { exact: true })).toBeVisible();
  desk.refuseCancel = null; await getCode(page).click();
  await expect(codeCard(page)).toContainText('$2.00'); expect(desk.codes.map(item => item.status)).toEqual(['cancelled', 'pending']);
});
/** This phone cannot save: the native app refuses the request before, or its answer after, the service saw it. */
async function phoneCannotSave(page: Page, code: string, method: string, path: string, now = true) {
  await page.addInitScript(({ code, method, path, now }) => {
    const runtime = window as any, native = runtime.Capacitor.nativePromise; runtime.cannotSave = now;
    runtime.Capacitor.nativePromise = async (plugin: string, name: string, input: Record<string, any>) => {
      if (runtime.cannotSave && name === 'request' && input.path === path && input.method === method) throw Object.assign(new Error('native'), { code });
      return native(plugin, name, input);
    };
  }, { code, method, path, now });
}
for (const [code, advice] of [['native_session_storage_unavailable', 'PasoFi could not use the storage on this phone. Close and reopen PasoFi, then try again.'], ['native_session_storage_locked', 'PasoFi could not use the storage on this phone. Unlock your phone, then try again.']] as const) {
  test(`a phone that cannot save a new guest says so and never blames the connection (${code})`, async ({ page, appURL }) => {
    const desk = cashDesk(); let guest = false;
    await nativeApp(page, request => {
      if (request.path === '/api/session' && request.method === 'POST') guest = true;
      return request.path === '/api/session' && !guest ? reply({ error: 'not_authenticated' }, 401) : desk.respond(request);
    });
    await phoneCannotSave(page, code, 'POST', '/api/session');
    await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click();
    await expect(page.getByText(`We could not get your code. Do not pay yet. ${advice}`, { exact: true })).toBeVisible();
    await expect(page.getByText('Check your connection', { exact: false })).toHaveCount(0);
    await expect(codeCard(page)).toHaveCount(0); expect(desk.codes).toHaveLength(0);
    // The fault passed. The same screen works again without restarting the app.
    await page.evaluate(() => { (window as any).cannotSave = false; });
    await getCode(page).click();
    await expect(codeCard(page)).toContainText('$0.50'); expect(desk.codes).toHaveLength(1);
  });
  test(`a recovery key that could not be saved on this phone never says nothing was changed (${code})`, async ({ page, appURL }) => {
    await nativeApp(page, ({ path }) => path === '/api/session' || /^\/api\/(usage|access|orders)/.test(path) ? reply({ error: 'not_authenticated' }, 401) : null);
    await phoneCannotSave(page, code, 'POST', '/api/recovery');
    await page.goto(appURL);
    await page.getByRole('button', { name: 'Help', exact: true }).click();
    await page.getByRole('searchbox').fill('recovery key');
    await page.getByText('I cannot use my email or password any more. How do I get back into my account?', { exact: true }).click();
    await page.getByRole('button', { name: 'Use a recovery key', exact: true }).click();
    await page.getByLabel('Account reference').fill('synthetic-ref1');
    await page.getByLabel('Recovery key', { exact: true }).fill('a'.repeat(43));
    await page.getByRole('button', { name: 'Open my account', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText(advice);
  });
  for (const configured of [false, true]) test(`creating a recovery key names a storage fault once, ${configured ? 'with' : 'without'} an earlier key (${code})`, async ({ page, appURL }) => {
    await nativeApp(page, ({ path }) => path === '/api/recovery/status' ? reply({ authentication: 'onesa', closure: 'in-app', recoveryKey: 'available', configured, ...(configured ? { accountReference: 'synthetic-ref1', version: 1 } : {}) }) : null);
    await phoneCannotSave(page, code, 'GET', '/api/session', false);
    await page.goto(appURL); await openAccount(page);
    const card = page.getByRole('region', { name: 'Keep your access recoverable', exact: true }), make = card.getByRole('button', { name: configured ? 'Replace recovery key' : 'Create recovery key', exact: true });
    await expect(make).toBeEnabled();
    await page.evaluate(() => { (window as any).cannotSave = true; });
    await make.click();
    if (configured) await card.getByRole('button', { name: 'Create new key', exact: true }).click();
    await expect(card.getByRole('alert')).toHaveText(`${advice}${configured ? ' Your key has not changed.' : ''}`);
  });
}
/** Holds back the next answer about a new code. The service has already dealt with the request. */
function slowAnswers(desk: ReturnType<typeof cashDesk>) {
  let release!: (dropped?: boolean) => void;
  const slow = { next: false, waiting: false, release: (dropped = false) => release(dropped), respond: async (request: Sent): Promise<Reply | null> => {
    const answer = desk.respond(request);
    if (!slow.next || request.method !== 'POST' || !/\/receipt-pairings$/.test(request.path)) return answer;
    slow.next = false; slow.waiting = true;
    const kept = JSON.parse(JSON.stringify(answer)) as Reply, dropped = await new Promise<boolean>(resolve => { release = value => resolve(value === true); });
    slow.waiting = false;
    return dropped ? reply({ error: 'service_unavailable' }, 503) : kept;
  } };
  return slow;
}
for (const platform of ['ios', 'android'] as const) test(`${platform}: a slow answer for the earlier code never replaces the new one`, async ({ page, appURL }) => {
  const desk = cashDesk(), slow = slowAnswers(desk); await nativeApp(page, slow.respond, { platform });
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page)).toContainText('$0.50');
  // The screen asks for the saved code again when it opens, and this answer takes its time.
  slow.next = true; await chooseInCatalogue(page, unlimited); await expect.poll(() => slow.waiting).toBe(true);
  await expect(getCode(page)).toBeEnabled(); await getCode(page).click();
  await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible();
  slow.release(); await page.waitForTimeout(500);
  await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible(); await expect(codeCard(page)).toContainText('$2.00');
  await expect(codeCard(page)).toContainText('1 day after activation');
  // The agent is paid for the code on the screen, and the bundle arrives.
  desk.codes[1].status = 'ready'; desk.cancels.push(desk.codes[1].id);
  await expect.poll(() => desk.redeemed.length, { timeout: 15_000 }).toBe(1);
  expect(desk.codes.map(item => item.bundleId)).toEqual([small.id, unlimited.id]);
});
/** Holds the regular check of the first code, taps for a code, and lets the check answer before the tap's own session read. */
function checkDuringTap(desk: ReturnType<typeof cashDesk>, after?: (request: Sent) => Promise<Reply | null>) {
  let answer!: () => void, session!: () => void, checking = false, tapped = false, sessionAsked = false, settled: 'expired' | 'ready' = 'expired';
  const answered = new Promise<void>(resolve => { answer = resolve; }), sessionBack = new Promise<void>(resolve => { session = resolve; });
  const respond = async (request: Sent): Promise<Reply | null> => {
    if (desk.codes[0] && !checking && request.method === 'GET' && request.path.endsWith(`/receipt-pairings/${desk.codes[0].id}`)) {
      checking = true; await answered;
      return reply(settled === 'ready' ? paidAnswer(small.id) : { status: settled, quote: quoteFor(small.id) });
    }
    if (tapped && !sessionAsked && request.method === 'GET' && request.path === '/api/session') { sessionAsked = true; await sessionBack; }
    return after ? after(request) : desk.respond(request);
  };
  return { respond, tap: async (page: Page, outcome: 'expired' | 'ready') => {
    settled = outcome;
    await expect.poll(() => checking, { timeout: 15_000 }).toBe(true);
    desk.codes[0].status = outcome; tapped = true;
    await getCode(page).click(); await expect.poll(() => sessionAsked).toBe(true);
    answer(); await page.waitForTimeout(400); session();
  } };
}
for (const platform of ['ios', 'android'] as const) test(`${platform}: a code that closes while the customer asks for another bundle never shows its price there`, async ({ page, appURL }) => {
  const desk = cashDesk(), slow = slowAnswers(desk), check = checkDuringTap(desk, slow.respond); await nativeApp(page, check.respond, { platform });
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, unlimited); await expect(getCode(page)).toBeEnabled();
  slow.next = true; await check.tap(page, 'expired');
  await expect.poll(() => slow.waiting).toBe(true);
  await expect(codeCard(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Cancel this code' })).toHaveCount(0);
  slow.release();
  await expect(codeCard(page)).toContainText('$2.00'); expect(desk.codes.map(item => item.bundleId)).toEqual([small.id, unlimited.id]);
});
test('a code paid while the customer asks for another bundle is the only one, and its bundle is added', async ({ page, appURL }) => {
  const desk = cashDesk(), check = checkDuringTap(desk); await nativeApp(page, check.respond);
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, unlimited); await expect(getCode(page)).toBeEnabled();
  await check.tap(page, 'ready');
  await expect(page.getByText('Your bundle is ready;', { exact: false })).toBeVisible({ timeout: 15_000 });
  expect(desk.codes).toHaveLength(1); expect(desk.redeemed).toHaveLength(1);
});
test('one tap is enough after a code has run out', async ({ page, appURL }) => {
  // Five minutes pass at once by the app's own clock.
  await page.addInitScript(() => { const real = performance.now.bind(performance), app = window as unknown as { skip: number }; app.skip = 0; performance.now = () => real() + app.skip; });
  const desk = cashDesk(), check = checkDuringTap(desk); await nativeApp(page, check.respond);
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  await page.evaluate(() => { (window as unknown as { skip: number }).skip = 301_000; });
  await check.tap(page, 'expired');
  await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible();
  await expect(codeCard(page)).toContainText('$0.50'); expect(desk.codes.map(item => item.status)).toEqual(['expired', 'pending']);
});
test('a button that says Unavailable fits its word on a small phone', async ({ page, appURL }) => {
  // Without an answer about the service, the older bundle list is asked for. It has no unlimited bundles.
  await nativeApp(page, request => request.path === '/api/capabilities' ? reply({ error: 'service_unavailable' }, 503)
    : request.path === '/api/bundles' ? reply({ products: [small] }) : null);
  await page.setViewportSize({ width: 412, height: 800 }); await page.goto(appURL);
  const button = page.locator('.pf-card-button').filter({ hasText: /^Unavailable$/, visible: true }).first();
  for (const screen of ['Home', 'Bundles']) {
    await anyNavigation(page).getByRole('button', { name: screen, exact: true }).click(); await expect(button).toBeDisabled();
    for (const width of [320, 360, 412]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await button.evaluate(node => {
        const word = document.createRange(); word.selectNodeContents(node);
        const text = word.getBoundingClientRect(), box = node.getBoundingClientRect();
        return text.left >= box.left && text.right <= box.right && text.height < 24;
      }), `${screen} at ${width}px`).toBe(true);
    }
  }
});
test('a purchase screen that loads on the second try no longer shows the earlier problem', async ({ page, appURL }) => {
  const desk = cashDesk(); let down = false;
  await nativeApp(page, request => down && !/capabilities/.test(request.path) ? reply({ error: 'service_unavailable' }, 503) : desk.respond(request));
  await page.goto(appURL); await anyNavigation(page).getByRole('button', { name: 'Bundles', exact: true }).click();
  await page.getByRole('tab', { name: 'Unlimited Bundles' }).click();
  const buy = page.getByRole('button', { name: 'Buy 1 day unlimited bundle', exact: true }); await expect(buy).toBeEnabled();
  down = true; await buy.click();
  const retry = page.getByRole('button', { name: 'Retry purchase options', exact: true }), problem = page.getByText('PasoFi could not be reached. Trying again…', { exact: true });
  await expect(retry).toBeEnabled({ timeout: 15_000 }); await expect(problem).toBeVisible();
  down = false; await retry.click();
  await expect(chosen(page)).toHaveValue(unlimited.id); await expect(getCode(page)).toBeEnabled(); await expect(problem).toHaveCount(0);
});
test('choosing no bundle while a code is open keeps the bundle list on the screen', async ({ page, appURL }) => {
  const desk = cashDesk(); await nativeApp(page, desk.respond);
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  await chooseInCatalogue(page, unlimited); await expect(getCode(page)).toBeEnabled();
  await chosen(page).selectOption('');
  await expect(chosen(page)).toBeEnabled(); await expect(getCode(page)).toBeDisabled(); await expect(codeCard(page)).toHaveCount(0);
  await chosen(page).selectOption(unlimited.id); await getCode(page).click();
  await expect(codeCard(page)).toContainText('$2.00'); expect(desk.codes.map(item => item.status)).toEqual(['cancelled', 'pending']);
});
test('an expired code does not stand in for the one being fetched', async ({ page, appURL }) => {
  const desk = cashDesk(), slow = slowAnswers(desk); await nativeApp(page, slow.respond);
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  desk.codes[0].status = 'expired'; await expect(codeCard(page)).toContainText('Code expired', { timeout: 15_000 });
  slow.next = true; await chosen(page).selectOption(unlimited.id); await getCode(page).click();
  await expect.poll(() => slow.waiting).toBe(true);
  await expect(codeCard(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Cancel this code' })).toHaveCount(0);
  slow.release(true);
  await expect(page.getByText('We could not get your code. Do not pay yet. Check your connection and try again.', { exact: true })).toBeVisible(); await expect(codeCard(page)).toHaveCount(0);
  // The service had made the code; asking again shows that same one.
  await page.getByRole('button', { name: 'Get my code again' }).click();
  await expect(codeCard(page).getByText('CODEBBBBBB', { exact: true })).toBeVisible(); await expect(codeCard(page)).toContainText('$2.00');
  expect(desk.codes).toHaveLength(2);
});
test('a bundle changed on the cash screen keeps its code while another screen is open', async ({ page, appURL }) => {
  const desk = cashDesk(); await nativeApp(page, desk.respond);
  await page.goto(appURL); await chooseInCatalogue(page, small); await expect(getCode(page)).toBeEnabled();
  await chosen(page).selectOption(unlimited.id); await getCode(page).click();
  await expect(codeCard(page)).toContainText('$2.00');
  await anyNavigation(page).getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('button', { name: /^Your cash purchase is waiting/ }).click();
  await expect(codeCard(page).getByText(desk.codes[0].code, { exact: true })).toBeVisible();
  expect(desk.codes).toHaveLength(1); expect(desk.cancels).toEqual([]);
});
test('an unfinished card checkout never decides which bundle a cash code is for', async ({ page, appURL }) => {
  const desk = cashDesk(), unpaid = { ...order, bundle_id: 'mini', price_minor: 50, byte_limit: small.byte_limit, validity_seconds: 86400, allowance_type: 'metered' };
  await nativeApp(page, request => /\/orders$/.test(request.path) && request.method === 'GET' ? reply({ customerId, orders: [unpaid] })
    : request.path.endsWith(`/orders/${orderId}/status`) ? reply({ ...statusOf([{ state: 'pending' }]), order: unpaid }) : desk.respond(request));
  await page.goto(appURL); await page.evaluate(({ customerId, siteId }) => {
    const keep = (name: string, payload: unknown) => sessionStorage.setItem(`pamofi.operation:customer:${customerId}:${name}`, JSON.stringify({ key: '99999999-9999-4999-8999-999999999999', payload: JSON.stringify(payload) }));
    keep('purchase-details', { bundleId: 'mini', siteId, methodCode: 'STRIPE_CARD' }); keep('order:mini', { bundleId: 'mini', mode: 'checkout' });
  }, { customerId, siteId: site.id });
  await chooseInCatalogue(page, unlimited);
  await expect(getCode(page)).toBeEnabled(); await expect(chosen(page)).toHaveValue(unlimited.id);
  await getCode(page).click(); await expect(codeCard(page)).toContainText('$2.00');
  expect(desk.codes.map(item => item.bundleId)).toEqual([unlimited.id]);
});

for (const [code, status] of [['bundle_unavailable', 404], ['site_or_bundle_unavailable', 409], ['time_only_unavailable', 409], ['agent_checkout_claimed', 409], ['agent_checkout_expired', 409], ['agent_checkout_unavailable', 409], ['agent_checkout_terms_mismatch', 409]] as const)
  test(`an order refused with ${code} leaves nothing to continue`, async ({ page, appURL }) => {
    await nativeApp(page, ({ path, method }) => path === '/api/orders' && method === 'POST' ? reply({ error: code }, status) : null);
    await openCheckout(page, appURL); await pay(page).click();
    await expect(page.getByText('Nothing was charged.', { exact: false })).toBeVisible();
    await expect(page.getByText('You have an unfinished checkout', { exact: false })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Bundle', exact: true })).toBeEnabled();
    expect(await saved(page, ':purchase-details') + await saved(page, ':order:flex')).toBe(0);
  });
for (const [code, status] of [['idempotency_conflict', 409], ['unavailable', 503], ['bundle_unavailable', 503]] as const)
  test(`an order answered with ${status} ${code} keeps its saved request`, async ({ page, appURL }) => {
    const requests = await nativeApp(page, ({ path, method }) => path === '/api/orders' && method === 'POST' ? reply({ error: code }, status) : null);
    await openCheckout(page, appURL); await pay(page).click();
    await expect(page.getByRole('heading', { name: 'You have an unfinished checkout' })).toBeVisible();
    await page.getByRole('button', { name: 'Continue saved checkout' }).click();
    await expect.poll(() => sent(requests, 'POST', '/api/orders').length).toBe(2);
    expect(new Set(sent(requests, 'POST', '/api/orders').map(request => request.idempotencyKey)).size).toBe(1);
    expect(await saved(page, ':purchase-details') + await saved(page, ':order:flex')).toBe(2);
  });

test('a late payment status cannot replace a successful cancel', async ({ page, appURL }) => {
  let release!: () => void, reads = 0; const late = new Promise<void>(resolve => { release = resolve; });
  await nativeApp(page, async ({ path, method }) => {
    // Left open when the app was closed: nobody knows that anything was sent, so it can be cancelled.
    if (path === '/api/orders' && method === 'GET') return reply({ customerId, orders: [order] });
    if (path === `/api/orders/${orderId}/status`) { if (++reads > 1) await late; return reply(statusOf([{ state: 'pending' }])); }
    if (path === `/api/orders/${orderId}/expire-unused`) return reply({ orderId, state: 'expired_unused', safeToRequote: true, replayed: false });
    return null;
  });
  await openCheckout(page, appURL);
  await expect.poll(() => reads, { timeout: 15_000 }).toBeGreaterThan(1);
  await page.getByRole('button', { name: 'Cancel this unpaid checkout' }).click();
  const cancelled = page.getByText('Your unpaid checkout was cancelled. Nothing was charged.', { exact: false });
  await expect(cancelled).toBeVisible();
  release(); await page.waitForTimeout(500);
  await expect(cancelled).toBeVisible();
  await expect(page.getByText('The order does not match the saved agent checkout.', { exact: false })).toHaveCount(0);
});

test('a card payment that never reached the provider can be tried again for the same order', async ({ page, appURL }) => {
  const requests = await nativeApp(page, ({ path, method }) => {
    if (path === '/api/orders' && method === 'POST') return reply({ order }, 201);
    if (path === `/api/orders/${orderId}/checkout`) return reply({ attemptId, state: 'failed', failureCode: null, redirectUrl: null, simulation: false, stripe: null });
    if (path === `/api/orders/${orderId}/status`) return reply(statusOf([{ state: 'failed', failureCode: null }]));
    if (path === `/api/orders/${orderId}/expire-unused`) return reply({ orderId, state: 'expired_unused', safeToRequote: true, replayed: false });
    return null;
  });
  const notStarted = page.getByText('The payment did not go through. Nothing was charged. Try again, or cancel this checkout.', { exact: true });
  await openCheckout(page, appURL); await pay(page).click();
  await expect(notStarted).toBeVisible();
  await expect(page.getByText('Do not pay again', { exact: false }).filter({ visible: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Check payment now' }).click();
  await expect(notStarted).toBeVisible();
  await page.getByRole('button', { name: 'Continue saved checkout' }).click();
  await expect.poll(() => sent(requests, 'POST', `/api/orders/${orderId}/checkout`).length).toBe(2);
  expect(new Set(sent(requests, 'POST', `/api/orders/${orderId}/checkout`).map(request => request.idempotencyKey)).size).toBe(2);
  expect(new Set(sent(requests, 'POST', '/api/orders').map(request => request.idempotencyKey)).size).toBe(1);
  await expect(notStarted).toBeVisible();
  await page.getByRole('button', { name: 'Cancel this unpaid checkout' }).click();
  await expect(page.getByText('Your unpaid checkout was cancelled.', { exact: false })).toBeVisible();
});

test('a member whose session ended can continue as a guest', async ({ page, appURL }) => {
  let signedOut = false;
  const requests = await nativeApp(page, ({ path, method }) => {
    if (path !== '/api/session') return null;
    if (method === 'DELETE') { signedOut = true; return reply(null, 204); }
    return signedOut ? reply({ error: 'not_authenticated' }, 401) : reply({ error: 'onesa_sign_in_required' }, 401);
  });
  await page.goto(appURL); await openAccount(page);
  await expect(page.getByText('You are signed out. Sign in to see your purchases, or continue without signing in.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Continue without signing in', exact: true }).click();
  // Going on as a guest leaves Account, unlike "Sign out".
  await expect(navigation(page)).toBeVisible();
  expect(sent(requests, 'DELETE', '/api/session')).toHaveLength(1);
  await openAccount(page);
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue without signing in' })).toHaveCount(0);
});

const here = { siteId: site.id, nasId: '11111111-1111-4111-8111-111111111111', siteName: 'Here', name: 'Router A', loginUrl: 'https://login.pasofi.mobile.onesa.eu/login' };
const earlier = { siteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', nasId: '22222222-2222-4222-8222-222222222222', siteName: 'Earlier place', name: 'Router B', loginUrl: 'https://login.pasofi.mobile.onesa.eu/login' };
/** The router's sign-in page. It answers here, and keeps what the app sends to it. */
async function routerPage(page: Page) {
  const received: string[] = [];
  await page.route('https://login.pasofi.mobile.onesa.eu/**', route => { received.push(route.request().postData() ?? ''); return route.fulfill({ contentType: 'text/html', body: '<h1>You are online</h1>' }); });
  return received;
}
async function hotspots(page: Page, appURL: string, { joinedMinutesAgo, startedMinutesAgo }: { joinedMinutesAgo?: number; startedMinutesAgo: number | null }) {
  const state = { ended: startedMinutesAgo === null };
  const requests = await nativeApp(page, ({ path, data }) => {
    if (path === '/api/network/sites') return reply({ accessPoints: [here, earlier] });
    if (path === '/api/network/disconnect') { state.ended = true; return reply({ status: 'disconnecting' }); }
    if (path === '/api/network/credentials') { const input = JSON.parse(data!); return reply({ siteId: input.siteId, nasId: input.nasId, username: 'fixture-user', password: 'fixture-only', expiresAt: inFuture(110_000), loginUrl: here.loginUrl }); }
    if (path.startsWith('/api/usage') && !path.includes('activity')) {
      const snapshot = usageSnapshot('1000000000');
      if (!state.ended) { snapshot.connectivity = 'recent_accounting'; snapshot.session = { grantId: attemptId, entitlementId: attemptId, siteId: earlier.siteId, nasId: earlier.nasId, state: 'active', connected: true, issuedAt: inFuture(-startedMinutesAgo! * 60_000), deadline: inFuture(3600_000), lastAccountingAt: new Date().toISOString(), reservedBytes: '1000000000', chargedBytes: '0', reservationOutstandingBytes: '0', disconnectRequested: false, accountingStale: false, accountingAnomaly: false }; }
      return reply(snapshot);
    }
    return null;
  });
  await page.goto(appURL);
  if (joinedMinutesAgo !== undefined) await page.evaluate(value => localStorage.setItem('pasofi.hotspotHint.v1', value), JSON.stringify({ nas: here.nasId, at: Date.now() - joinedMinutesAgo * 60_000 }));
  return requests;
}
const openWifi = async (page: Page) => {
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
};
const hint = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('pasofi.hotspotHint.v1') ?? 'null')?.nas);
test('moving Wi-Fi to this phone uses the hotspot it is at, not the earlier connection’s', async ({ page, appURL }) => {
  const requests = await hotspots(page, appURL, { joinedMinutesAgo: 1, startedMinutesAgo: 30 }), received = await routerPage(page);
  await openAccount(page); await openWifi(page);
  await page.getByRole('button', { name: 'Move my Wi-Fi to this phone' }).click();
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible(); expect(received).toHaveLength(1); await page.goBack();
  expect(sent(requests, 'POST', '/api/network/credentials').map(request => JSON.parse(request.data!).nasId)).toEqual([here.nasId]);
  expect(await hint(page)).toBe(here.nasId);
});
test('a connection made after the last known hotspot replaces it', async ({ page, appURL }) => {
  await hotspots(page, appURL, { joinedMinutesAgo: 30, startedMinutesAgo: 1 });
  await openAccount(page); await openWifi(page);
  await expect(page.locator('.connection-state')).toHaveText('Your bundle is in use');
  await expect.poll(() => hint(page)).toBe(earlier.nasId);
});
test('a sign-in prepared at another hotspot gives way to the one joined since', async ({ page, appURL }) => {
  await hotspots(page, appURL, { joinedMinutesAgo: 0, startedMinutesAgo: null });
  // Prepared a minute ago; the phone has joined another hotspot since.
  await page.evaluate(value => sessionStorage.setItem('pamofi.networkRequest.v1', value), JSON.stringify({ customerId, siteId: earlier.siteId, nasId: earlier.nasId, key: attemptId, preparedAt: Date.now() - 60_000 }));
  await openAccount(page); await openWifi(page);
  await expect(page.getByRole('combobox', { name: 'Where are you?' })).toHaveValue(here.nasId);
});
test('a sign-in prepared days ago no longer says where the phone is', async ({ page, appURL }) => {
  await hotspots(page, appURL, { startedMinutesAgo: null });
  await page.evaluate(value => sessionStorage.setItem('pamofi.networkRequest.v1', value), JSON.stringify({ customerId, siteId: earlier.siteId, nasId: earlier.nasId, key: attemptId, preparedAt: Date.now() - 3 * 86_400_000 }));
  await openAccount(page); await openWifi(page);
  const choice = page.getByRole('combobox', { name: 'Where are you?' }); await expect(choice).toBeEnabled(); await expect(choice).toHaveValue('');
});
test('the disconnecting message goes once the connection has ended', async ({ page, appURL }) => {
  await hotspots(page, appURL, { startedMinutesAgo: 5 });
  await openAccount(page); await openWifi(page);
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.locator('.connection-state')).toHaveText('Not connected');
  await expect(page.getByText('Disconnecting. This usually takes under a minute.', { exact: true })).toHaveCount(0);
});

test('Help shows only the contact card while AI chat is switched off', async ({ page, appURL }) => {
  await nativeApp(page);
  await page.goto(appURL);
  await page.getByRole('button', { name: 'Help', exact: true }).click();
  const help = page.getByRole('region', { name: 'Need a hand?', exact: true });
  await expect(help.getByRole('link', { name: 'Chat on WhatsApp', exact: true })).toBeVisible();
  await expect(page.getByText('AI ASSISTANT', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check AI availability' })).toHaveCount(0);
});

test('the page shown when the router cannot open works alone and leads back into the app', async ({ page, appURL }) => {
  await nativeApp(page);
  const response = await page.goto(appURL + '/wifi-help.html');
  expect(await response!.text()).not.toMatch(/<script|https?:\/\/|password/i);
  await expect(page.getByRole('heading', { name: 'Join PasoFi Wi-Fi first' })).toBeVisible();
  await expect(page.getByText('Turn off mobile data', { exact: false })).toBeVisible();
  await page.getByRole('link', { name: 'Return to PasoFi' }).click();
  // Straight back to where Connect to Wi-Fi is, and only once.
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi' }).first()).toBeVisible();
  await expect.poll(() => new URL(page.url()).hash).toBe('');
});

const approvalCode = 'PP261226.1327.P50037';
const ecocashMethod = { enabled: true, methods: [], manualMethods: [{ code: 'ECOCASH_MANUAL', name: 'EcoCash', currency: 'USD', minMinor: 50, maxMinor: 50000 }] };
function ecocashAccount(start: { state: string; exists?: boolean }) {
  const now = { state: start.state, exists: !!start.exists, code: null as string | null, submittedAt: null as string | null };
  const manual = () => ({ state: now.state, amountMinor: 100, currency: 'USD', number: '0771234567', name: 'PasoFi Example', open: true, hours: null, code: now.code, reason: null, submittedAt: now.submittedAt, submissionsLeft: 5 });
  const second = { ...order, id: '99999999-9999-4999-8999-999999999999', bundle_id: 'plus', price_minor: 300 };
  const respond = ({ path, method, data }: Sent): Reply | null => {
    if (path === '/api/capabilities') return reply({ ...capabilities, ecocashManual: true, ecocashManualReview: true });
    if (path.startsWith('/api/payments/methods')) return reply(ecocashMethod);
    if (path === '/api/orders' && method === 'GET') return reply({ customerId, orders: now.exists ? [{ ...order, ecocash_manual_state: now.state }] : [] });
    if (path === '/api/orders' && method === 'POST') { const other = JSON.parse(data ?? '{}').bundleId === 'plus'; if (!other) now.exists = true; return reply({ order: other ? second : order }, 201); }
    if (path === `/api/orders/${orderId}/checkout`) return reply({ attemptId, state: 'pending', redirectUrl: null, simulation: false, ecocashManual: manual() });
    if (path === `/api/orders/${orderId}/ecocash-code`) { now.state = 'to_check'; now.code = JSON.parse(data ?? '{}').code; now.submittedAt = inFuture(0); return reply({ ecocashManual: manual() }); }
    if (path === `/api/orders/${orderId}/status`) return reply(now.state === 'confirmed' ? statusOf([{ state: 'succeeded' }], { entitlementId: '11111111-1111-4111-8111-111111111111', fulfillmentState: 'fulfilled', ecocashManual: manual() }) : statusOf([{ state: 'pending' }], { ecocashManual: manual() }));
    return null;
  };
  return { now, respond };
}
test('the app shows how to send EcoCash and adds the bundle once the code is checked', async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const account = ecocashAccount({ state: 'awaiting_code' }), requests = await nativeApp(page, account.respond);
  await openCheckout(page, appURL); await pay(page).click();
  await expect(page.getByText('Send $1.00 with EcoCash')).toBeVisible(); await expect(page.getByText('077 123 4567')).toBeVisible();
  await expect(page.getByRole('button', { name: /Continue/ })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('app-ecocash-send.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByLabel('Approval code').fill(`Approval Code: ${approvalCode}. New wallet balance: USD 7.42`); await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('We are checking your payment.')).toBeVisible();
  expect(sent(requests, 'POST', `/api/orders/${orderId}/ecocash-code`).map(request => request.data)).toEqual([JSON.stringify({ code: approvalCode })]);
  account.now.state = 'confirmed'; await page.getByRole('button', { name: 'Check payment now' }).click();
  await expect(page.getByText('Your bundle is ready', { exact: false })).toBeVisible();
});
test('the app closed while paying opens again at the approval code', async ({ page, appURL }) => {
  const account = ecocashAccount({ state: 'awaiting_code' }), requests = await nativeApp(page, account.respond);
  await openCheckout(page, appURL); await pay(page).click(); await expect(page.getByLabel('Approval code')).toBeVisible();
  await closedBySystem(page); await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByLabel('Approval code')).toBeVisible(); await expect(page.getByText('Your earlier payment is still open.', { exact: false })).toHaveCount(0);
  await page.getByLabel('Approval code').fill(approvalCode); await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('We are checking your payment.')).toBeVisible(); expect(sent(requests, 'POST', '/api/orders')).toHaveLength(1);
});
test('a code that is being checked does not block another purchase in the app', async ({ page, appURL }) => {
  const account = ecocashAccount({ state: 'to_check', exists: true }), requests = await nativeApp(page, account.respond);
  await page.goto(appURL); await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  const banner = page.getByRole('button', { name: /We are checking your EcoCash payment/ }); await expect(banner).toBeVisible();
  await banner.click(); await expect(page.getByText('We are checking your payment.')).toBeVisible();
  await page.getByRole('button', { name: 'Buy another bundle' }).click(); await expect(banner).toBeVisible();
  await expect(pay(page)).toBeEnabled(); await pay(page).click();
  await expect.poll(() => sent(requests, 'POST', '/api/orders').length).toBe(1);
});

test('without an account the app offers one account button and a new password, and never "Sign out"', async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests = await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest: true }) : null);
  await page.goto(appURL); await openAccount(page);
  const signIn = page.getByRole('region', { name: 'Sign up or sign in', exact: true });
  // The profile, like everything else on Account, is for a signed-in customer.
  await expect(page.locator('.customer-profile-card')).toHaveCount(0);
  await expect(signIn.getByText('If you bought something in this app, sign up to keep it.', { exact: true })).toBeVisible();
  await expect(signIn.getByRole('button')).toHaveText(['Sign up or sign in', 'Forgot password?']);
  await expect(signIn.getByRole('link')).toHaveCount(0);
  for (const name of ['Sign up or sign in', 'Forgot password?']) await expect(signIn.getByRole('button', { name, exact: true })).toBeEnabled();
  await expect(page.getByRole('main').getByText(/sign(ed)? out/i)).toHaveCount(0);
  // Nothing to write down, and nothing that could throw the purchases away.
  await expect(page.getByRole('main').getByText(/recover|account reference|remove purchases|delete/i)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('account-without-sign-in.png'), fullPage: true });
  expect(sent(requests, 'DELETE', '/api/session')).toHaveLength(0);
  expect(requests.some(request => request.path.startsWith('/api/recovery'))).toBe(false);
});

for (const platform of ['ios', 'android'] as const) test(`${platform}: Account reminds a new customer to confirm the email, and buying never does`, async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const unconfirmedEmail = 'new.customer@example.test', answers = [503, 202];
  const requests = await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest: false, unconfirmedEmail })
    : path === '/api/recovery/status' ? reply({ authentication: 'onesa', closure: 'in-app', recoveryKey: 'available', configured: false })
    : path === '/api/onesa/verification-email' ? (status => reply(status === 202 ? { accepted: true } : { error: 'verification_resend_unavailable' }, status))(answers.shift()!) : null, { platform });
  await openCheckout(page, appURL);
  await expect(page.getByText(/Confirm your email|new\.customer@example\.test/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to bundles', exact: true }).click();
  await expect(page.getByText('To use your bundle on another device, sign in there.', { exact: false })).toBeVisible();
  await expect(page.getByText(/Confirm your email|new\.customer@example\.test|One active connection/)).toHaveCount(0);
  await openAccount(page);
  const card = page.getByRole('region', { name: 'Confirm your email', exact: true }), send = card.getByRole('button', { name: 'Send a new email', exact: true });
  await expect(card.locator('p').first()).toHaveText(`We sent a link to ${unconfirmedEmail}. Open it when you have internet, within 7 days of signing up, so you can keep signing in.`);
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  expect(sent(requests, 'POST', '/api/onesa/verification-email')).toHaveLength(0);
  await send.click();
  await expect(card.getByRole('status')).toHaveText('A new email could not be sent right now. Try again in a few minutes.');
  await send.click();
  await expect(card.getByRole('status')).toHaveText('Look for our email in a few minutes, and in your spam folder too. We send at most one every ten minutes.');
  await expect(send).toBeDisabled();
  expect(sent(requests, 'POST', '/api/onesa/verification-email').map(request => JSON.parse(request.data!))).toEqual([{ email: unconfirmedEmail }, { email: unconfirmedEmail }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain(unconfirmedEmail);
  await page.screenshot({ path: testInfo.outputPath('confirm-email.png'), fullPage: true });
  // Home and Connect to Wi-Fi name the seven days too, in one line, for a customer who never opens Account.
  const line = page.getByRole('complementary', { name: 'Confirm your email', exact: true });
  const asked = requests.length;
  await page.getByRole('button', { name: 'PasoFi home', exact: true }).click();
  await expect(line.locator('p').first()).toHaveText(`Confirm your email within 7 days of signing up, so you can keep signing in. The link is in our email to ${unconfirmedEmail}.`);
  // Home repeats what the account said last; it does not open the account to find out.
  expect(requests.slice(asked).some(request => request.path === '/api/session')).toBe(false);
  await line.scrollIntoViewIfNeeded(); await page.screenshot({ path: testInfo.outputPath('confirm-email-home.png') });
  await page.getByRole('region', { name: 'Quick actions' }).getByRole('button', { name: /Connect to/ }).click();
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
  answers.push(202);
  await line.getByRole('button', { name: 'Send a new email', exact: true }).click();
  await expect(line.getByRole('status')).toHaveText('Look for our email in a few minutes, and in your spam folder too. We send at most one every ten minutes.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

for (const [who, session] of [['a confirmed customer', { guest: false, email: 'customer@example.test' }], ['a guest', { guest: true, unconfirmedEmail: 'new.customer@example.test' }]] as const) test(`${who} sees no email reminder in the app, and learns where a voucher goes`, async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, ...session }) : null);
  await page.goto(appURL); await openAccount(page);
  await expect(page.getByRole('main').getByRole('button', { name: session.guest ? 'Sign up or sign in' : 'Sign out', exact: true })).toBeVisible();
  await expect(page.getByText('Confirm your email', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'PasoFi home', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Confirm your email', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).first().click();
  await expect(await voucherField(page)).toBeVisible();
  await expect(page.locator('#customer-voucher-help')).toHaveText(`Use the code on your voucher card or receipt. ${session.guest ? 'The bundle is saved on this device.' : 'The bundle goes on your account, so you can use it on all your devices.'} Its time starts when you first connect.`);
  const offer = page.locator('.customer-voucher-account'); await expect(offer).toHaveCount(session.guest ? 1 : 0);
  if (session.guest) { await expect(offer).toContainText('Want it on all your devices? Use an account before you redeem.'); await expect(offer.getByRole('button')).toHaveText(['Sign up or sign in']); }
});

test('a signed-in customer creates a recovery key in Account, sees it once and can replace it', async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const reference = 'synthetic-ref1', first = 'a'.repeat(43), second = 'b'.repeat(43);
  let version = 0;
  const requests = await nativeApp(page, ({ path }) => {
    if (path === '/api/recovery/status') return reply({ authentication: 'onesa', closure: 'in-app', recoveryKey: 'available', ...(version ? { configured: true, accountReference: reference, version } : { configured: false }) });
    if (path === '/api/recovery/setup') { version = 1; return reply({ accountReference: reference, recoveryKey: first }, 201); }
    if (path === '/api/recovery/rotate') { version++; return reply({ accountReference: reference, recoveryKey: second }); }
    return null;
  });
  await page.goto(appURL); await openAccount(page);
  const card = page.getByRole('region', { name: 'Keep your access recoverable', exact: true });
  await expect(card.getByText('Save an account reference and recovery key somewhere private. You need both to restore this account on another phone or in a browser. Never send the key to support or paste it into chat.', { exact: true })).toBeVisible();
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true }), closure = page.getByRole('region', { name: 'Delete your account', exact: true });
  expect((await signOut.boundingBox())!.y).toBeLessThan((await card.boundingBox())!.y);
  expect((await card.boundingBox())!.y).toBeLessThan((await closure.boundingBox())!.y);
  await card.getByRole('button', { name: 'Create recovery key', exact: true }).click();
  await expect(page.getByTestId('account-reference')).toHaveText(reference);
  await expect(page.getByTestId('recovery-key')).toHaveText(first);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]))).not.toContain(first);
  await page.screenshot({ path: testInfo.outputPath('recovery-key.png'), fullPage: true });
  // Leaving the screen forgets the key; only its reference can be read again.
  await page.getByRole('button', { name: 'PasoFi home', exact: true }).click(); await openAccount(page);
  await expect(card).toContainText(`Its account reference is ${reference}. If you did not save it, replace it.`);
  await expect(page.getByText(first)).toHaveCount(0);
  await card.getByRole('button', { name: 'Replace recovery key', exact: true }).click();
  expect(sent(requests, 'POST', '/api/recovery/rotate')).toHaveLength(0);
  await card.getByRole('button', { name: 'Create new key', exact: true }).click();
  await expect(page.getByTestId('recovery-key')).toHaveText(second);
  expect(JSON.parse(sent(requests, 'POST', '/api/recovery/rotate')[0].data!)).toEqual({ expectedVersion: 1 });
});

for (const holds of [false, true]) test(`Help opens the account with a recovery key${holds ? ', after asking a guest who bought something' : ''}`, async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.addInitScript(() => localStorage.setItem('pamofi.guestSessionRenewedAt', String(Date.now())));
  const member = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', reference = 'synthetic-ref1', key = 'a'.repeat(43);
  let opened = false;
  const requests = await nativeApp(page, request => {
    const { path, data } = request;
    if (path === '/api/recovery') { opened = JSON.parse(data!).recoveryKey === key; return opened ? reply({ customerId: member }) : reply({ error: 'invalid_recovery' }, 401); }
    if (path === '/api/session') return opened ? reply({ customerId: member, guest: false }) : holds ? reply({ customerId, guest: true }) : reply({ error: 'not_authenticated' }, 401);
    if (path === '/api/recovery/status') return reply({ authentication: 'onesa', closure: 'in-app', recoveryKey: 'sign-in-required', configured: true, accountReference: reference, version: 1 });
    if (path.startsWith('/api/customer/invoices')) return reply({ invoices: [] });
    if (opened) return JSON.parse(JSON.stringify(account(request)).replaceAll(customerId, member)) as Reply;
    return !opened && !holds && /^\/api\/(usage|access|orders)/.test(path) ? reply({ error: 'not_authenticated' }, 401) : null;
  });
  await page.goto(appURL);
  await page.getByRole('button', { name: 'Help', exact: true }).click();
  await page.getByRole('searchbox').fill('recovery key');
  await page.getByText('I cannot use my email or password any more. How do I get back into my account?', { exact: true }).click();
  await page.getByRole('button', { name: 'Use a recovery key', exact: true }).click();
  const heading = page.getByRole('heading', { name: 'Use a recovery key', exact: true }), open = page.getByRole('button', { name: 'Open my account', exact: true });
  await expect(heading).toBeFocused();
  // Android Back returns to the answer it was opened from.
  await page.evaluate(() => (window as any).pressBack());
  await expect(heading).toHaveCount(0);
  await expect(page.getByRole('searchbox')).toBeVisible();
  await page.getByRole('searchbox').fill('recovery key');
  await page.getByText('I cannot use my email or password any more. How do I get back into my account?', { exact: true }).click();
  await page.getByRole('button', { name: 'Use a recovery key', exact: true }).click();
  await page.getByLabel('Account reference').fill(reference);
  await page.getByLabel('Recovery key', { exact: true }).fill('c'.repeat(43));
  await page.screenshot({ path: testInfo.outputPath('use-recovery-key.png') });
  await open.click();
  if (holds) {
    await expect(page.getByRole('alert')).toContainText('If you open another account, you can no longer reach that purchase.');
    expect(sent(requests, 'POST', '/api/recovery')).toHaveLength(0);
    await page.getByRole('button', { name: 'Open the account anyway', exact: true }).click();
  }
  await expect(page.getByRole('alert')).toHaveText('The reference and key do not match. Check both and try again.');
  // Exactly what "Copy both" copied, pasted into one field.
  await page.getByLabel('Recovery key', { exact: true }).fill('');
  await page.getByLabel('Account reference').fill('');
  await page.evaluate(text => document.execCommand('insertText', false, text), `PasoFi account reference: ${reference}\nPasoFi recovery key: ${key}`);
  await expect(page.getByLabel('Account reference')).toHaveValue(reference);
  await expect(page.getByLabel('Recovery key', { exact: true })).toHaveValue(key);
  await open.click();
  if (holds) await page.getByRole('button', { name: 'Open the account anyway', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your PasoFi account', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await expect(page.getByText('You opened this account with your recovery key.', { exact: false })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Keep your access recoverable', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Delete your account', exact: true })).toHaveCount(0);
  expect(JSON.parse(sent(requests, 'POST', '/api/recovery').at(-1)!.data!)).toEqual({ accountReference: reference, recoveryKey: key });
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]))).not.toContain(key);
});

test('a sign-out that could not finish stays on Account and can be repeated', async ({ page, appURL }) => {
  let offline = true, signedOut = false;
  const requests = await nativeApp(page, ({ path, method }) => {
    if (path === '/api/session' && method === 'DELETE') { if (offline) return reply({ error: 'service_unavailable' }, 503); signedOut = true; return reply(null, 204); }
    return signedOut && /^\/api\/(session|usage|access|orders|recovery)/.test(path) ? reply({ error: 'not_authenticated' }, 401) : null;
  });
  await page.goto(appURL); await openAccount(page);
  await expect(page.getByText('customer@example.test', { exact: true })).toBeVisible();
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true }), signOuts = () => sent(requests, 'DELETE', '/api/session').length;
  await signOut.click();
  await expect.poll(signOuts).toBe(1);
  await expect(page.locator('.feedback-problem')).toBeVisible();
  // It may have worked on the server, so the address is no longer shown and only signing out is offered.
  await expect(page.getByText('customer@example.test', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Sign up or sign in', exact: true })).toHaveCount(0);
  await expect(signOut).toBeEnabled();
  offline = false; await signOut.click();
  await expect.poll(signOuts).toBe(2);
  // Signed out for good: the app says so where the customer is, and offers the way back in.
  const signedOutText = page.getByText('You have signed out of PasoFi on this device.', { exact: true });
  await expect(signedOutText).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible(); await expect(navigation(page)).toHaveCount(0);
  await expect(page.locator('.feedback-problem')).toHaveCount(0); await expect(signOut).toHaveCount(0);
  await expect(page.getByText('customer@example.test', { exact: true })).toHaveCount(0);
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
  for (const name of ['Sign up or sign in', 'Forgot password?']) await expect(page.getByRole('button', { name, exact: true })).toBeEnabled();
  // The message belongs to that moment; opening Account again only shows that nobody is signed in.
  await page.getByRole('button', { name: 'PasoFi home', exact: true }).click(); await openAccount(page);
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
  await expect(signedOutText).toHaveCount(0); await expect(signOut).toHaveCount(0);
});

test('Sign out finishes even while a session check is under way', async ({ page, appURL }) => {
  let signedOut = false, reading = 0, hold = false;
  await nativeApp(page, async ({ path, method }) => {
    if (path === '/api/session' && method === 'DELETE') { await new Promise(resolve => setTimeout(resolve, 500)); signedOut = true; return reply(null, 204); }
    if (path === '/api/session' && hold) { reading++; await new Promise(resolve => setTimeout(resolve, 3_000)); }
    return signedOut && /^\/api\/(session|usage|access|orders|recovery)/.test(path) ? reply({ error: 'not_authenticated' }, 401) : null;
  });
  await page.goto(appURL); await openAccount(page);
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  await expect(signOut).toBeEnabled(); hold = true;
  // Opening the screen again starts its own check.
  await page.getByRole('button', { name: 'PasoFi home', exact: true }).click(); await openAccount(page);
  await expect(signOut).toBeEnabled(); await expect.poll(() => reading).toBeGreaterThan(0);
  await signOut.click();
  await expect(page.getByText('You have signed out of PasoFi on this device.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeEnabled(); await expect(signOut).toHaveCount(0);
});

const keepIt = 'Sign up now, so this bundle also works at the hotspot when your free minutes are over.', staysHere = 'This bundle works only here, where you bought it. Next time, sign in before you buy.';
test('a guest whose session has ended can redeem a voucher on the same screen and sign in with it', async ({ page, appURL }) => {
  const next = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', redeemed = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  let owner: string | null = customerId;
  const issuer = 'https://id.pasofi.test/';
  await page.route(issuer + '**', route => route.abort());
  await page.addInitScript(() => localStorage.setItem('pamofi.guestSessionRenewedAt', String(Date.now())));
  await nativeApp(page, ({ path, method }) => {
    if (path === '/api/onesa/availability') return reply({ origin: apiOrigin, native: { issuer, audience: apiOrigin, ios: null, android: 'pasofi_customer_test_client', connection: 'pasofi-customers', claimGuest: true } });
    if (path === '/api/session' && method === 'POST') owner = next;
    if (!owner && /^\/api\/(session|usage|access|recovery)/.test(path)) return reply({ error: 'not_authenticated' }, 401);
    if (path === '/api/session') return reply({ customerId: owner, guest: true });
    if (path === '/api/vouchers/redeem') return reply({ entitlementId: redeemed, replayed: false });
    if (path.startsWith('/api/usage?view=activity')) return reply({ customerId: owner, asOf: new Date().toISOString(), scope: 'session', availability: 'none', session: null });
    if (path.startsWith('/api/usage')) return reply(usageSnapshot('0', { customerId: owner! }));
    if (path.startsWith('/api/access')) return reply({ customerId: owner, entitlements: [], hasMore: false, nextOffset: null });
    return null;
  });
  await page.goto(appURL); await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  const accountNavigation = page.getByRole('navigation', { name: 'Account navigation' });
  await expect(page.getByTestId('live-usage')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Usage history', exact: true })).toHaveCount(0);
  await accountNavigation.getByRole('button', { name: 'Account', exact: true }).click();
  const signIn = page.getByRole('region', { name: 'Sign up or sign in', exact: true });
  await expect(signIn).toBeVisible();
  owner = null; await page.evaluate(() => (window as any).pressBack({ canGoBack: true }));
  await page.getByRole('button', { name: 'PasoFi home', exact: true }).click();
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await (await voucherField(page)).fill('ABCDEFGH23456789');
  await page.getByRole('button', { name: /^Redeem/ }).last().click();
  await expect.poll(() => owner).toBe(next);
  // The reminder after a purchase leads straight to sign-up; Account still offers its own way in.
  const reminder = page.getByRole('complementary').filter({ hasText: keepIt });
  await expect(reminder).toBeVisible(); await reminder.getByRole('button', { name: 'Sign up', exact: true }).click();
  const signUp = page.getByRole('region', { name: 'Create your PasoFi account', exact: true });
  await expect(signUp.getByText('What you bought in this app is added to it.', { exact: false })).toBeVisible();
  // The page was asked for at once. When it cannot open, the customer can try again right here.
  await expect(signUp.getByRole('status')).toHaveText('The sign-up page could not be opened.');
  await expect(signUp.getByRole('button', { name: 'Sign up', exact: true })).toBeEnabled();
  await accountNavigation.getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.locator('.customer-profile-card')).toHaveCount(0);
  await expect(signIn.getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
});

for (const [who, guest] of [['a member is never', false], ['a guest is still', true]] as const) test(`${who} reminded to sign up when the account cannot be read after redeeming`, async ({ page, appURL }) => {
  let redeemed = false;
  await page.addInitScript(() => localStorage.setItem('pamofi.guestSessionRenewedAt', String(Date.now())));
  await nativeApp(page, ({ path }) => {
    if (path === '/api/session') return redeemed ? reply({ error: 'service_unavailable' }, 503) : reply({ customerId, guest, ...(guest ? {} : { email: 'customer@example.test' }) });
    if (path === '/api/vouchers/redeem') { redeemed = true; return reply({ entitlementId: attemptId, replayed: false }); }
    return null;
  });
  await page.goto(appURL); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await (await voucherField(page)).fill('ABCDEFGH23456789');
  await page.getByRole('button', { name: /^Redeem/ }).last().click();
  await expect(page.getByText('Voucher redeemed.', { exact: false })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
  const reminder = page.getByText(keepIt, { exact: true });
  await expect(reminder).toHaveCount(guest ? 1 : 0);
  // It belongs to the bundle just added, so History does not repeat it.
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your activity', exact: true })).toBeVisible();
  await expect(reminder).toHaveCount(0);
});
for (const known of [false, true]) test(`after redeeming without an account, the way to connect comes first and the sentence for ${known ? 'a phone that knows an account' : 'a new customer'} directly under it`, async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest: true }) : path === '/api/network/sites' ? reply({ accessPoints: [here] })
    : path === '/api/vouchers/redeem' ? reply({ entitlementId: attemptId, replayed: false }) : null);
  await page.addInitScript(known => { localStorage.setItem('pamofi.guestSessionRenewedAt', String(Date.now())); if (known) localStorage.setItem('pasofi.accountKnown', '1'); }, known);
  await page.goto(appURL); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await (await voucherField(page)).fill('ABCDEFGH23456789'); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).last().click();
  const connect = page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }), reminder = page.getByRole('complementary').filter({ hasText: known ? staysHere : keepIt });
  await expect(connect).toBeVisible(); await expect(reminder).toBeVisible();
  const above = (await connect.boundingBox())!, below = (await reminder.boundingBox())!;
  expect(below.y).toBeGreaterThanOrEqual(above.y + above.height); expect(below.y - above.y - above.height).toBeLessThan(40);
  // Someone who has an account still finds the way in, for a second person on this phone.
  await expect(reminder.getByRole('button')).toHaveText(['Sign up']); await expect(reminder.getByRole('button')).toHaveClass(known ? 'text-button' : 'secondary');
  await expect(page.getByText(known ? keepIt : staysHere)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('after-redeeming.png'), fullPage: true });
});

test('the usage history is read again when a new connection starts to count', async ({ page, appURL }) => {
  let connected = false, counted = false;
  const session = { grantId: '99999999-9999-4999-8999-999999999999', siteId: '88888888-8888-4888-8888-888888888888', siteName: 'Garden hotspot', state: 'active', issuedAt: new Date().toISOString(), closedAt: null, lastAccountingAt: new Date().toISOString(), connected: true };
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest: false, email: 'customer@example.test' })
    : path.startsWith('/api/usage?view=activity') ? reply({ customerId, asOf: new Date().toISOString(), scope: 'account', lifetimeAccountedBytes: counted ? '1000000' : '0', sessions: connected ? [{ ...session, chargedBytes: counted ? '1000000' : '0' }] : [], hasMore: false, nextOffset: null })
    : path.startsWith('/api/usage') && connected ? reply({ ...usageSnapshot('1000000000'), connectivity: 'recent_accounting', session: { grantId: session.grantId, entitlementId: usageEntitlementId, siteId: session.siteId, state: 'active', issuedAt: session.issuedAt,
      deadline: inFuture(3600_000), lastAccountingAt: session.lastAccountingAt, reservedBytes: '1000000', chargedBytes: counted ? '1000000' : '0', reservationOutstandingBytes: counted ? '0' : '1000000', disconnectRequested: false, accountingAnomaly: false, accountingStale: false, connected: true } }) : null);
  await page.goto(appURL); await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByText('No usage yet.', { exact: true })).toBeVisible();
  // The router confirms the connection first and counts about a minute later.
  connected = true;
  await page.waitForTimeout(6_000);
  await expect(page.getByText('No usage yet.', { exact: true })).toBeVisible();
  counted = true;
  await expect(page.getByText('Garden hotspot', { exact: true })).toBeVisible({ timeout: 12_000 });
  await expect(page.getByText('No usage yet.', { exact: true })).toHaveCount(0);
});

const wifiReady = (path: string) => path === '/api/network/sites' ? reply({ accessPoints: [here] })
  : path === '/api/network/credentials' ? reply({ siteId: here.siteId, nasId: here.nasId, username: 'fixture-user', password: 'fixture-only', expiresAt: inFuture(110_000), loginUrl: here.loginUrl }) : null;
const connect = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
for (const minutes of [-5, 0, 5]) test(`one tap on Connect to Wi-Fi signs in at the hotspot when this phone's clock is ${minutes ? `${Math.abs(minutes)} minutes ${minutes > 0 ? 'fast' : 'slow'}` : 'right'}`, async ({ page, appURL }) => {
  const requests = await nativeApp(page, ({ path }) => wifiReady(path)), received = await routerPage(page);
  if (minutes) await page.clock.setFixedTime(Date.now() + minutes * 60_000);
  await page.goto(appURL); await openAccount(page); await openWifi(page);
  await connect(page).click();
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible();
  expect(received).toHaveLength(1); expect(new URLSearchParams(received[0]).get('username')).toBe('fixture-user');
  expect(sent(requests, 'POST', '/api/network/credentials')).toHaveLength(1);
});
test('the connection details wait until the sign-in page did not open', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => wifiReady(path)); const received = await routerPage(page), asked = () => page.evaluate(() => (window as any).asked);
  // The form is sent, but the router gives no page, so this one stays.
  await page.addInitScript(() => { (window as any).asked = 0; HTMLFormElement.prototype.requestSubmit = () => { (window as any).asked++; }; });
  await page.clock.install(); await page.goto(appURL); await openAccount(page); await openWifi(page);
  await connect(page).click(); await expect.poll(asked).toBe(1);
  const details = page.getByRole('heading', { name: 'Finish hotspot sign-in' }), again = page.getByRole('button', { name: 'Connect now →' });
  await expect(page.getByText('Signing you in to PasoFi Wi-Fi…', { exact: true })).toBeVisible(); await expect(details).toBeHidden(); await expect(again).toBeHidden();
  await page.clock.runFor(8_500);
  await expect(page.getByText('The Wi-Fi sign-in page could not open. Join the PasoFi Wi-Fi first, then try again or use the manual connection details below.', { exact: true })).toBeVisible();
  await expect(details).toBeVisible(); await expect(page.getByText('These details work for up to two minutes.', { exact: false })).toBeVisible();
  await expect(page.getByText(/Expires|password works until/i)).toHaveCount(0);
  await again.click(); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible(); expect(received).toHaveLength(1);
});
test('a sign-in that ends before its page opened leaves the button, not an old sentence', async ({ page, appURL }) => {
  let reachable = true; const requests = await nativeApp(page, ({ path }) => !reachable && path.startsWith('/api/') ? reply({ error: 'service_unavailable' }, 503) : wifiReady(path));
  await page.addInitScript(() => { HTMLFormElement.prototype.requestSubmit = () => {}; });
  await page.clock.install(); await page.goto(appURL); await openAccount(page); await openWifi(page);
  const signing = page.getByText('Signing you in to PasoFi Wi-Fi…', { exact: true }), details = page.getByRole('heading', { name: 'Finish hotspot sign-in' });
  await connect(page).click(); await expect(signing).toBeVisible();
  // The balance can no longer be confirmed, so the prepared details are put away.
  reachable = false; await page.clock.runFor(6_000); await expect(connect(page)).toBeDisabled(); await expect(signing).toHaveCount(0);
  reachable = true; await page.clock.runFor(30_000); await expect(connect(page)).toBeEnabled(); await expect(details).toHaveCount(0);
  // Details that are over take their sentence with them, too.
  await connect(page).click(); await expect(signing).toBeVisible(); await page.clock.runFor(8_500); await expect(details).toBeVisible();
  await page.clock.runFor(120_000); await expect(details).toHaveCount(0); await expect(page.getByText('The Wi-Fi sign-in page could not open.', { exact: false })).toHaveCount(0);
  await expect(connect(page)).toBeEnabled(); expect(new Set(sent(requests, 'POST', '/api/network/credentials').map(request => JSON.parse(request.data!).requestKey)).size).toBe(1);
});
test('on iPhone one tap opens the sign-in sheet, and the same button is back when it closes', async ({ page, appURL }) => {
  const keys: string[] = [];
  await nativeApp(page, ({ path, data }) => {
    if (path !== '/api/network/credentials') return wifiReady(path);
    keys.push(JSON.parse(data!).requestKey);
    // The first request is over by the time of the second tap.
    return keys.length === 2 ? reply({ error: 'credential_expired' }, 409) : wifiReady(path);
  }, { platform: 'ios', routerSheet: true });
  await page.goto(appURL); await openAccount(page); await openWifi(page);
  const sheets = () => page.evaluate(() => (window as any).sheets?.length ?? 0), details = page.getByRole('heading', { name: 'Finish hotspot sign-in' });
  await connect(page).click(); await expect.poll(sheets).toBe(1);
  await expect(connect(page)).toBeEnabled(); await expect(details).toHaveCount(0);
  await connect(page).click(); await expect.poll(sheets).toBe(2);
  expect(keys).toHaveLength(3); expect(keys[1]).toBe(keys[0]); expect(keys[2]).not.toBe(keys[0]);
  // A sheet that cannot open leaves a clear way on.
  await expect(connect(page)).toBeEnabled(); await page.evaluate(() => { (window as any).sheetFails = true; });
  await connect(page).click(); await expect(details).toBeVisible(); await expect(page.getByRole('button', { name: 'Connect now →' })).toBeEnabled();
  await expect(page.getByText('The Wi-Fi sign-in page could not open.', { exact: false })).toBeVisible();
});
test('a preparation kept from earlier is replaced by itself only once the service calls it over', async ({ page, appURL }) => {
  const keys: string[] = [], received = await routerPage(page);
  await nativeApp(page, ({ path, data }) => {
    if (path !== '/api/network/credentials') return wifiReady(path);
    keys.push(JSON.parse(data!).requestKey);
    return keys.length === 1 ? reply({ error: 'credential_expired' }, 409) : wifiReady(path);
  });
  await page.goto(appURL);
  // Prepared on a phone whose clock was an hour ahead.
  await page.evaluate(value => sessionStorage.setItem('pamofi.networkRequest.v1', value), JSON.stringify({ customerId, siteId: here.siteId, nasId: here.nasId, key: attemptId, preparedAt: Date.now() + 3_600_000 }));
  await openAccount(page); await openWifi(page); await connect(page).click();
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible(); expect(received).toHaveLength(1);
  expect(keys).toHaveLength(2); expect(keys[0]).toBe(attemptId); expect(keys[1]).not.toBe(attemptId);
});

test('Connect to Wi-Fi asks a signed-out customer once, and Account keeps its own sentence', async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await nativeApp(page, ({ path }) => /^\/api\/(session|usage|access|orders|recovery)/.test(path) ? reply({ error: 'not_authenticated' }, 401) : null);
  await page.goto(appURL); await openAccount(page);
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
  await openWifi(page);
  const main = page.getByRole('main');
  await expect(main.getByText('Sign up if you are new, or sign in to use your bundle on this phone.', { exact: true })).toBeVisible();
  await expect(main.getByText('You are not signed in.', { exact: true })).toHaveCount(0); await expect(main.getByText('Bring your data with you.')).toHaveCount(0);
  await expect(main.locator('button.primary')).toHaveText(['Sign up or sign in']);
  await page.screenshot({ path: testInfo.outputPath('my-wifi-signed-out.png'), fullPage: true });
  const browse = main.getByRole('button', { name: 'Browse bundles', exact: true });
  expect((await browse.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await browse.click(); await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeVisible();
});

for (const [who, owner] of [['nobody signed in', false], ['a purchase made here without an account', true]] as const) test(`an unreachable service offers one way on with ${who}`, async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/capabilities' ? reply({ error: 'unavailable' }, 503) : null);
  if (owner) await page.addInitScript(() => localStorage.setItem('pamofi.guestSessionRenewedAt', String(Date.now())));
  await page.goto(appURL); await openAccount(page);
  const hint = owner ? 'Turn on mobile data, sign up here, then turn it off and sign in in the PasoFi Wi-Fi window.' : 'If this phone is on PasoFi Wi-Fi, open Wi-Fi in your phone’s settings and choose PasoFi. The sign-in window opens there.';
  await expect(page.getByText(`PasoFi could not be reached. ${hint} You can still browse bundles and help.`, { exact: true })).toBeVisible();
  // The website needs the same connection, so it is not offered as a way round.
  await expect(page.getByRole('link', { name: /on the web/ })).toHaveCount(0); await expect(page.getByRole('main').getByRole('button', { name: 'Try again', exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: 'PasoFi home', exact: true }).click(); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByRole('main').getByRole('button', { name: 'Try again', exact: true })).toHaveClass(/primary/);
  await expect(page.getByRole('link', { name: /on the web/ })).toHaveCount(0);
});
test('a new session without an account is remembered for when the service cannot be reached', async ({ page, appURL }) => {
  let session = false;
  await nativeApp(page, ({ path, method }) => {
    if (path === '/api/session' && method === 'POST') { session = true; return reply({ customerId, guest: true }, 201); }
    if (!session && /^\/api\/(session|usage|access|orders|recovery)/.test(path)) return reply({ error: 'not_authenticated' }, 401);
    return path === '/api/session' ? reply({ customerId, guest: true }) : path === '/api/vouchers/redeem' ? reply({ entitlementId: attemptId, replayed: false }) : null;
  });
  const noted = () => page.evaluate(() => localStorage.getItem('pamofi.guestSessionRenewedAt'));
  await page.goto(appURL); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click(); expect(await noted()).toBeNull();
  await (await voucherField(page)).fill('ABCDEFGH23456789'); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).last().click();
  await expect(page.getByText('Voucher redeemed.', { exact: false })).toBeVisible(); expect(Number(await noted())).toBeGreaterThan(0);
});

// A guest pays or adds a voucher somewhere else, and the service ends the session in this app. A guest has no login to use again.
const elsewhere = 'This app no longer shows your bundle. Go to the window or phone where you last paid or added a voucher. If you made an account, sign in.';
const signedOut = 'You are signed out. Sign in to see your bundles.', expired = 'Your session or verification has expired. Sign in again to continue.';
async function endingSession(page: Page, { member = false } = {}) {
  const next = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  // `ends` is the request during which the session turns out to be over.
  const state = { who: customerId as string | null, ends: '', created: 0 };
  await page.route(url => url.hostname !== '127.0.0.1', route => route.abort());
  await nativeApp(page, request => {
    const { path, method } = request;
    if (path === '/api/session' && method === 'POST' && !state.who) { state.created++; state.who = next; return reply({ customerId: next, guest: true }, 201); }
    if (`${method} ${path}` === state.ends) { state.ends = ''; state.who = null; }
    if (!state.who && /^\/api\/(v2\/)?(session|usage|access|orders|recovery|customer|receipt-pairings|vouchers|network\/(session|credentials))/.test(path)) return reply({ error: 'not_authenticated' }, 401);
    if (path === '/api/session') return reply(member ? { customerId, guest: false, email: 'customer@example.test' } : { customerId: state.who, guest: true });
    if (path === '/api/network/sites') return reply({ accessPoints: [here] });
    if (path === '/api/receipt-pairings') return reply({ pairing });
    if (path === '/api/orders' && method === 'POST') return reply({ order });
    return state.who === next ? JSON.parse(JSON.stringify(account(request)).replaceAll(customerId, next)) as Reply : null;
  });
  return state;
}
async function saysWhere(page: Page) {
  await expect(page.getByText(elsewhere, { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(elsewhere, { exact: true })).toHaveCount(1);
  for (const other of [signedOut, expired]) await expect(page.getByText(other, { exact: true })).toHaveCount(0);
}
for (const task of ['Check usage', 'Connect to Wi-Fi']) test(`a guest whose session ends is told where the bundle is (${task})`, async ({ page, appURL }) => {
  const state = await endingSession(page), open = () => page.getByRole('button', { name: task, exact: true }).first().click();
  await page.goto(appURL); await open();
  await expect(task === 'Check usage' ? page.getByTestId('live-usage') : page.getByText('Not connected', { exact: true })).toBeVisible();
  state.who = null; await saysWhere(page);
  // The next opening says it too, until somebody starts here again.
  await closedBySystem(page); await open(); await saysWhere(page);
  await openCash(page, appURL); await page.getByRole('button', { name: 'Get a code for the agent' }).click();
  await expect(page.getByText(pairing.code, { exact: true })).toBeVisible(); expect(state.created).toBe(1);
  await page.getByRole('button', { name: 'PasoFi home', exact: true }).click(); await open();
  await expect(page.getByText(elsewhere, { exact: true })).toHaveCount(0);
});
test('a guest whose session ended while the app was closed is told when the app opens', async ({ page, appURL }) => {
  const state = await endingSession(page);
  await page.goto(appURL); await page.getByRole('button', { name: 'Check usage', exact: true }).click(); await expect(page.getByTestId('live-usage')).toBeVisible();
  state.who = null; await closedBySystem(page); await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await saysWhere(page);
  // A new phone is told nothing of the kind.
  await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); }); await page.reload(); await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible(); await expect(page.getByText(elsewhere, { exact: true })).toHaveCount(0);
});
for (const [what, ends] of [['order', 'POST /api/orders'], ['checkout', `POST /api/orders/${orderId}/checkout`], ['cash code', 'POST /api/receipt-pairings'], ['connection', 'POST /api/network/credentials']] as const) test(`a guest whose session ends with the ${what} itself is not asked to sign in again`, async ({ page, appURL }) => {
  const state = await endingSession(page), cash = what === 'cash code';
  const start = async () => { if (what === 'connection') await page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click(); else if (cash) await page.getByRole('button', { name: 'Get a code for the agent' }).click(); else await pay(page).click(); };
  if (what === 'connection') { await page.goto(appURL); await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).first().click(); await expect(page.getByText('Not connected', { exact: true })).toBeVisible(); }
  else await (cash ? openCash : openCheckout)(page, appURL);
  state.ends = ends; await start(); await saysWhere(page);
  for (const name of ['Continue saved checkout', 'Check payment now', 'Get my code again']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  // The same button starts afresh.
  if (what === 'connection') return;
  await start(); await expect(page.getByText(cash ? pairing.code : 'Order ffffffff', { exact: true })).toBeVisible();
  await expect(page.getByText(elsewhere, { exact: true })).toHaveCount(0); expect(state.created).toBe(1);
});
test('a signed-in customer is still told to sign in again when the session has ended', async ({ page, appURL }) => {
  const state = await endingSession(page, { member: true });
  await openCheckout(page, appURL); state.ends = `POST /api/orders/${orderId}/checkout`; await pay(page).click();
  await expect(page.getByText(expired, { exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: 'Continue saved checkout', exact: true })).toBeVisible();
  await page.evaluate(() => sessionStorage.clear()); state.who = customerId; await page.reload();
  await page.getByRole('button', { name: 'Check usage', exact: true }).click(); await expect(page.getByTestId('live-usage')).toBeVisible();
  state.who = null; await expect(page.getByText(signedOut, { exact: true })).toBeVisible({ timeout: 15_000 });
  await closedBySystem(page); await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible(); await expect(page.getByText(elsewhere, { exact: true })).toHaveCount(0);
});

test('a voucher sent without signal says that trying again is safe', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/vouchers/redeem' ? reply({ entitlementId: attemptId, replayed: true }) : null);
  await phoneCannotSave(page, 'request_failed', 'POST', '/api/vouchers/redeem');
  await page.goto(appURL); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await (await voucherField(page)).fill('ABCDEFGH23456789'); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).last().click();
  await expect(page.getByText('The voucher response could not be confirmed. Retrying the same voucher is safe and cannot create a second bundle.', { exact: true })).toBeVisible();
  await expect(page.getByText('temporarily unavailable', { exact: false })).toHaveCount(0);
});
test('a payment started without signal says that nothing is charged twice', async ({ page, appURL }) => {
  const requests = await nativeApp(page);
  await phoneCannotSave(page, 'request_failed', 'POST', '/api/orders');
  await openCheckout(page, appURL); await pay(page).click();
  await expect(page.getByText('We could not confirm this checkout. Your details are saved, so it is safe to continue it; you will not be charged twice.', { exact: true })).toBeVisible();
  expect(await saved(page, ':purchase-details')).toBe(1); expect(sent(requests, 'POST', '/api/orders')).toHaveLength(0);
});
test('a step without its own sentence says that the signal is gone', async ({ page, appURL }) => {
  await nativeApp(page);
  await page.goto(appURL);
  const texts = await page.evaluate(async () => {
    const { messageFor } = await import('/src/business.ts' as string), { ApiError } = await import('/src/api.ts' as string);
    return [messageFor(new ApiError(503, 'no_connection')), messageFor(new ApiError(503, 'service_unavailable'), 'Own sentence.'), messageFor(new ApiError(502, 'request_failed'), 'Own sentence.'),
      messageFor(new ApiError(401, 'invalid_handoff')), messageFor(new ApiError(401, 'staff_changed')), messageFor(new ApiError(403, 'forbidden')), messageFor(new ApiError(404, 'invalid_or_used'))];
  });
  expect(texts[0]).toBe('No connection. Check your signal and try again.');
  // An answer that did come back may have done its work, so it keeps the careful words.
  expect(texts[1]).toContain('A request may still have completed'); expect(texts[2]).toContain('A request may still have completed');
  expect(texts[3]).toBe('This sign-in code did not work. It may have expired or already been used. Create a new one on your other device.');
  expect(texts[4]).toBe('Your session or verification has expired. Sign in again to continue.');
  expect(texts[5]).toBe('Your account is not allowed to do this. If it should be, ask PasoFi or your administrator.');
  expect(texts[6]).toContain('Show the card or receipt to a PasoFi agent.');
});

test('scanning comes first, then the field with its button, and the keyboard leaves the button free', async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest: true }) : null);
  await page.goto(appURL); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  const field = page.getByLabel('Voucher code', { exact: true }), redeem = page.locator('.customer-voucher-form').getByRole('button', { name: 'Redeem voucher', exact: true }), bar = page.locator('.mobile-nav');
  const scan = page.getByRole('button', { name: 'Scan voucher', exact: true });
  await expect(scan).toBeVisible(); await expect(field).toHaveCount(0); expect((await scan.boundingBox())!.y).toBeLessThan(370);
  await page.screenshot({ path: testInfo.outputPath('voucher-scan.png') });
  await voucherField(page); await expect(field).toBeVisible(); await page.screenshot({ path: testInfo.outputPath('voucher.png') });
  const button = (await redeem.boundingBox())!; expect(button.y + button.height).toBeLessThan((await bar.boundingBox())!.y); expect((await field.boundingBox())!.y).toBeLessThan(370);
  await expect(page.getByText(/YOUR NEXT CONNECTION|SMALL CODES|A code away/)).toHaveCount(0);
  // The keyboard takes the lower half of the screen.
  await field.focus(); await page.setViewportSize({ width: 360, height: 430 }); await redeem.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('voucher-keyboard.png') });
  const place = (await redeem.boundingBox())!;
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.textContent, { x: place.x + place.width / 2, y: place.y + place.height - 4 })).toBe('Redeem voucher');
  expect(await bar.evaluate(element => getComputedStyle(element).position)).toBe('static');
  await page.setViewportSize({ width: 360, height: 740 }); expect(await bar.evaluate(element => getComputedStyle(element).position)).toBe('fixed');
});
test('a voucher code typed before signing up is still there afterwards, and gone after signing out', async ({ page, appURL }) => {
  let member = false, ended = false;
  await nativeApp(page, ({ path, method }) => {
    if (path !== '/api/session') return null;
    if (method === 'DELETE') { ended = true; return reply(null, 204); }
    return ended ? reply({ error: 'not_authenticated' }, 401) : reply(member ? { customerId, guest: false, email: 'customer@example.test' } : { customerId, guest: true });
  });
  await page.goto(appURL);
  const openVoucher = async () => { await page.getByRole('button', { name: 'PasoFi home', exact: true }).click(); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click(); };
  const field = page.getByLabel('Voucher code', { exact: true });
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click(); await (await voucherField(page)).fill('ABCDEFGH23456789');
  await page.locator('.customer-voucher-account').getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page.getByRole('region', { name: /^(Create your PasoFi account|Sign in)$/ })).toBeVisible(); await expect(field).toHaveCount(0);
  member = true; await openVoucher();
  await expect(field).toHaveValue('ABCDEFGH23456789'); await expect(page.locator('.customer-voucher-account')).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain('ABCDEFGH23456789');
  await anyNavigation(page).getByRole('button', { name: 'Account', exact: true }).click(); await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByText('You have signed out of PasoFi on this device.', { exact: true })).toBeVisible();
  await openVoucher(); await expect(await voucherField(page)).toHaveValue('');
});

test('the cash screen shows the code button first and says when the time starts right under it', async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await nativeApp(page, ({ path }) => path === '/api/capabilities' ? reply({ ...capabilities, paperCashReceipts: true }) : null);
  await openCash(page, appURL);
  const get = getCode(page), starts = page.getByText('Your bundle time starts when you first connect.', { exact: true });
  await expect(get).toBeEnabled(); await expect(page.locator('.customer-order-summary')).toBeHidden(); await expect(starts.filter({ visible: true })).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('cash.png') });
  const button = (await get.boundingBox())!, sentence = (await starts.boundingBox())!;
  expect(sentence.y).toBeGreaterThanOrEqual(button.y + button.height); expect(sentence.y + sentence.height).toBeLessThan((await page.locator('.mobile-nav').boundingBox())!.y);
  await page.getByText('How paying with cash works', { exact: true }).click();
  await expect(page.getByText('Ask the agent for a voucher card or a printed voucher. Keep its code private, then enter it under Redeem voucher on the PasoFi welcome page.', { exact: false })).toBeVisible();
  await expect(page.getByText(/For a private receipt/)).toHaveCount(0);
});

for (const guest of [true, false]) test(`before paying, ${guest ? 'someone without an account' : 'a signed-in customer'} reads where the bundle will work`, async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply(guest ? { customerId, guest } : { customerId, guest, email: 'customer@example.test' }) : path === '/api/capabilities' ? reply({ ...capabilities, invoices: true, invoiceEmail: false, invoiceSms: false }) : null);
  await openCheckout(page, appURL);
  await expect(page.locator('.summary-tile span')).toHaveText(`5 GB · 7 days · ${guest ? 'Works on this phone. Sign up to use it on all your devices.' : 'Works on all your devices, one at a time'}`);
  await expect(page.getByText('Download your invoice after paying.', { exact: true })).toHaveCount(guest ? 1 : 0);
  await expect(page.locator('.customer-payment-card').getByText(/History/)).toHaveCount(guest ? 0 : 1);
});

test('a bundle added on another device appears in the list by itself', async ({ page, appURL }) => {
  let bundles = 1; const added = '77777777-7777-4777-8777-777777777777';
  const balance = () => { const bytes = String(5000000000 * bundles), snapshot = usageSnapshot('0', { allowanceBytes: bytes, queuedBytes: bytes }); snapshot.totals.bundleCount = snapshot.queued.bundleCount = bundles; return snapshot; };
  const row = (id: string) => ({ id, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: inFuture(86400_000) });
  const requests = await nativeApp(page, ({ path }) => path.startsWith('/api/access') ? reply({ customerId, entitlements: [usageEntitlementId, added].slice(0, bundles).map(row), hasMore: false, nextOffset: null })
    : path.startsWith('/api/usage') && !path.includes('activity') ? reply(balance()) : null);
  await page.goto(appURL); await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  const rows = page.locator('[data-entitlement-id]'); await expect(rows).toHaveCount(1);
  await expect(page.getByRole('button', { name: /^Refresh (bundles|data balance)$/ })).toHaveCount(0);
  const lists = () => requests.filter(request => request.path.startsWith('/api/access')).length, before = lists();
  await page.waitForTimeout(6_000); expect(lists()).toBe(before);
  bundles = 2; await expect(rows).toHaveCount(2, { timeout: 12_000 }); expect(lists()).toBe(before + 1);
});

for (const scale of [1, 1.3, 1.5]) test(`the payment choices and the Home button stay whole with text at ${scale * 100} %`, async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await nativeApp(page); await page.goto(appURL);
  // What a larger text size in the phone's settings does to the app.
  const enlarge = () => page.evaluate(scale => { const all = [...document.querySelectorAll<HTMLElement>('body *')], sizes = all.map(element => parseFloat(getComputedStyle(element).fontSize)); all.forEach((element, index) => { element.style.fontSize = `${sizes[index] * scale}px`; }); }, scale);
  const browse = page.locator('.mobile-hero-button'); await expect(browse).toBeVisible(); await enlarge();
  const hero = (await page.locator('.mobile-hero').boundingBox())!, picture = (await page.locator('.mobile-hero-art').boundingBox())!, button = (await browse.boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual(hero.y + hero.height); expect(picture).toEqual(hero); expect(hero.height).toBeGreaterThanOrEqual(340); if (scale === 1) expect(hero.height).toBe(340);
  await page.screenshot({ path: testInfo.outputPath('home.png') });
  await page.reload(); await openCash(page, appURL); await enlarge();
  const choices = page.getByRole('navigation', { name: 'Payment options' }).getByRole('button'); await expect(choices).toHaveCount(2);
  for (const choice of await choices.all()) expect(await choice.evaluate(element => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight && getComputedStyle(element).textOverflow !== 'ellipsis')).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('choices.png') });
});

// A voucher is scanned, not typed, and a phone that is on PasoFi Wi-Fi is then
// connected without another tap. Synthetic evidence only.
const scannedCode = 'ABCDEFGHJKLMNPQR';
async function cameraShowing(page: Page, value: string | null, fails = '') {
  await page.addInitScript(({ value, fails }) => {
    (window as any).BarcodeDetector = class { static async getSupportedFormats() { return ['qr_code']; } async detect() { return value ? [{ rawValue: value }] : []; } };
    const getUserMedia = async () => {
      if (fails) throw new DOMException('no', fails);
      const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 640; canvas.getContext('2d')!.fillRect(0, 0, 480, 640);
      return canvas.captureStream(20);
    };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  }, { value, fails });
}
/** A guest without a bundle; the redeemed one is in the balance from `after` reads on. */
function redeeming({ sites = [here], after = 0 }: { sites?: (typeof here)[]; after?: number } = {}) {
  let redeemed = false, reads = 0;
  return ({ path }: Sent): Reply | null => {
    if (path === '/api/session') return reply({ customerId, guest: true });
    if (path === '/api/vouchers/redeem') { redeemed = true; return reply({ entitlementId: usageEntitlementId, replayed: false }); }
    if (path === '/api/usage') return reply(usageSnapshot('0', { allowanceBytes: redeemed && reads++ >= after ? '5000000000' : '0' }));
    if (path === '/api/network/sites') return reply({ accessPoints: sites });
    return wifiReady(path);
  };
}
async function scanVoucher(page: Page, appURL: string) {
  await page.goto(appURL); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await page.getByRole('button', { name: 'Scan voucher', exact: true }).click();
}
const asked = (requests: Sent[]) => sent(requests, 'POST', '/api/network/credentials').length;
const saysAdded = (page: Page) => expect(page.getByText('Voucher redeemed. Your bundle is ready; its time starts when you first connect.', { exact: true })).toBeVisible();

for (const platform of ['android', 'ios'] as const) test(`${platform}: one scan on PasoFi Wi-Fi redeems the voucher and connects the phone`, async ({ page, appURL }) => {
  await cameraShowing(page, `https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=${scannedCode}`);
  const requests = await nativeApp(page, redeeming({ after: 1 }), { platform, routerSheet: platform === 'ios', nearby: true }), received = await routerPage(page);
  await scanVoucher(page, appURL);
  if (platform === 'ios') await expect.poll(() => page.evaluate(() => (window as any).sheets?.length ?? 0), { timeout: 15_000 }).toBe(1);
  else { await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 15_000 }); expect(received).toHaveLength(1); }
  expect(sent(requests, 'POST', '/api/vouchers/redeem').map(({ data }) => JSON.parse(data!))).toEqual([{ code: scannedCode, reopen: true }]);
  expect(asked(requests)).toBe(1);
});
for (const [where, nearby] of [['away from PasoFi Wi-Fi', false], ['with a phone that gives no answer', 'silent'], ['with a phone that cannot tell', 'broken'], ['in an older app', undefined]] as const) {
  test(`${where} the bundle is saved and the customer connects with the button`, async ({ page, appURL }) => {
    await cameraShowing(page, scannedCode);
    const requests = await nativeApp(page, redeeming(), { nearby }), received = await routerPage(page);
    await scanVoucher(page, appURL); await saysAdded(page);
    await expect(connect(page)).toBeEnabled(); await page.waitForTimeout(nearby === 'silent' ? 4_000 : 1_000);
    expect(asked(requests)).toBe(0); expect(received).toHaveLength(0);
    await connect(page).click(); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible();
  });
}
// Home's own button only opens the screen, wherever the phone is.
for (const [from, nearby, connects] of [['the used-up pop-up', true, true], ['the used-up pop-up', false, false], ['Home', true, false]] as const) test(`Connect in ${from} ${nearby ? 'on PasoFi Wi-Fi' : 'elsewhere'} ${connects ? 'connects the phone by itself' : 'opens the Wi-Fi screen'}`, async ({ page, appURL }) => {
  await page.addInitScript(() => localStorage.setItem('pasofi.accountKnown', '1'));
  const ended = { id: orderId, reason: 'data', allowance_type: 'metered', byte_limit: '5000000000', validity_seconds: 604800, endedAt: new Date().toISOString(), nextReady: true };
  const requests = await nativeApp(page, ({ path }) => path === '/api/ended-bundle' ? reply({ customerId, running: false, ended: from === 'Home' ? null : ended }) : wifiReady(path), { nearby }), received = await routerPage(page);
  await page.goto(appURL);
  await page.getByRole(from === 'Home' ? 'main' : 'dialog').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  if (connects) { await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 15_000 }); expect(received).toHaveLength(1); expect(asked(requests)).toBe(1); return; }
  await expect(page.locator('.connection-state')).toHaveText('Not connected'); await expect(connect(page)).toBeEnabled(); await page.waitForTimeout(1_000);
  expect(asked(requests)).toBe(0); expect(received).toHaveLength(0); await expect(page.locator('.network-automatic')).toHaveCount(0);
});
// Someone pays while the app is closed or the phone sleeps. Nobody may be led to buy the same bundle twice.
const queued = () => usageSnapshot('0', { allowanceBytes: '5000000000', queuedBytes: '5000000000' });
const nextBundle = { id: usageEntitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 2_592_000, purchased_at: inFuture(-60_000), start_by: inFuture(2_592_000_000), activated_at: null, revoked_at: null };
const readyCard = (page: Page) => page.getByRole('region', { name: 'Your bundle is ready', exact: true });
const sleep = (page: Page, hidden: boolean) => page.evaluate(hidden => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
const knownHere = (page: Page, guest: boolean) => page.addInitScript(guest => guest ? localStorage.setItem('pamofi.guestSessionRenewedAt', String(Date.now())) : localStorage.setItem('pasofi.accountKnown', '1'), guest);
for (const guest of [true, false]) test(`a bundle paid while the app was closed is offered first ${guest ? 'to a guest' : 'to a signed-in customer'}, and one tap connects it`, async ({ page, appURL }) => {
  await knownHere(page, guest);
  const requests = await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest }) : path === '/api/usage' ? reply(queued())
    : path.startsWith('/api/access') ? reply({ customerId, entitlements: [nextBundle], hasMore: false, nextOffset: null }) : wifiReady(path), { nearby: true }), received = await routerPage(page);
  await page.goto(appURL);
  const card = readyCard(page), main = page.getByRole('main');
  await expect(card).toHaveText('Your bundle is ready5 GB · 30 daysConnect to Wi-Fi');
  expect(await card.evaluate(card => card.getBoundingClientRect().top)).toBeLessThan(await main.getByRole('heading', { level: 1 }).evaluate(heading => heading.getBoundingClientRect().top));
  await navigation(page).getByRole('button', { name: 'Bundles', exact: true }).click(); await expect(card).toBeVisible();
  // Asked once for all of this, and not again on a clock.
  await page.waitForTimeout(1_000); expect(sent(requests, 'GET', '/api/usage')).toHaveLength(1); expect(sent(requests, 'GET', '/api/access?limit=1')).toHaveLength(1);
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Buy with an agent', exact: true })).toBeVisible(); await expect(card).toBeVisible(); await expect(getCode(page)).toBeEnabled();
  await expect(card.getByRole('heading')).toHaveCSS('font-size', '20px');
  await page.getByRole('navigation', { name: 'Payment options' }).getByRole('button', { name: 'Online payment', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Checkout', exact: true })).toBeVisible(); await expect(card).toBeVisible(); await expect(pay(page)).toBeEnabled();
  // Account holds only account things, and Usage only usage.
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click(); await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: 'PasoFi home', exact: true }).click();
  await card.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 15_000 });
  expect(received).toHaveLength(1); expect(asked(requests)).toBe(1);
});
test('cash an agent took while the phone slept: back in the app the bundle is offered, added and connected with one tap', async ({ page, appURL }) => {
  await knownHere(page, true); await page.clock.install();
  let paid = false, added = false;
  const requests = await nativeApp(page, ({ path }) => path === '/api/capabilities' ? reply({ ...capabilities, invoices: true }) : path === '/api/session' ? reply({ customerId, guest: true })
    : path === '/api/usage' ? reply(added ? queued() : usageSnapshot('0', { allowanceBytes: '0' }))
    : path.startsWith('/api/customer/invoices') ? reply({ customerId, invoices: [{ id: orderId, saleId: orderId, ...(paid && !added && { pairingId: pairing.id }) }], hasMore: false, nextOffset: null })
    : path === `/api/receipt-pairings/${pairing.id}` ? reply(paidAnswer(small.id)) : path === '/api/vouchers/redeem' ? (added = true, reply({ entitlementId: orderId, replayed: false })) : wifiReady(path), { nearby: true }), received = await routerPage(page);
  await page.goto(appURL); await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled(); await page.clock.runFor(60_000);
  await expect(readyCard(page)).toHaveCount(0); expect(sent(requests, 'GET', '/api/usage')).toHaveLength(1);
  await sleep(page, true); paid = true; await sleep(page, false);
  await expect(readyCard(page)).toContainText('1 GB · 1 day'); expect(sent(requests, 'GET', '/api/usage')).toHaveLength(2); expect(sent(requests, 'POST', '/api/vouchers/redeem')).toHaveLength(0);
  await readyCard(page).getByRole('button').click();
  await expect(async () => { await pass(page, 5); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 20_000 });
  expect(sent(requests, 'POST', '/api/vouchers/redeem')).toHaveLength(1); expect(received).toHaveLength(1);
});
for (const second of [false, true]) test(`on the way from the card to the Wi-Fi nobody is told to buy a bundle${second ? ', also with another code that no agent has sold yet' : ''}`, async ({ page, appURL }) => {
  await knownHere(page, true);
  const open = { ...pairing, id: pairing.id.replace(/c$/, 'd') }; let added = false, seen: unknown;
  const requests = await nativeApp(page, async ({ path, method }) => {
    if (path === '/api/capabilities') return reply({ ...capabilities, invoices: true });
    if (path === '/api/session') return reply({ customerId, guest: true });
    if (path === '/api/usage') return reply(added ? queued() : usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/receipt-pairings' && method === 'POST') return reply({ pairing: open }, 201);
    if (path === `/api/receipt-pairings/${open.id}`) return reply({ status: 'pending', quote: null });
    // What was on the screen so far. The router's page takes its place soon after this.
    if (path === '/api/network/credentials') seen = await page.evaluate(() => (window as any).__seen ?? false);
    // Each step takes a moment, as on a slow line.
    if (/invoices|receipt-pairings|redeem/.test(path)) await new Promise(done => setTimeout(done, 300));
    if (path.startsWith('/api/customer/invoices')) return reply({ customerId, invoices: added ? [] : [{ id: orderId, saleId: orderId, pairingId: pairing.id }], hasMore: false, nextOffset: null });
    return path === `/api/receipt-pairings/${pairing.id}` ? reply(paidAnswer(small.id)) : path === '/api/vouchers/redeem' ? (added = true, reply({ entitlementId: orderId, replayed: false })) : wifiReady(path);
  }, { nearby: true }), received = await routerPage(page);
  await page.goto(appURL); await expect(readyCard(page)).toBeVisible();
  if (second) {
    await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click(); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
    await page.getByRole('button', { name: 'PasoFi home', exact: true }).click();
  }
  for (const text of ['You have no data left', 'You have no bundle left', 'Had a bundle on this phone?']) await noteText(page, text);
  await readyCard(page).getByRole('button').click();
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 15_000 });
  expect(seen).toBe(false); expect(sent(requests, 'POST', '/api/vouchers/redeem')).toHaveLength(1); expect(received).toHaveLength(1);
});
test('a check that gets no answer on the way from the card says nothing against the bundle', async ({ page, appURL }) => {
  await knownHere(page, true); await page.clock.install(); let added = false, lost = 0;
  const requests = await nativeApp(page, ({ path }) => {
    if (path === '/api/capabilities') return reply({ ...capabilities, invoices: true });
    if (path === '/api/session') return reply({ customerId, guest: true });
    if (path === '/api/usage') return reply(added ? queued() : usageSnapshot('0', { allowanceBytes: '0' }));
    if (path.startsWith('/api/customer/invoices')) { if (lost) { lost--; return reply({ error: 'service_unavailable' }, 503); } return reply({ customerId, invoices: added ? [] : [{ id: orderId, saleId: orderId, pairingId: pairing.id }], hasMore: false, nextOffset: null }); }
    return path === `/api/receipt-pairings/${pairing.id}` ? reply(paidAnswer(small.id)) : path === '/api/vouchers/redeem' ? (added = true, reply({ entitlementId: orderId, replayed: false })) : wifiReady(path);
  }, { nearby: true }), received = await routerPage(page);
  await page.goto(appURL); await expect(readyCard(page)).toBeVisible();
  for (const text of ['You have no data left', 'You have no bundle left', 'Had a bundle on this phone?']) await noteText(page, text);
  lost = 2; await readyCard(page).getByRole('button').click(); await expect.poll(() => lost).toBe(1); await pass(page, 2);
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…', { exact: true })).toBeVisible(); expect(await page.evaluate(() => (window as any).__seen)).toBeUndefined();
  // It looks again after a few seconds, not after a minute.
  await expect(async () => { await pass(page, 5); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 4_000 });
  expect(sent(requests, 'POST', '/api/vouchers/redeem')).toHaveLength(1); expect(received).toHaveLength(1);
});
for (const [who, known, snapshot] of [['a bundle is running', true, () => usageSnapshot('1000')], ['nothing is waiting', true, () => usageSnapshot('0', { allowanceBytes: '0' })], ['a connection is under review', true, () => ({ ...queued(), connectivity: 'held', hold: { active: true, reason: 'usage_after_final_stop', since: inFuture(0) } })], ['nobody has used the app', false, queued]] as const) test(`no card while ${who}`, async ({ page, appURL }) => {
  if (known) await knownHere(page, true);
  const requests = await nativeApp(page, ({ path }) => path === '/api/usage' ? reply(snapshot()) : null);
  await page.goto(appURL); await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled(); await page.waitForTimeout(500);
  await expect(readyCard(page)).toHaveCount(0); expect(sent(requests, 'GET', '/api/usage')).toHaveLength(known ? 1 : 0);
});
test('a check that the line cut off is made when the line is back', async ({ page, appURL }) => {
  await knownHere(page, true); await page.clock.install(); let line = false;
  await nativeApp(page, ({ path }) => path === '/api/usage' ? line ? reply(queued()) : reply({ error: 'unavailable' }, 503) : path.startsWith('/api/access') ? reply({ customerId, entitlements: [nextBundle], hasMore: false, nextOffset: null }) : null);
  await page.goto(appURL); await pass(page, 10); await expect(readyCard(page)).toHaveCount(0);
  line = true; await page.evaluate(() => dispatchEvent(new Event('online')));
  await expect(readyCard(page)).toBeVisible();
});
// A card or phone payment that is confirmed on the screen goes on like cash and vouchers.
const fulfilled = () => statusOf([{ state: 'succeeded' }], { entitlementId: usageEntitlementId, fulfillmentState: 'fulfilled', order: { ...order, status: 'paid' } });
/** `state.status` answers the next look at the payment; `state.paid` lets the balance show the bundle. */
function paying(more: (request: Sent) => Reply | null = () => null) {
  const state = { status: () => statusOf([{ state: 'pending' }]) as unknown, paid: false, used: '0' };
  return { state, respond: (request: Sent): Reply | null => {
    const { path, method } = request;
    if (path === '/api/session') return reply({ customerId, guest: true });
    if (path === '/api/orders' && method === 'POST') return reply({ order }, 201);
    if (path === `/api/orders/${orderId}/checkout`) return reply({ attemptId, state: 'pending', redirectUrl: null, simulation: false });
    if (path === `/api/orders/${orderId}/status`) return reply(state.status());
    return more(request) ?? (path === '/api/usage' ? reply(state.paid ? queued() : usageSnapshot('0', { allowanceBytes: '0' })) : wifiReady(path));
  } };
}
const paymentAdded = 'Payment received. Your bundle is ready; its time starts when you first connect.';
for (const nearby of [true, false]) test(`a confirmed card payment shows the success sign and ${nearby ? 'connects the phone without another tap' : 'leaves one button to connect with'}`, async ({ page, appURL }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  // The hotspot's details are held back until the sign has been looked at: the router's page would replace it.
  let answer!: () => void; const held = new Promise<void>(resolve => { answer = resolve; });
  const { state, respond } = paying(), requests = await nativeApp(page, async request => { if (request.path === '/api/network/credentials') await held; return respond(request); }, { nearby }), received = await routerPage(page);
  await page.addInitScript(() => localStorage.setItem('pamofi.guestSessionRenewedAt', String(Date.now())));
  await openCheckout(page, appURL); await pay(page).click();
  await expect(page.getByText('Confirming your payment.', { exact: false })).toBeVisible();
  state.paid = true; state.status = fulfilled;
  const success = page.locator('.feedback-success'); await expect(success).toHaveText(paymentAdded, { timeout: 15_000 });
  await expect(success.locator('.success-mark')).toBeInViewport({ ratio: 1 }); await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
  if (!nearby) { await expect(connect(page)).toBeEnabled(); await page.waitForTimeout(500); expect(asked(requests)).toBe(0); return; }
  await expect.poll(() => asked(requests), { timeout: 15_000 }).toBe(1); answer();
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 15_000 }); expect(received).toHaveLength(1);
});
test('a card payment confirmed while another bundle is online leaves that connection alone', async ({ page, appURL }) => {
  const online = closing(); online.connectivity = 'recent_accounting'; online.session = { ...online.session, connected: true, accountingStale: false };
  const { state, respond } = paying(({ path }) => path === '/api/usage' ? reply(online) : null), requests = await nativeApp(page, respond, { nearby: true }); await routerPage(page);
  await openCheckout(page, appURL); await pay(page).click(); state.status = fulfilled;
  await expect(page.locator('.feedback-success')).toHaveText(paymentAdded, { timeout: 15_000 }); await expect(page.locator('.connection-state')).toHaveText('Your bundle is in use');
  await page.waitForTimeout(1_000); await expect(page.locator('.network-automatic')).toHaveCount(0); expect(asked(requests)).toBe(0);
});
for (const [screen, connects] of [['Usage', true], ['Account', false]] as const) test(`a card payment that arrives while the customer looks at ${screen} ${connects ? 'leads on to connecting' : 'leaves them there'}`, async ({ page, appURL }) => {
  const nav = page.getByRole('navigation', { name: 'Account navigation' });
  const { state, respond } = paying(), requests = await nativeApp(page, respond, { nearby: false });
  await openCheckout(page, appURL); await pay(page).click(); await expect(page.getByText('Confirming your payment.', { exact: false })).toBeVisible();
  await nav.getByRole('button', { name: connects ? 'History' : 'Account', exact: true }).click();
  if (connects) await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Usage', exact: true }).click();
  const heading = page.getByRole('heading', { level: 2 }).first(); await expect(heading).toHaveText(connects ? 'Your usage' : 'Your account');
  const before = sent(requests, 'GET', `/api/orders/${orderId}/status`).length; state.paid = true; state.status = fulfilled;
  await expect.poll(() => sent(requests, 'GET', `/api/orders/${orderId}/status`).length, { timeout: 15_000 }).toBeGreaterThan(before);
  if (connects) { await expect(heading).toHaveText('Connect to Wi-Fi'); await expect(page.locator('.feedback-success')).toHaveText(paymentAdded); await expect(connect(page)).toBeEnabled(); return; }
  await page.waitForTimeout(700); await expect(heading).toHaveText('Your account'); await expect(page.locator('.feedback-success')).toHaveCount(0);
});
test('a payment that is being confirmed can be neither cancelled nor paid again, until it turns out unpaid', async ({ page, appURL }) => {
  await page.clock.install(); const { state, respond } = paying(), requests = await nativeApp(page, respond, { nearby: false });
  const cancel = page.getByRole('button', { name: 'Cancel this unpaid checkout', exact: true }), again = page.getByRole('button', { name: 'Continue saved checkout', exact: true }), confirming = page.getByText('Confirming your payment. This page updates by itself; do not pay again.', { exact: true });
  await openCheckout(page, appURL); await pay(page).click(); await expect(confirming).toBeVisible();
  await expect(cancel).toHaveCount(0); await expect(again).toHaveCount(0); await expect(page.getByRole('button', { name: 'Check payment now', exact: true })).toBeVisible();
  await pass(page, 60); await expect(confirming).toBeVisible(); await expect(cancel).toHaveCount(0); await expect(again).toHaveCount(0);
  // Nothing arrived for a quarter of an hour: both are there again, and continuing asks for the same payment.
  await pass(page, 15 * 60); await expect(page.getByText('We have not received this payment yet.', { exact: true })).toBeVisible(); await expect(cancel).toBeEnabled();
  await again.click(); await expect(confirming).toBeVisible(); await expect(again).toHaveCount(0);
  expect(new Set(sent(requests, 'POST', `/api/orders/${orderId}/checkout`).map(request => request.idempotencyKey)).size).toBe(1);
  state.status = () => statusOf([{ state: 'failed', failureCode: 'card_declined' }]); await pass(page, 30);
  await expect(page.getByText('This payment did not go through. Choose “Buy another bundle” to try again.', { exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: 'Buy another bundle', exact: true })).toBeVisible();
});
test('the warning that a checkout can no longer be cancelled goes as soon as its payment is there', async ({ page, appURL }) => {
  await page.clock.install(); const { state, respond } = paying(({ path, method }) => path === '/api/orders' && method === 'GET' ? reply({ customerId, orders: [order] }) : path === `/api/orders/${orderId}/expire-unused` ? reply({ error: 'order_not_expirable' }, 409) : null);
  await nativeApp(page, respond, { nearby: false });
  await openCheckout(page, appURL); await page.getByRole('button', { name: 'Cancel this unpaid checkout', exact: true }).click();
  const warning = page.getByText('This order can no longer be cancelled.', { exact: false }); await expect(warning).toBeVisible();
  state.paid = true; state.status = fulfilled; await pass(page, 30);
  await expect(page.locator('.feedback-success')).toHaveText(paymentAdded); await expect(warning).toHaveCount(0);
});
for (const late of [false, true]) test(`a checkout that cannot be cancelled because it is paid ${late ? 'a moment later' : 'already'} goes on by itself`, async ({ page, appURL }) => {
  await page.route('https://js.stripe.com/**', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
  const { state, respond } = paying(({ path }) => path !== `/api/orders/${orderId}/expire-unused` ? null : (late || pays(), reply({ error: 'payment_in_progress' }, 409)));
  function pays() { state.paid = true; state.status = fulfilled; }
  // The form of the card is open, so nobody asks about this payment yet.
  const requests = await nativeApp(page, request => request.path === `/api/orders/${orderId}/checkout` ? reply({ attemptId, state: 'pending', redirectUrl: null, simulation: false, stripe: { provider: 'stripe', clientSecret: 'pi_SyntheticPayment123_secret_SYNTHETIC', publishableKey: ['pk', 'live', 'SYNTHETIC'].join('_'), testMode: false, merchantCountryCode: 'GB', merchantDisplayName: 'PasoFi', applePayMerchantId: null, googlePay: false } }) : respond(request), { nearby: true }), received = await routerPage(page);
  const cancel = page.getByRole('button', { name: 'Cancel this unpaid checkout', exact: true });
  await openCheckout(page, appURL); await pay(page).click(); await cancel.click();
  if (late) {
    await expect(page.getByText('This payment has already started, so it cannot be cancelled.', { exact: false })).toBeVisible(); await expect(page.getByText('Confirming your payment.', { exact: false })).toBeVisible();
    await expect(cancel).toHaveCount(0); await expect(page.getByRole('button', { name: 'Continue saved checkout', exact: true })).toHaveCount(0); await expect(page.getByText('Enter your card', { exact: false })).toHaveCount(0);
    pays();
  }
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 15_000 }); expect(received).toHaveLength(1);
  expect(sent(requests, 'POST', `/api/orders/${orderId}/checkout`)).toHaveLength(1);
});

// What is said while a balance is on its way, and while the line is gone.
const cannotConfirm = (page: Page) => page.getByText('We can’t confirm your balance right now', { exact: false });
const noteText = (page: Page, text: string) => page.evaluate(text => { const look = () => { if (document.body.innerText.includes(text)) (window as any).__seen = true; }; look(); new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true }); }, text);
test('a balance that is only on its way is not called unconfirmed; one that failed is', async ({ page, appURL }) => {
  await page.clock.install(); await cameraShowing(page, scannedCode); await page.clock.runFor(1);
  const answers = redeeming(); let release = () => {}, held: Promise<void> | null = null, fails = false;
  await nativeApp(page, async sent => { if (sent.path !== '/api/usage') return answers(sent); await held; return fails ? reply({ error: 'unavailable' }, 503) : answers(sent); }, { nearby: true }); await routerPage(page);
  // The balance has been seen here before the voucher is added.
  await page.goto(appURL); await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click(); await expect(page.locator('.connection-state')).toHaveText('Not connected');
  await noteText(page, 'We can’t confirm your balance'); held = new Promise(resolve => { release = resolve; });
  await page.getByRole('button', { name: 'Enter voucher code', exact: true }).click(); await page.getByRole('button', { name: 'Scan voucher', exact: true }).click();
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…', { exact: true })).toBeVisible(); await page.clock.runFor(3_000);
  expect(await page.evaluate(() => (window as any).__seen)).toBeUndefined();
  fails = true; release(); await pass(page, 20); await expect(cannotConfirm(page)).toBeVisible();
  // Connecting has to wait for it, so nothing beside that sentence says that it goes on.
  await expect(page.locator('.network-automatic')).toHaveCount(0);
  fails = false; await expect(async () => { await pass(page, 5); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 20_000 });
});
/** The line is gone for the service and for the phone's own question, and nothing is said about it. */
async function lineAt(page: Page, respond: (request: Sent) => Reply | null) {
  const line = { up: true }; await page.exposeFunction('__nearby', () => line.up);
  return { line, respond: (request: Sent): Reply | null => line.up ? respond(request) : reply({ error: 'request_failed' }, 503), back: async () => { line.up = true; await page.evaluate(() => dispatchEvent(new Event('online'))); } };
}
for (const told of [true, false]) test(`the line goes as the customer taps Connect: once it is back${told ? '' : ', which the phone never noticed,'} the phone connects without another tap`, async ({ page, appURL }) => {
  await knownHere(page, true); await page.clock.install();
  const { line, respond, back } = await lineAt(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest: true }) : path === '/api/usage' ? reply(queued()) : path.startsWith('/api/access') ? reply({ customerId, entitlements: [nextBundle], hasMore: false, nextOffset: null }) : wifiReady(path));
  const requests = await nativeApp(page, respond, { nearby: true }), received = await routerPage(page);
  await page.goto(appURL); await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click(); await expect(getCode(page)).toBeEnabled();
  line.up = false; await readyCard(page).getByRole('button').click(); await pass(page, 10); expect(asked(requests)).toBe(0);
  // It goes on by itself, so nothing on the screen sounds like a failure.
  await expect(page.locator('.network-automatic')).toContainText('Connecting you to PasoFi Wi-Fi…'); await expect(cannotConfirm(page)).toHaveCount(0);
  if (told) await back(); else line.up = true;
  await expect(async () => { await pass(page, told ? 1 : 5); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 300 }); }).toPass({ timeout: told ? 4_000 : 15_000 });
  expect(asked(requests)).toBe(1); expect(received).toHaveLength(1);
});
test('the answer to Connect is lost: once the line is back the same request goes on by itself, one time', async ({ page, appURL }) => {
  await page.clock.install(); const { line, respond, back } = await lineAt(page, sent => wifiReady(sent.path)); let cut = false;
  const requests = await nativeApp(page, request => { if (cut && request.path === '/api/network/credentials') { cut = false; line.up = false; } return respond(request); }, { nearby: true }), received = await routerPage(page);
  await page.goto(appURL); await homeTask(page, 'Connect to Wi-Fi').click(); await expect(connect(page)).toBeEnabled();
  cut = true; await connect(page).click(); await pass(page, 10); expect(asked(requests)).toBe(1); expect(received).toHaveLength(0);
  await expect(page.locator('.network-automatic')).toContainText('Connecting you to PasoFi Wi-Fi…');
  await expect(cannotConfirm(page)).toHaveCount(0); await expect(page.getByText('We could not connect you yet', { exact: false })).toHaveCount(0);
  await back(); await expect(async () => { await pass(page, 1); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 6_000 });
  expect(asked(requests)).toBe(2); expect(new Set(keys(requests)).size).toBe(1); expect(received).toHaveLength(1);
});
/** The customer taps Connect, and the line goes with that tap. `busy`: the service answers later on, but only that it cannot right now. */
async function cutOnConnect(page: Page, appURL: string) {
  await page.clock.install(); const at = { up: true, here: true, cut: false, busy: 0 }; await page.exposeFunction('__nearby', () => at.up && at.here);
  const requests = await nativeApp(page, ({ path }) => { if (at.cut && path === '/api/network/credentials') { at.cut = false; at.up = false; } if (!at.up) throw Error('offline'); return at.busy && path === '/api/network/credentials' ? (at.busy--, reply({ error: 'request_failed' }, 502)) : wifiReady(path); }, { nearby: true });
  const received = await routerPage(page), connecting = page.locator('.network-automatic'), now = page.getByRole('button', { name: 'Connect now', exact: true });
  await page.goto(appURL); await homeTask(page, 'Connect to Wi-Fi').click(); await expect(connect(page)).toBeEnabled();
  at.cut = true; await connect(page).click(); await pass(page, 5); await expect(connecting).toBeVisible();
  return { at, requests, received, connecting, now, back: () => { at.up = true; return page.evaluate(() => dispatchEvent(new Event('online'))); } };
}
test('a second failure after the line was back is not tried again and again: the button is there at once', async ({ page, appURL }) => {
  const { at, requests, received, connecting, now, back } = await cutOnConnect(page, appURL);
  at.cut = true; await back(); await expect.poll(async () => { await page.clock.runFor(200); return asked(requests); }).toBe(2);
  at.up = true; await pass(page, 5); await expect(connecting).toHaveCount(0); await expect(page.locator('.connection-state')).toHaveText('Not connected yet');
  await expect(page.getByText('We could not connect you yet. Tap Connect now to try again.', { exact: true })).toBeVisible();
  await pass(page, 30); expect(asked(requests)).toBe(2); await expect(now).toBeEnabled();
  await now.click(); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible(); expect(received).toHaveLength(1);
});
test('a service that cannot answer for a moment after the line was back is asked again', async ({ page, appURL }) => {
  const { at, requests, received, connecting, back } = await cutOnConnect(page, appURL);
  at.busy = 2; await back(); await expect.poll(async () => { await page.clock.runFor(200); return asked(requests); }).toBe(2);
  await pass(page, 1); await expect(connecting).toBeVisible();
  await expect(async () => { await pass(page, 5); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 6_000 });
  expect(asked(requests)).toBe(4); expect(new Set(keys(requests)).size).toBe(1); expect(received).toHaveLength(1);
});
test('the line is back after Connect, but the phone has left PasoFi Wi-Fi: the button is there at once', async ({ page, appURL }) => {
  const { at, requests, connecting, now, back } = await cutOnConnect(page, appURL);
  at.here = false; await back(); await pass(page, 2);
  await expect(connecting).toHaveCount(0); await expect(now).toBeEnabled(); await expect(cannotConfirm(page)).toHaveCount(0); expect(asked(requests)).toBe(1);
});
test('a line that stays away after Connect ends the wait and says why', async ({ page, appURL }) => {
  const { requests, connecting, now } = await cutOnConnect(page, appURL);
  await pass(page, 100); await expect(connecting).toBeVisible();
  await pass(page, 60); await expect(connecting).toHaveCount(0); await expect(now).toBeVisible(); await expect(cannotConfirm(page)).toBeVisible(); expect(asked(requests)).toBe(1);
});
test('somebody who cancels while the line is away is left alone when it is back', async ({ page, appURL }) => {
  const { requests, connecting, back } = await cutOnConnect(page, appURL);
  await connecting.getByRole('button', { name: 'Cancel', exact: true }).click(); await expect(connecting).toHaveCount(0);
  await expect(page.getByText('Automatic sign-in cancelled. Choose Connect to Wi-Fi when you are ready.', { exact: true })).toBeVisible();
  await back(); await pass(page, 10); await expect(connect(page)).toBeEnabled(); expect(asked(requests)).toBe(1);
});
test('the line is back, but the phone is no longer on PasoFi Wi-Fi: the button is there at once and nothing starts by itself', async ({ page, appURL }) => {
  await page.clock.install(); let up = true, hang: Promise<void> | null = null, fail = () => {};
  await page.exposeFunction('__nearby', () => false);
  const requests = await nativeApp(page, async ({ path }) => {
    if (path !== '/api/network/sites') return wifiReady(path);
    if (hang) await hang; return up ? wifiReady(path) : reply({ error: 'request_failed' }, 503);
  }, { nearby: true });
  // The request for the hotspots hangs as the line goes. The line is back before the phone gives that request up.
  up = false; hang = new Promise(resolve => { fail = resolve; });
  await page.goto(appURL); await homeTask(page, 'Connect to Wi-Fi').click(); await expect(page.getByText('Loading hotspot locations…', { exact: true })).toBeVisible();
  hang = null; up = true; await page.evaluate(() => dispatchEvent(new Event('online')));
  await expect(connect(page)).toBeEnabled({ timeout: 3_000 }); fail();
  await pass(page, 20); await expect(connect(page)).toBeEnabled(); expect(asked(requests)).toBe(0);
});
// Whether a phone is on PasoFi Wi-Fi is not known when it gives no answer, so no text may say that it is elsewhere.
for (const nearby of ['silent', true] as const) test(`with two hotspots and ${nearby === true ? 'a phone that is on the Wi-Fi' : 'no answer from the phone'} the one step that is left is named`, async ({ page, appURL }) => {
  await cameraShowing(page, scannedCode); await nativeApp(page, redeeming({ sites: [here, second] }), { nearby });
  await scanVoucher(page, appURL); await saysAdded(page);
  const step = page.getByText('One more step: choose your hotspot, then tap Connect to Wi-Fi.', { exact: false }), where = page.getByText('Your phone has to be on the PasoFi Wi-Fi.', { exact: true });
  if (nearby === true) { await expect(page.getByText('Choose your PasoFi hotspot, then tap Connect now.', { exact: false })).toBeVisible(); await expect(step).toHaveCount(0); }
  else await expect(step).toBeVisible();
  await expect(where).toHaveCount(1); await expect(where).toBeVisible();
  await expect(page.getByText('Join the PasoFi Wi-Fi', { exact: false })).toHaveCount(0);
});
test('with two hotspots and no bundle nobody is asked to choose between them', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/network/sites' ? reply({ accessPoints: [here, second] }) : path === '/api/usage' ? reply(usageSnapshot('0', { allowanceBytes: '0' })) : null, { nearby: true });
  await page.goto(appURL); await homeTask(page, 'Connect to Wi-Fi').click();
  await expect(page.getByText('You have no data left. Buy a bundle to get back online.', { exact: true })).toBeVisible(); await expect(page.getByLabel('Where are you?')).toBeVisible();
  await expect(page.getByText('One more step', { exact: false })).toHaveCount(0);
});
for (const [what, scanned, later] of [['voucher', true, false], ['bundle', false, false], ['bundle before one that was used since', false, true]] as const) test(`a ${what} that was not started within its 30 days is ${later ? 'no news any more' : 'said to have expired, once'}`, async ({ page, appURL }) => {
  await knownHere(page, true);
  const ago = (days: number) => inFuture(-days * 86_400_000), missed = { ...nextBundle, purchased_at: ago(31), start_by: ago(1) };
  const used = { ...nextBundle, id: attemptId.replace(/^e/, 'f'), validity_seconds: 3600, purchased_at: ago(0.5), start_by: inFuture(86_400_000), activated_at: ago(0.5) };
  // Only what was bought here has an invoice of the same moment.
  const invoices = [{ id: orderId, saleId: orderId, paidAt: scanned ? ago(200) : missed.purchased_at }];
  await nativeApp(page, ({ path }) => path === '/api/capabilities' ? reply({ ...capabilities, invoices: true }) : path === '/api/session' ? reply({ customerId, guest: true }) : path === '/api/usage' ? reply(usageSnapshot('0', { allowanceBytes: '0' }))
    : path.startsWith('/api/access') ? reply({ customerId, entitlements: later ? [missed, used] : [missed], hasMore: false, nextOffset: null }) : path.startsWith('/api/customer/invoices') ? reply({ customerId, invoices, hasMore: false, nextOffset: null }) : null);
  await page.goto(appURL); await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByText('Start deadline passed', { exact: false })).toBeVisible();
  const expired = page.getByText(`This ${scanned ? 'voucher' : 'bundle'} has expired. It had to be started within 30 days.`, { exact: true });
  await expect(expired).toHaveCount(later ? 0 : 1); await expect(page.getByText('No active bundle', { exact: true })).toHaveCount(later ? 1 : 0); await expect(page.getByText('has expired.', { exact: false })).toHaveCount(later ? 0 : 1);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
test('Buy shows the code again that is still waiting for the agent, also after the app was closed', async ({ page, appURL }) => {
  const desk = cashDesk(); await nativeApp(page, desk.respond);
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page).locator('.pairing-qr')).toBeVisible();
  await expect(codeCard(page).getByText(desk.codes[0].code, { exact: true })).toBeVisible();
  await closedBySystem(page); await chooseInCatalogue(page, small);
  await expect(codeCard(page).getByText(desk.codes[0].code, { exact: true })).toBeVisible(); await expect(getCode(page)).toHaveCount(0);
  expect(desk.codes).toHaveLength(1); expect(desk.cancels).toEqual([]);
});
test('success is shown: first the redeemed voucher, then the connection', async ({ page, appURL }) => {
  await cameraShowing(page, scannedCode);
  let online = false, now = ''; const answers = redeeming();
  await nativeApp(page, sent => online && sent.path === '/api/usage' ? reply({ ...usageSnapshot('1000', { allowanceBytes: '5000000000' }), connectivity: 'recent_accounting',
    session: { grantId: attemptId, entitlementId: usageEntitlementId, siteId: here.siteId, nasId: here.nasId, state: 'active', connected: true, issuedAt: now, deadline: inFuture(3600_000), lastAccountingAt: now, allowanceType: 'metered',
      reservedBytes: '0', chargedBytes: '1000', reservationOutstandingBytes: '0', disconnectRequested: false, accountingAnomaly: false, accountingStale: false } }) : answers(sent), { platform: 'ios', routerSheet: true, nearby: false });
  await scanVoucher(page, appURL); await saysAdded(page);
  const success = page.locator('.feedback-success'); await expect(success).toHaveCount(1); await expect(success.locator('.success-mark')).toBeVisible();
  await connect(page).click(); await expect.poll(() => page.evaluate(() => (window as any).sheets?.length ?? 0)).toBe(1);
  now = new Date().toISOString(); online = true;
  await expect(success).toHaveText('You’re online. Your bundle is now active.', { timeout: 15_000 }); await expect(success.locator('.success-mark')).toBeVisible();
  // Said once: a customer who leaves the app and returns finds the connection alone.
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(success).toHaveCount(0); await expect(page.locator('.connection-state')).toHaveText('Connected');
});
for (const [what, status, cross] of [['a red cross says that a voucher failed', 409, true], ['a voucher without an answer gets neither tick nor cross', 503, false]] as const) test(what, async ({ page, appURL }) => {
  await cameraShowing(page, scannedCode);
  const answers = redeeming();
  const requests = await nativeApp(page, sent => sent.path === '/api/vouchers/redeem' ? reply({ error: cross ? 'invalid_or_used' : 'request_failed' }, status) : answers(sent), { nearby: true });
  await scanVoucher(page, appURL);
  if (cross) { await expect(page.locator('.feedback-failed')).toContainText('This code did not work.'); await expect(page.locator('.feedback-failed .failure-mark')).toBeVisible(); await expect(page.locator('.success-mark:not(.failure-mark)')).toHaveCount(0); }
  else { await expect(page.locator('.feedback-problem')).toBeVisible(); await expect(page.locator('.success-mark')).toHaveCount(0); }
  // The code stays for another try, and nothing is connected.
  await expect(page.getByLabel('Voucher code')).toHaveValue(/ABCD/); expect(asked(requests)).toBe(0);
});
const second = { ...here, nasId: '99999999-9999-4999-8999-999999999999', siteId: '88888888-8888-4888-8888-888888888888', siteName: 'Second site', name: 'Second hotspot' };
test('with two hotspots the phone connects at the one whose router answered, whatever was visited before', async ({ page, appURL }) => {
  await cameraShowing(page, scannedCode);
  await page.addInitScript(nas => localStorage.setItem('pasofi.hotspotHint.v1', JSON.stringify({ nas, at: Date.now() - 60_000 })), here.nasId);
  const requests = await nativeApp(page, redeeming({ sites: [here, second] }), { nearby: true, hotspot: second.nasId });
  await scanVoucher(page, appURL);
  await expect.poll(() => asked(requests), { timeout: 15_000 }).toBe(1);
  expect(JSON.parse(sent(requests, 'POST', '/api/network/credentials')[0].data!)).toMatchObject({ siteId: second.siteId, nasId: second.nasId });
});
for (const visited of [false, true]) test(`with two hotspots and a router that names none the customer says where they are${visited ? ', with the last one preselected' : ''}`, async ({ page, appURL }) => {
  await cameraShowing(page, scannedCode);
  if (visited) await page.addInitScript(nas => localStorage.setItem('pasofi.hotspotHint.v1', JSON.stringify({ nas, at: Date.now() - 60_000 })), here.nasId);
  const requests = await nativeApp(page, redeeming({ sites: [here, second] }), { nearby: true });
  await scanVoucher(page, appURL); await saysAdded(page);
  await expect(page.getByText('Choose your PasoFi hotspot, then tap Connect now.')).toBeVisible(); await expect(page.getByText('Your phone has to be on the PasoFi Wi-Fi.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Where are you?')).toHaveValue(visited ? here.nasId : '');
  expect(asked(requests)).toBe(0);
});
// After a power cut, or on a weak line, one refusal or one lost answer must not end the attempt.
const pass = async (page: Page, seconds: number) => { for (let left = seconds; left > 0; left -= 5) { await page.clock.runFor(Math.min(5, left) * 1_000); await page.waitForTimeout(40); } };
const closing = () => ({ ...usageSnapshot('0', { allowanceBytes: '5000000000' }), connectivity: 'stale', session: { grantId: attemptId, entitlementId: usageEntitlementId, siteId: here.siteId, nasId: here.nasId, state: 'active', connected: false, issuedAt: new Date(Date.now() - 600_000).toISOString(), deadline: inFuture(3600_000), lastAccountingAt: new Date(Date.now() - 120_000).toISOString(), allowanceType: 'metered',
  reservedBytes: '0', chargedBytes: '0', reservationOutstandingBytes: '0', disconnectRequested: false, accountingAnomaly: false, accountingStale: true } });
const keys = (requests: Sent[]) => sent(requests, 'POST', '/api/network/credentials').map(({ data }) => JSON.parse(data!).requestKey);
for (const [why, refusals] of [['the earlier connection closes a moment later', [[409, 'session_pending_or_active'], [409, 'session_pending_or_active']]], ['two answers are lost', [[503, 'request_failed'], [503, 'request_failed']]]] as [string, [number, string][]][]) test(`the phone is connected although ${why}`, async ({ page, appURL }) => {
  await page.clock.install(); await cameraShowing(page, scannedCode);
  const answers = redeeming(), left = [...refusals];
  const requests = await nativeApp(page, sent => { const refusal = sent.path === '/api/network/credentials' && left.shift(); return refusal ? reply({ error: refusal[1] }, refusal[0]) : answers(sent); }, { nearby: true }), received = await routerPage(page);
  await scanVoucher(page, appURL);
  await expect(async () => { await pass(page, 5); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 20_000 });
  expect(received).toHaveLength(1); expect(asked(requests)).toBe(3);
  // The same preparation is asked for again, so nothing is used twice.
  expect(new Set(keys(requests)).size).toBe(1);
});
test('the app waits for an earlier connection to end and then connects', async ({ page, appURL }) => {
  await page.clock.install(); await cameraShowing(page, scannedCode);
  const answers = redeeming(); let open = true;
  const requests = await nativeApp(page, sent => open && sent.path === '/api/usage' ? reply(closing()) : answers(sent), { nearby: true }); await routerPage(page);
  await scanVoucher(page, appURL); await pass(page, 5);
  await expect(page.getByText('Reconnecting. This can take up to 2 minutes. Keep PasoFi open.')).toBeVisible(); await expect(page.locator('.connection-state')).toHaveText('Not connected yet');
  await expect(page.getByRole('button', { name: 'Move my Wi-Fi to this phone' })).toBeVisible();
  await pass(page, 60); expect(asked(requests)).toBe(0);
  open = false;
  await expect(async () => { await pass(page, 5); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 20_000 });
  expect(asked(requests)).toBe(1);
});
test('a voucher added on a phone that is online leaves its connection alone', async ({ page, appURL }) => {
  await page.clock.install(); await cameraShowing(page, scannedCode);
  const answers = redeeming(), online = closing(); online.connectivity = 'recent_accounting'; online.session = { ...online.session, connected: true, accountingStale: false };
  const requests = await nativeApp(page, sent => sent.path === '/api/usage' ? reply(online) : answers(sent), { nearby: true }); await routerPage(page);
  await scanVoucher(page, appURL); await saysAdded(page); await pass(page, 20);
  await expect(page.locator('.connection-state')).toHaveText('Your bundle is in use'); await expect(page.locator('.network-automatic')).toHaveCount(0); expect(asked(requests)).toBe(0);
});
test('when nothing helps the app says that it is not connected yet, with one large button', async ({ page, appURL }) => {
  await page.clock.install(); await page.setViewportSize({ width: 320, height: 568 }); await cameraShowing(page, scannedCode);
  const answers = redeeming(); let lost = true;
  const requests = await nativeApp(page, sent => lost && sent.path === '/api/network/credentials' ? reply({ error: 'request_failed' }, 503) : answers(sent), { nearby: true }); await routerPage(page);
  await scanVoucher(page, appURL); await expect.poll(() => asked(requests)).toBeGreaterThan(0); await pass(page, 170);
  await expect(page.locator('.network-automatic')).toHaveCount(0); await expect(page.locator('.connection-state')).toHaveText('Not connected yet');
  const now = page.getByRole('button', { name: 'Connect now', exact: true }); await expect(now).toBeEnabled();
  const box = (await now.boundingBox())!, bar = (await page.getByRole('navigation').boundingBox())!; expect(box.height).toBeGreaterThanOrEqual(56); expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
  const tries = asked(requests); await pass(page, 30); expect(asked(requests)).toBe(tries);
  lost = false; await now.click(); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible();
});
for (const [end, guest, says] of [['used up', true, 'This bundle is used up.'], ['used up', false, 'This bundle is used up.'], ['never started in time', true, 'This voucher has expired. It had to be started within 30 days.'],
  ['taken back', true, 'You already added this voucher on this phone.'], ['taken back', false, 'This voucher was already redeemed into your account.']] as const) test(`the code of a voucher that was ${end} does not pretend to connect ${guest ? 'a guest' : 'a signed-in customer'}`, async ({ page, appURL }) => {
  await cameraShowing(page, scannedCode);
  const at = (days: number) => new Date(Date.now() + days * 86400_000).toISOString(), started = end !== 'never started in time';
  const over = { id: usageEntitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: started ? '5000000000' : '0', validity_seconds: 604800, purchased_at: at(-31), activated_at: started ? at(-2) : null, revoked_at: end === 'taken back' ? at(-1) : null, start_by: at(-1) };
  const requests = await nativeApp(page, sent => sent.path === '/api/session' ? reply({ customerId, guest }) : sent.path === '/api/vouchers/redeem' ? reply({ entitlementId: usageEntitlementId, replayed: true })
    : sent.path.startsWith('/api/access') ? reply({ customerId, entitlements: [over], hasMore: false, nextOffset: null })
    : sent.path.startsWith('/api/usage') ? reply({ ...usageSnapshot('0', { allowanceBytes: '0' }), entitlementUpdates: [{ ...over, expires_at: null }] }) : wifiReady(sent.path), { nearby: true, hotspot: here.nasId });
  await scanVoucher(page, appURL);
  // The first thing said is what matters now: not that the voucher was added before, but that nothing is left of it.
  await expect(page.locator('.feedback')).toHaveText(says); if (end !== 'taken back') await expect(page.getByText(/^You already added this voucher|^This voucher was already redeemed/)).toHaveCount(0);
  // Without an account nothing may speak of one.
  if (guest) await expect(page.getByText('your account', { exact: false })).toHaveCount(0);
  await expect(page.getByText('You have no data left. Buy a bundle to get back online.')).toBeVisible({ timeout: 5_000 });
  await expect(page.getByText('Connecting you to PasoFi Wi-Fi…')).toHaveCount(0); expect(asked(requests)).toBe(0);
});
// A phone can lose its guest, because the app was installed again or was emptied. The same code,
// entered again, opens the guest who holds the bundle. Synthetic evidence only.
const former = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', nextGuest = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
type Answer = 'opens' | 'opens, answer lost' | 'adds' | 'repeats' | { refuses: string };
function returning({ who = customerId as string | null, guest = true, answer = 'opens' as Answer, left = '4000000000', firstUsedAt = null as string | null, older = false, silent = false } = {}) {
  const state = { who, answer, created: 0, redeemed: [] as { by: string | null; body: unknown }[] };
  const respond = ({ path, method, data }: Sent): Reply | null => {
    if (path === '/api/session' && silent && state.redeemed.length) return reply({ error: 'unavailable' }, 503);
    if (path === '/api/session' && method === 'POST' && !state.who) { state.created++; state.who = nextGuest; }
    if (!state.who && /^\/api\/(v2\/)?(session|usage|access|orders|recovery|ended-bundle|vouchers|network\/session)/.test(path)) return reply({ error: 'not_authenticated' }, 401);
    const { who } = state, holds = who === former || state.answer === 'adds' && state.redeemed.length > 0;
    if (path === '/api/session') return reply({ customerId: who, guest });
    if (path === '/api/vouchers/redeem') {
      state.redeemed.push({ by: who, body: JSON.parse(data!) });
      if (typeof state.answer === 'object') return reply({ error: state.answer.refuses }, 409);
      if (state.answer === 'opens, answer lost') { state.who = null; state.answer = 'opens'; return { ...reply({ error: 'request_failed' }, 503), opens: true }; }
      const opens = state.answer === 'opens'; if (opens) state.who = former;
      return { ...reply({ entitlementId: usageEntitlementId, replayed: state.answer !== 'adds', ...(older || !guest ? {} : { customerId: state.who, ...(opens ? { firstUsedAt } : {}) }) }), opens };
    }
    if (path.startsWith('/api/usage?view=activity')) return reply(accountActivity(who!));
    if (path.startsWith('/api/usage')) return reply(usageSnapshot(holds ? String(5_000_000_000 - Number(left)) : '0', { customerId: who!, allowanceBytes: holds ? '5000000000' : '0' }));
    if (/^\/api\/(v2\/)?access/.test(path)) return reply({ customerId: who, entitlements: holds ? [{ id: usageEntitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: String(5_000_000_000 - Number(left)), validity_seconds: 604800, activated_at: inFuture(-3600_000), revoked_at: null, start_by: inFuture(86_400_000) }] : [], hasMore: false, nextOffset: null });
    if (path === '/api/orders' && method === 'GET') return reply({ customerId: who, orders: [] });
    return wifiReady(path);
  };
  return { state, respond };
}
const enterCode = async (page: Page) => { await (await voucherField(page)).fill(scannedCode); await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click(); };
const openVoucherScreen = async (page: Page, appURL: string) => { await page.goto(appURL); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click(); };
const backAgain = (page: Page) => expect(page.locator('.feedback-success')).toHaveText('Your bundle is back.');
const offer = (page: Page) => page.locator('.customer-voucher-back');

for (const platform of ['android', 'ios'] as const) test(`${platform}: an app without its guest says how the bundle comes back, and the code brings it back`, async ({ page, appURL }) => {
  const { state, respond } = returning(), requests = await nativeApp(page, respond, { platform, nearby: false });
  await page.goto(appURL); await page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).first().click();
  await expect(offer(page).getByText('Had a bundle on this phone? Enter your voucher code to get it back.')).toBeVisible();
  await offer(page).getByRole('button', { name: 'Enter voucher code' }).click();
  await expect(page.getByText('Keep your code private. It brings a lost bundle back.')).toBeVisible();
  // Something private the empty guest left in this app.
  await page.evaluate(id => sessionStorage.setItem(`pamofi.operation:customer:${id}:receipt-pairing`, '{}'), customerId);
  requests.length = 0; await enterCode(page); await backAgain(page);
  expect(state.redeemed).toEqual([{ by: customerId, body: { code: scannedCode, reopen: true } }]);
  // The answer says who is here now, and nothing of the one before is left.
  expect(requests[0].path).toBe('/api/vouchers/redeem');
  expect(await page.evaluate(id => Object.keys(sessionStorage).filter(key => key.includes(id)), customerId)).toEqual([]);
  await expect(page.getByText('First used on', { exact: false })).toHaveCount(0); await expect(offer(page)).toHaveCount(0);
  await expect(connect(page)).toBeEnabled();
  expect(state.created).toBe(0);
});
test('the phone that got its bundle back goes online at its hotspot without another tap', async ({ page, appURL }) => {
  await cameraShowing(page, scannedCode);
  const { state, respond } = returning(), requests = await nativeApp(page, respond, { nearby: true, hotspot: here.nasId }), received = await routerPage(page);
  await scanVoucher(page, appURL);
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 15_000 });
  expect(received).toHaveLength(1); expect(asked(requests)).toBe(1); expect(state.who).toBe(former);
});
test('the bundle comes back although nobody says who is here', async ({ page, appURL }) => {
  await cameraShowing(page, scannedCode);
  const requests = await nativeApp(page, returning({ silent: true }).respond, { nearby: true, hotspot: here.nasId }), received = await routerPage(page);
  await scanVoucher(page, appURL);
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 15_000 });
  expect(received).toHaveLength(1); expect(asked(requests)).toBe(1);
});
// Somebody else may have used the code. The day tells the customer, and the number is one tap away.
test('a bundle that was in use before says since when, and whom to call', async ({ page, appURL }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await nativeApp(page, returning({ firstUsedAt: '2026-12-30T10:00:00.000Z' }).respond, { nearby: false });
  await openVoucherScreen(page, appURL); await enterCode(page); await backAgain(page);
  const line = page.getByText('First used on 30 December. Not you? Please call PasoFi.', { exact: true });
  await expect(line).toBeVisible(); await expect(line.getByRole('link', { name: 'call PasoFi' })).toHaveAttribute('href', 'tel:+263715092221');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true); await page.screenshot({ path: testInfo.outputPath('first-used.png') });
  // It belongs to that message and goes with it.
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Account', exact: true }).click(); await expect(line).toHaveCount(0);
});
test('a bundle that is used up by now is not announced as back', async ({ page, appURL }) => {
  await nativeApp(page, returning({ left: '0' }).respond, { nearby: false });
  await openVoucherScreen(page, appURL); await enterCode(page);
  await expect(page.getByText('You have no data left. Buy a bundle to get back online.')).toBeVisible();
  await expect(page.getByText('Your bundle is back.')).toHaveCount(0);
});
// One bundle runs on one phone at a time, and the service says only that it runs, not on which phone.
// The app says "Connected" for a connection that it made itself.
const shown = (page: Page) => page.locator('.connection-state'), move = (page: Page) => page.getByRole('button', { name: 'Move my Wi-Fi to this phone', exact: true });
const online = (grantId: string, minutesAgo: number, guest = former) => ({ ...usageSnapshot('1000000000', { customerId: guest }), connectivity: 'recent_accounting',
  session: { ...closing().session, grantId, connected: true, accountingStale: false, lastAccountingAt: inFuture(0), chargedBytes: '1000000000', issuedAt: inFuture(-minutesAgo * 60_000) } });
const notConnectedHere = async (page: Page) => { await expect(page.getByText('Connected', { exact: true })).toHaveCount(0); await expect(page.locator('.connection-state.connected, .success-mark')).toHaveCount(0); };
/** Enlarges every text, as a phone set to large text does, and names the parts that are then cut or wider than the phone. */
const spoiltAt = (part: Locator, scale: number) => part.evaluate((part, scale) => {
  const all = [part, ...part.querySelectorAll<HTMLElement>('*')] as HTMLElement[], sizes = all.map(item => parseFloat(getComputedStyle(item).fontSize));
  all.forEach((item, index) => { item.style.fontSize = `${sizes[index] * scale}px`; });
  return all.filter(item => item instanceof HTMLElement && item.clientWidth > 0 && (item.scrollWidth > item.clientWidth + 1 || item.getBoundingClientRect().right > innerWidth)).map(item => item.textContent);
}, scale);
/** In sight without scrolling: inside the screen, and nothing such as the menu at the bottom lies over it. */
const inSight = (button: Locator) => button.evaluate(button => { const { top, left, right, bottom } = button.getBoundingClientRect(); return top >= 0 && bottom <= innerHeight && [top + 2, bottom - 2].every(y => button.contains(document.elementFromPoint((left + right) / 2, y))); });
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
test('a code whose bundle runs on another phone says so, with one button in sight', async ({ page, appURL }, info) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const { state, respond } = returning({ firstUsedAt: '2026-12-30T10:00:00.000Z' }), running = { connected: true };
  const requests = await nativeApp(page, sent => {
    if (sent.path === '/api/network/disconnect') { running.connected = false; return reply({ state: 'disconnect_pending' }, 202); }
    if (state.who !== former || !sent.path.startsWith('/api/usage') || sent.path.includes('activity')) return respond(sent);
    const snapshot = online(attemptId, 60); return reply({ ...snapshot, session: { ...snapshot.session, connected: running.connected, disconnectRequested: !running.connected } });
  }, { nearby: false });
  await openVoucherScreen(page, appURL); await enterCode(page);
  await expect(shown(page)).toHaveText('Your bundle is in use on another phone'); await notConnectedHere(page); await expect(page.getByText('Your bundle is back.')).toHaveCount(0);
  await expect(page.getByText('It may also be this phone’s old connection. That one ends by itself in about two minutes.')).toBeVisible();
  await expect(page.getByText('Is this phone online already? Then there is nothing to do.')).toBeVisible();
  for (const [width, height] of [[390, 760], [320, 760], [320, 568]]) {
    await page.setViewportSize({ width, height }); await page.evaluate(() => scrollTo(0, 0)); await page.screenshot({ path: info.outputPath(`code-elsewhere-${width}x${height}.png`) });
    expect(await noOverflow(page)).toBe(true); if (height === 760) expect(await inSight(move(page)), `${width} x ${height}`).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 760 });
  expect(await page.locator('.customer-workspace').getByRole('button').first().textContent()).toBe('Move my Wi-Fi to this phone');
  await expect(page.getByText('First used on 30 December. Not you? Please call PasoFi.')).toBeVisible();
  // The app closed and opened again knows it still.
  await closedBySystem(page); await page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).first().click();
  await expect(shown(page)).toHaveText('Your bundle is in use on another phone');
  await move(page).click();
  await expect.poll(() => sent(requests, 'POST', '/api/network/disconnect').map(({ data }) => JSON.parse(data!))).toEqual([{ grantId: attemptId, move: true }]);
  await expect(page.getByText('Waiting for your earlier connection to end, then connecting this phone…')).toBeVisible(); await notConnectedHere(page);
});
for (const scale of [1.5, 2]) test(`the button to move, the code and its QR stay whole with letters at ${scale * 100} percent`, async ({ page, appURL }, info) => {
  await page.setViewportSize({ width: 320, height: 760 });
  const { state, respond } = returning(); await nativeApp(page, sent => state.who !== former || sent.path.includes('activity') ? respond(sent) : sent.path.startsWith('/api/usage') ? reply(online(attemptId, 60))
    : /^\/api\/(v2\/)?access/.test(sent.path) ? reply({ customerId: former, entitlements: [held(usageEntitlementId, keepCode)], hasMore: false, nextOffset: null }) : respond(sent), { nearby: false });
  await openVoucherScreen(page, appURL); await enterCode(page); await expect(shown(page)).toHaveText('Your bundle is in use on another phone');
  expect(await spoiltAt(page.locator('.customer-detail-grid'), scale)).toEqual([]);
  await move(page).scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath(`code-elsewhere-large-${scale}.png`) });
  await openUsage(page, appURL); await codeLine(page).getByRole('button', { name: 'Show QR code' }).click(); await expect(codeLine(page).locator('.return-code-qr')).toBeVisible();
  expect(await spoiltAt(codeLine(page), scale)).toEqual([]);
  await codeLine(page).scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath(`usage-code-large-${scale}.png`) });
});
for (const guest of [true, false]) test(`when nobody can tell whose connection it is, the app claims nothing and alarms nobody (${guest ? 'guest' : 'account'})`, async ({ page, appURL }, info) => {
  // For example the router let this phone back in by itself, or the bundle is on another phone.
  await page.setViewportSize({ width: 390, height: 760 });
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest }) : path === '/api/usage' ? reply(online(attemptId, 60, customerId)) : wifiReady(path), { nearby: true });
  await page.goto(appURL); await openAccount(page); await openWifi(page);
  await expect(shown(page)).toHaveText('Your bundle is in use'); await notConnectedHere(page); await expect(page.getByText('another phone', { exact: false })).toHaveCount(0);
  await expect(page.getByText('If this phone is online, there is nothing to do. If not, move your Wi-Fi here.')).toBeVisible(); expect(await inSight(move(page))).toBe(true);
  for (const width of [390, 320]) { await page.setViewportSize({ width, height: 760 }); expect(await noOverflow(page)).toBe(true); await page.screenshot({ path: info.outputPath(`nobody-knows-${width}.png`) }); }
});
for (const platform of ['android', 'ios'] as const) test(`${platform}: a connection made in the app stays this phone’s, and the next one it did not make is not`, async ({ page, appURL }, info) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const line = { now: null as ReturnType<typeof online> | null };
  await nativeApp(page, ({ path }) => path === '/api/usage' && line.now ? reply(line.now) : wifiReady(path), { platform, routerSheet: platform === 'ios', nearby: true }); const received = await routerPage(page);
  await page.goto(appURL); await openAccount(page); await openWifi(page); await connect(page).click();
  if (platform === 'android') { await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible(); expect(received).toHaveLength(1); }
  else await expect.poll(() => page.evaluate(() => (window as any).sheets?.length ?? 0)).toBe(1);
  line.now = online(attemptId, 0, customerId);
  const look = async () => { await page.goto(appURL); await page.evaluate(() => sessionStorage.clear()); await page.goto(appURL); await openAccount(page); await openWifi(page); };
  for (const _ of [1, 2]) { await look(); await expect(shown(page)).toHaveText('Connected'); await expect(shown(page)).toHaveClass(/connected/); }
  await page.screenshot({ path: info.outputPath(`connected-here-${platform}-390.png`) });
  line.now = online(orderId, 0, customerId); await page.getByRole('button', { name: 'Check connection' }).click();
  await expect(shown(page)).toHaveText('Your bundle is in use'); await notConnectedHere(page);
});

// The service hands a customer the voucher code of an unfinished bundle under `returnCode`. Whoever paid in cash
// never saw that code, and it is the way back to the bundle. Made-up codes only.
const keepCode = 'ABCD-EFGH-JKLM-NPQR', codeLine = (page: Page) => page.getByTestId('return-code');
const held = (id: string, returnCode?: string, more: object = {}) => ({ id, bundle_id: 'flex', allowance_type: 'metered', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: inFuture(-86_400_000), revoked_at: null, start_by: inFuture(86_400_000), ...returnCode && { returnCode }, ...more });
const holding = (bundles: object[], { guest = true, vouchers = true } = {}) => ({ path }: Sent) => path === '/api/session' ? reply({ customerId, guest }) : path === '/api/capabilities' ? reply({ ...capabilities, vouchers })
  : /^\/api\/(v2\/)?access/.test(path) ? reply({ customerId, entitlements: bundles, hasMore: false, nextOffset: null }) : null;
const openUsage = async (page: Page, appURL: string) => { await page.goto(appURL); await page.getByRole('button', { name: 'Check usage', exact: true }).click(); await expect(page.getByTestId('live-usage')).toBeVisible(); await expect(page.locator('.customer-bundle-list')).toBeVisible(); };
test('Usage shows the code of a bundle in one line, to copy or to scan', async ({ page, appURL }, info) => {
  await page.setViewportSize({ width: 390, height: 760 }); await nativeApp(page, holding([held(usageEntitlementId, keepCode)]));
  await openUsage(page, appURL);
  await expect(codeLine(page).locator('p').first()).toHaveText(`Your code ${keepCode}`); await expect(codeLine(page)).toContainText('Keep it. It brings your bundle back on this or another phone.');
  await codeLine(page).getByRole('button', { name: 'Copy code' }).click(); await expect(codeLine(page).getByRole('status')).toHaveText('Code copied.');
  expect(await page.evaluate(() => (window as any).copied)).toBe(keepCode); await expect(codeLine(page).getByRole('img')).toHaveCount(0);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 760 }); await codeLine(page).scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath(`usage-code-${width}.png`) });
    expect((await codeLine(page).locator('strong').boundingBox())!.height, 'the code stays in one piece').toBeLessThan(30);
  }
  await codeLine(page).getByRole('button', { name: 'Show QR code' }).click();
  const qr = codeLine(page).locator('.return-code-qr'); await expect(qr).toBeVisible();
  for (const width of [390, 320]) { await page.setViewportSize({ width, height: 760 }); await qr.evaluate(node => node.scrollIntoView({ block: 'center' })); await page.screenshot({ path: info.outputPath(`usage-code-qr-${width}.png`) }); expect(await noOverflow(page)).toBe(true); }
  // A phone's camera reads the link that a printed voucher carries.
  const picture = await page.evaluate(async source => {
    const image = new Image(); image.src = `data:image/png;base64,${source}`; await image.decode();
    const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0);
    return { data: [...context.getImageData(0, 0, canvas.width, canvas.height).data], width: canvas.width, height: canvas.height };
  }, (await qr.screenshot()).toString('base64'));
  expect(jsQR(new Uint8ClampedArray(picture.data), picture.width, picture.height)?.data).toBe('https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=ABCDEFGHJKLMNPQR');
  // The app keeps the code nowhere.
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain('ABCD');
  for (const name of ['Home', 'Account']) { await anyNavigation(page).getByRole('button', { name, exact: true }).click(); await expect(codeLine(page), name).toHaveCount(0); }
});
test('next to a bundle without a code, the app does not promise that the code is enough', async ({ page, appURL }) => {
  await nativeApp(page, holding([held(usageEntitlementId, keepCode), held(orderId, undefined, { activated_at: null })])); await openUsage(page, appURL);
  await expect(codeLine(page)).toContainText('If this phone loses your bundle, PasoFi can find it with this code.'); await expect(codeLine(page)).not.toContainText('It brings your bundle back');
});
for (const [what, respond] of Object.entries({
  'an older service, or a bundle paid by card': holding([held(usageEntitlementId)]),
  'an account, which comes back by signing in': holding([held(usageEntitlementId, keepCode)], { guest: false }),
  'a bundle that is over': holding([held(usageEntitlementId, keepCode, { consumed_bytes: '5000000000' })]),
  'vouchers that are switched off': holding([held(usageEntitlementId, keepCode)], { vouchers: false }),
})) test(`there is no line with a code for ${what}`, async ({ page, appURL }) => {
  await nativeApp(page, respond); await openUsage(page, appURL);
  await expect(codeLine(page)).toHaveCount(0); await expect(page.getByText('Your code', { exact: false })).toHaveCount(0);
});
for (const older of [false, true]) test(older ? 'after a cash sale an older service shows no code, and nothing is missing' : 'once after a cash sale the code is there without asking', async ({ page, appURL }, info) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const desk = cashDesk(); await nativeApp(page, sent => {
    if (sent.path === '/api/session') return reply({ customerId, guest: true });
    if (sent.path === '/api/capabilities') return reply(capabilities);
    if (sent.path === '/api/bundles') return reply({ products: [small] });
    if (/^\/api\/(v2\/)?access/.test(sent.path)) return reply({ customerId, entitlements: desk.redeemed.length ? [held(orderId, older ? undefined : keepCode, { activated_at: null })] : [], hasMore: false, nextOffset: null });
    if (sent.path === '/api/usage') { const data = desk.redeemed.length ? '5000000000' : '0'; return reply(usageSnapshot('0', { allowanceBytes: data, queuedBytes: data })); }
    // The sale shows without a cancel before it.
    const sale = desk.codes.find(item => item.status === 'ready' && sent.path.endsWith(`/receipt-pairings/${item.id}`)); if (sale) return reply(paidAnswer(sale.bundleId));
    return desk.respond(sent) ?? wifiReady(sent.path);
  }, { nearby: false });
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  desk.codes[0].status = 'ready';
  await expect(page.locator('.feedback-success')).toBeVisible({ timeout: 15_000 }); await expect(shown(page)).toBeVisible(); expect(desk.redeemed).toHaveLength(1);
  if (older) { await page.waitForTimeout(500); await expect(codeLine(page)).toHaveCount(0); return; }
  await expect(codeLine(page)).toContainText(keepCode); await page.waitForTimeout(800);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 760 }); await page.evaluate(() => scrollTo(0, 0)); await page.screenshot({ path: info.outputPath(`after-cash-sale-${width}.png`) });
    await page.screenshot({ path: info.outputPath(`after-cash-sale-${width}-whole-page.png`), fullPage: true }); expect(await noOverflow(page)).toBe(true);
  }
  // Once: afterwards it is under Usage.
  await anyNavigation(page).getByRole('button', { name: 'Home', exact: true }).click(); await homeTask(page, 'Connect to Wi-Fi').click();
  await expect(shown(page)).toBeVisible(); await expect(codeLine(page)).toHaveCount(0);
});
test('when the answer is lost, the same code works again from a new guest', async ({ page, appURL }) => {
  const { state, respond } = returning({ answer: 'opens, answer lost' }); await nativeApp(page, respond, { nearby: false });
  await openVoucherScreen(page, appURL); await enterCode(page);
  await expect(page.locator('.feedback-problem')).toBeVisible(); await expect(page.getByLabel('Voucher code')).toHaveValue(/ABCD/);
  // The code is still in the field, and the ended session of the empty guest is no obstacle.
  await page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }).click(); await backAgain(page);
  expect(state.created).toBe(1); expect(state.redeemed.map(({ by }) => by)).toEqual([customerId, nextGuest]);
});
for (const older of [false, true]) test(`a new voucher is added although nobody says who is here${older ? ', and the service is older' : ''}`, async ({ page, appURL }) => {
  const { respond } = returning({ answer: 'adds', older, silent: true }); await nativeApp(page, respond, { nearby: false });
  await openVoucherScreen(page, appURL); await enterCode(page); await saysAdded(page);
});
for (const [refuses, says] of [
  ['voucher_expired', 'This voucher has expired. It had to be started within 30 days.'],
  ['voucher_used_up', 'This bundle is used up.'],
  ['voucher_in_account', 'This voucher is in a PasoFi account. Sign in to use it.'],
  ['voucher_signed_in', 'This voucher was used without an account. To get its bundle back, sign out and enter the code again.'],
  ['voucher_window_in_use', 'You already have a bundle or a payment here, so nothing was changed. Enter this code again when yours is used up.'],
  ['voucher_needs_help', 'We can bring this bundle back with you. Please call PasoFi on +263 715 092 221.'],
  ['voucher_open_limit', 'This code was entered too often today. Try again tomorrow, or call PasoFi on +263 715 092 221.'],
]) test(`a code that cannot bring the bundle back says why (${refuses})`, async ({ page, appURL }) => {
  const { state, respond } = returning({ answer: { refuses } }); await nativeApp(page, respond, { nearby: true });
  await openVoucherScreen(page, appURL); await enterCode(page);
  await expect(page.locator('.feedback-failed')).toHaveText(says); await expect(page.getByLabel('Voucher code')).toHaveValue(/ABCD/);
  expect(state.who).toBe(customerId); expect(state.redeemed).toHaveLength(1);
});
test('a signed-in customer keeps their account when they enter their own code again', async ({ page, appURL }) => {
  const { state, respond } = returning({ who: former, guest: false, answer: 'repeats' }); await nativeApp(page, respond, { nearby: false });
  await openVoucherScreen(page, appURL); await enterCode(page);
  await expect(page.getByText('This voucher was already redeemed into your account.')).toBeVisible(); await expect(page.getByText('Your bundle is back.')).toHaveCount(0);
  expect(state.who).toBe(former);
});
for (const [who, options] of [['a guest with a bundle', { who: former }], ['a signed-in customer without one', { guest: false }]] as const) test(`the line about a lost bundle is not shown to ${who}`, async ({ page, appURL }) => {
  await nativeApp(page, returning(options).respond);
  await page.goto(appURL); await page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).first().click();
  await expect(page.locator('.connection-state')).toHaveText('Not connected'); await expect(offer(page)).toHaveCount(0);
});
test('moving Wi-Fi says only what is true when the hotspots cannot be loaded', async ({ page, appURL }) => {
  await page.clock.install();
  const state = { open: true, moving: false, lost: false }, earlierOne = closing();
  const requests = await nativeApp(page, ({ path }) => {
    if (path === '/api/network/disconnect') { state.moving = true; return reply({ status: 'disconnecting' }); }
    if (path === '/api/network/sites') return reply({ error: 'request_failed' }, 503);
    if (path.startsWith('/api/usage') && !path.includes('activity')) return state.lost ? reply({ error: 'request_failed' }, 503)
      : reply(state.open ? { ...earlierOne, asOf: new Date().toISOString(), session: { ...earlierOne.session, disconnectRequested: state.moving } } : usageSnapshot('0'));
    return null;
  }, { nearby: true });
  await page.goto(appURL); await openAccount(page); await openWifi(page); await pass(page, 5);
  await page.getByRole('button', { name: 'Move my Wi-Fi to this phone' }).click();
  const moving = page.getByText('Moving your Wi-Fi to this phone. Ending the earlier connection first; this usually takes under a minute.', { exact: true });
  await expect(moving).toBeVisible(); await pass(page, 10); await expect(moving).toBeVisible();
  // Moving is not the same as staying offline, so the service is told.
  expect(sent(requests, 'POST', '/api/network/disconnect').map(({ data }) => JSON.parse(data!))).toEqual([{ grantId: attemptId, move: true }]);
  // The earlier connection has ended, so nothing is being ended any more.
  state.open = false; await pass(page, 20); await expect(moving).toHaveCount(0);
  // Nothing answers from now on. What is known to have ended must not be called open when the time is over.
  state.lost = true; await pass(page, 240);
  await expect(page.locator('.network-automatic')).toHaveCount(0); await expect(page.getByText('hasn’t closed yet', { exact: false })).toHaveCount(0);
  expect(asked(requests)).toBe(0);
});
test('Disconnect alone asks the service to end the connection, not to move it', async ({ page, appURL }) => {
  const requests = await hotspots(page, appURL, { startedMinutesAgo: 5 });
  await openAccount(page); await openWifi(page);
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click(); await expect(page.locator('.connection-state')).toHaveText('Not connected');
  expect(sent(requests, 'POST', '/api/network/disconnect').map(({ data }) => JSON.parse(data!))).toEqual([{ grantId: attemptId }]);
});
// Many phones switch the screen off long before the wait is over, and then the app stands still.
const screenOff = (page: Page, off: boolean) => page.evaluate(hidden => { Object.defineProperty(document, 'hidden', { configurable: true, value: hidden }); Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' }); document.dispatchEvent(new Event('visibilitychange')); }, off);
async function lockedWhileWaiting(page: Page, appURL: string) {
  await page.clock.install(); await cameraShowing(page, scannedCode);
  const answers = redeeming(), state = { open: true, nearby: true };
  await page.exposeFunction('__nearby', () => state.nearby);
  const requests = await nativeApp(page, sent => state.open && sent.path === '/api/usage' ? reply(closing()) : answers(sent), { nearby: true }), received = await routerPage(page);
  await scanVoucher(page, appURL); await pass(page, 20); await expect(page.getByText('Reconnecting. This can take up to 2 minutes. Keep PasoFi open.')).toBeVisible();
  await screenOff(page, true);
  return { state, requests, received };
}
test('a phone that locked itself during the wait connects when it is unlocked', async ({ page, appURL }) => {
  const { state, requests, received } = await lockedWhileWaiting(page, appURL);
  // Some phones let an app in the background run for a moment now and then. Nothing starts while nobody looks.
  state.open = false; await page.clock.fastForward(180_000); await pass(page, 40); expect(asked(requests)).toBe(0);
  await screenOff(page, false);
  await expect(async () => { await pass(page, 5); await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 20_000 });
  expect(asked(requests)).toBe(1); expect(received).toHaveLength(1);
});
for (const [what, minutes, open, nearby] of [['the earlier connection is still open', 3, true, true], ['hours have passed', 180, false, true], ['it has left PasoFi Wi-Fi', 3, false, false]] as const) test(`an unlocked phone does not connect by itself when ${what}`, async ({ page, appURL }) => {
  const { state, requests } = await lockedWhileWaiting(page, appURL);
  state.open = open; state.nearby = nearby; await page.clock.fastForward(minutes * 60_000); await screenOff(page, false); await pass(page, 40);
  expect(asked(requests)).toBe(0); await expect(page.locator('.network-automatic')).toHaveCount(0);
  if (open) { await expect(page.getByRole('button', { name: 'Move my Wi-Fi to this phone' })).toBeEnabled(); return; }
  await expect(page.locator('.connection-state')).toHaveText('Not connected yet'); await expect(page.getByRole('button', { name: 'Connect now', exact: true })).toBeEnabled();
});
test('while the earlier connection is open no button to connect is named, because there is none', async ({ page, appURL }) => {
  await page.clock.install(); await cameraShowing(page, scannedCode);
  const answers = redeeming(); let open = true;
  await nativeApp(page, sent => open && sent.path === '/api/usage' ? reply(closing()) : answers(sent), { nearby: true });
  await scanVoucher(page, appURL); await pass(page, 5);
  await page.locator('.network-automatic').getByRole('button').click();
  await expect(page.getByText('Automatic sign-in cancelled.', { exact: true })).toBeVisible(); await expect(connect(page)).toHaveCount(0);
  open = false; await pass(page, 30); await expect(connect(page)).toBeEnabled();
});
for (const cancelled of [true, false]) test(`a prepared sign-in without an answer: the button and the text use the same words ${cancelled ? 'after Cancel' : 'when the time is over'}`, async ({ page, appURL }) => {
  await page.clock.install(); await cameraShowing(page, scannedCode);
  const answers = redeeming(); let pending = false;
  const requests = await nativeApp(page, sent => {
    // The service has prepared the sign-in, but its answer never arrives.
    if (sent.path === '/api/network/credentials') { pending = true; return reply({ error: 'request_failed' }, 503); }
    return pending && sent.path === '/api/usage' ? reply({ ...closing(), connectivity: 'pending', session: { ...closing().session, state: 'pending', lastAccountingAt: null, accountingStale: false } }) : answers(sent);
  }, { nearby: true });
  await scanVoucher(page, appURL); await expect.poll(() => asked(requests)).toBeGreaterThan(0); await pass(page, cancelled ? 2 : 170);
  const now = page.getByRole('button', { name: 'Connect now', exact: true }), again = page.getByRole('button', { name: 'Retry connection', exact: true });
  if (!cancelled) { await expect(page.locator('.connection-state')).toHaveText('Not connected yet'); await expect(now).toBeEnabled(); await expect(again).toHaveCount(0); return; }
  await page.locator('.network-automatic').getByRole('button').click();
  await expect(page.getByText('Automatic sign-in cancelled. Choose Retry connection when you are ready.', { exact: true })).toBeVisible(); await expect(again).toBeEnabled(); await expect(now).toHaveCount(0);
});
test('a camera that is not allowed leaves the code field, and Back closes the camera first', async ({ page, appURL }) => {
  await cameraShowing(page, null, 'NotAllowedError');
  const requests = await nativeApp(page, redeeming());
  await scanVoucher(page, appURL);
  await expect(page.getByLabel('Voucher code', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Scan voucher' })).toHaveCount(0);
  expect(sent(requests, 'POST', '/api/vouchers/redeem')).toHaveLength(0);
  // The large button stays in its place above the field.
  const scan = page.getByRole('button', { name: 'Scan voucher', exact: true }), card = (await page.locator('.customer-voucher-scan').boundingBox())!, box = (await scan.boundingBox())!;
  await expect(scan).toHaveClass('primary'); expect(box.height).toBeGreaterThanOrEqual(52); expect(Math.abs(box.width - card.width)).toBeLessThan(1); expect(Math.abs(box.y - card.y)).toBeLessThan(1);
  // Allowed now: the camera is open, sees nothing yet, and Android's Back closes only the camera.
  await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { const canvas = document.createElement('canvas'); canvas.getContext('2d')!.fillRect(0, 0, 9, 9); return canvas.captureStream(5); }; });
  await scan.click();
  const camera = page.getByRole('dialog', { name: 'Scan voucher' }); await expect(camera).toBeVisible();
  await page.evaluate(() => (window as any).pressBack({ canGoBack: false })); await expect(camera).toHaveCount(0);
  const field = page.getByLabel('Voucher code', { exact: true }); await expect(field).toBeFocused(); await expect(scan).toHaveClass('primary');
  // With a code in the field redeeming comes first; the scan button is still there, full size.
  await field.fill('ABCD'); await expect(scan).toHaveClass('secondary'); expect((await scan.boundingBox())!.height).toBeGreaterThanOrEqual(52);
  await expect(page.locator('.customer-voucher-form').getByRole('button', { name: 'Redeem voucher', exact: true })).toHaveClass('primary');
});

test('closing the staff page keeps the way back to it on every screen, for staff only', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ error: 'not_authenticated' }, 401) : null);
  await page.goto(appURL);
  const bar = page.getByRole('region', { name: 'PasoFi staff', exact: true });
  await expect(page.getByRole('button', { name: 'Redeem voucher' }).first()).toBeVisible(); await expect(bar).toHaveCount(0);
  await openAccount(page);
  await expect(page.getByRole('button', { name: /^Sign (up|in)/ }).first()).toBeVisible(); await expect(bar).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('pasofi.staffHere', '1')); await page.reload();
  const open = bar.getByRole('button', { name: 'Staff workspace', exact: true });
  for (const screen of ['Home', 'Bundles', 'History', 'Account']) {
    await page.getByRole('navigation').getByRole('button', { name: screen, exact: true }).click(); await expect(open).toBeInViewport();
  }
  await open.click();
  await expect.poll(() => page.evaluate(() => (window as any).browserPages)).toEqual([`${apiOrigin}/admin`]);
  await page.evaluate(() => { (window as any).browserFails = true; }); await open.click();
  await expect(bar.getByRole('alert')).toHaveText('The staff workspace could not be opened. Please try again.');
});

for (const session of ['nobody', 'guest'] as const) test(`staff find their sign-in under Account on a phone that never saw staff (${session})`, async ({ page, appURL }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await nativeApp(page, ({ path }) => path === '/api/session' ? session === 'guest' ? reply({ customerId, guest: true }) : reply({ error: 'not_authenticated' }, 401) : null);
  await page.goto(appURL);
  const entry = page.getByRole('button', { name: 'Staff sign-in', exact: true }), bar = page.getByRole('region', { name: 'PasoFi staff', exact: true });
  const account = () => page.getByRole('navigation').getByRole('button', { name: 'Account', exact: true }).click();
  const opened = (count: number) => expect.poll(() => page.evaluate(() => (window as any).browserPages?.length ?? 0)).toBe(count);
  await account(); await expect(entry).toBeInViewport({ ratio: 1 });
  expect((await entry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await entry.click(); await opened(1);
  // Closed again at once, as a customer would by mistake: the bar goes, the entry stays.
  await page.evaluate(() => (window as any).closeBrowser()); await expect(bar).toHaveCount(0); await expect(entry).toBeInViewport({ ratio: 1 });
  await entry.click(); await opened(2); await expect(bar).toBeVisible(); await expect(entry).toHaveCount(0);
  // Put away, or on another day: Account still leads there.
  await bar.getByRole('button', { name: 'Not staff? Hide' }).click(); await expect(entry).toBeInViewport({ ratio: 1 });
  await page.reload(); await account(); await expect(entry).toBeInViewport({ ratio: 1 });
});

test('on a slow connection the staff entry comes once and stays while Account goes on loading', async ({ page, appURL }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  // The page's own clock moves only when the test says so: a busy computer changes nothing.
  await page.clock.install({ time: new Date('2026-01-05T08:00:00Z') }); await page.clock.pauseAt(new Date('2026-01-05T08:00:01Z'));
  const gate = () => { let open!: () => void; const held = new Promise<void>(resolve => { open = resolve; }); return { open, held }; };
  const service = gate(), session = gate();
  await nativeApp(page, async ({ path }) => {
    if (path === '/api/capabilities') await service.held;
    if (path !== '/api/session') return null;
    await session.held; return reply({ error: 'not_authenticated' }, 401);
  });
  const entry = page.locator('.staff-entry').getByRole('button', { name: 'Staff sign-in', exact: true });
  const shown = (what: Locator) => expect(async () => { await page.clock.runFor(100); expect(await what.isVisible()).toBe(true); }).toPass();
  const account = page.getByRole('navigation').getByRole('button', { name: 'Account', exact: true });
  await page.goto(appURL); await shown(account); await account.click();
  await expect(page.getByText('Loading…', { exact: true })).toBeVisible();
  await page.clock.runFor(1_200); await expect(entry).toHaveCount(0);
  // Another press is not another visit.
  await account.click(); await page.clock.runFor(1_200); await expect(entry).toHaveCount(0);
  await account.click(); await page.clock.runFor(200); await expect(entry).toBeInViewport({ ratio: 1 });
  service.open(); await shown(page.getByText('Checking your account…', { exact: true }));
  await expect(entry).toBeInViewport({ ratio: 1 });
  session.open(); await shown(page.getByRole('button', { name: 'Sign up or sign in', exact: true }));
  await expect(entry).toBeInViewport({ ratio: 1 });
});

test('trying again does not take the staff entry away from a page that has failed', async ({ page, appURL }) => {
  let failing = true, open!: () => void; const held = new Promise<void>(resolve => { open = resolve; });
  await nativeApp(page, async ({ path }) => {
    if (path === '/api/session') return reply({ error: 'not_authenticated' }, 401);
    if (path !== '/api/capabilities') return null;
    if (failing) return reply({ error: 'unavailable' }, 503);
    await held; return null;
  });
  await page.goto(appURL); await openAccount(page);
  const entry = page.locator('.staff-entry').getByRole('button', { name: 'Staff sign-in', exact: true });
  await expect(entry).toBeVisible({ timeout: 15_000 });
  failing = false; await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByText('Loading…', { exact: true })).toBeVisible();
  expect(await entry.isVisible()).toBe(true);
  open(); await expect(page.getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeVisible();
  await expect(entry).toBeVisible();
});

for (const button of ['Connect to Wi-Fi', 'Check usage']) test(`the notice about a failed opening goes with the first good balance (${button})`, async ({ page, appURL }) => {
  await page.clock.install(); let down = true;
  await nativeApp(page, ({ path }) => down && ['/api/access', '/api/usage', '/api/network', '/api/orders'].some(name => path.startsWith(name)) ? reply({ error: 'unavailable' }, 502) : null);
  await page.goto(appURL);
  await page.getByRole('button', { name: button, exact: true }).first().click();
  const notice = page.getByText('PasoFi could not be reached. Trying again…', { exact: true });
  await expect(notice).toBeVisible();
  await expect(page.getByText(/A request may still have completed/)).toHaveCount(0);
  down = false; await page.clock.runFor(11_000);
  await expect(notice).toHaveCount(0);
});

// Customers come back after their Wi-Fi dropped, on a weak line. An answer that gets lost while
// a screen finds out who is here must never leave a screen that only closing the app brings back.
const unanswered = (page: Page) => page.getByText('PasoFi could not be reached. Trying again…', { exact: true });
const hotspotHere = { nasId: '11111111-1111-4111-8111-111111111111', siteId: site.id, siteName: site.name, name: 'Shop hotspot', loginUrl: 'https://login.pasofi.mobile.onesa.eu/login' };
const ownBundle = { id: usageEntitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: inFuture(86400_000), allowance_type: 'metered' };
/** A service whose answers to the paths in `lost` never arrive. */
async function weakLine(page: Page, { guest = false, lost = ['/api/session'], respond = (() => null) as (request: Sent) => Reply | null } = {}) {
  const state = { lost: new Set(lost), signedOut: false, held: null as Promise<void> | null };
  const requests = await nativeApp(page, async request => {
    const path = request.path.split('?')[0].replace('/api/v2/', '/api/');
    if (path === '/api/session' && state.held) await state.held;
    if (state.lost.has(path)) return reply({ error: 'unavailable' }, 502);
    if (path === '/api/session' && request.method === 'GET') return state.signedOut ? reply({ error: 'not_authenticated' }, 401) : reply({ customerId, guest, ...(guest ? {} : { email: 'customer@example.test' }) });
    if (path === '/api/network/sites') return reply({ accessPoints: [hotspotHere] });
    if (path === '/api/access') return respond(request) ?? reply({ customerId, entitlements: [ownBundle], hasMore: false, nextOffset: null });
    return respond(request);
  });
  return { state, requests, sessions: () => sent(requests, 'GET', '/api/session').length };
}
const openScreen = async (page: Page, appURL: string, name: string) => {
  await page.goto(appURL);
  await (['History', 'Account'].includes(name) ? navigation(page) : page).getByRole('button', { name, exact: true }).first().click();
};

test('a single lost answer to the account check is asked again before anything is said', async ({ page, appURL }) => {
  const { state, sessions } = await weakLine(page);
  await openScreen(page, appURL, 'Connect to Wi-Fi');
  await expect.poll(sessions).toBeGreaterThan(0); state.lost.clear();
  await expect(connect(page)).toBeVisible({ timeout: 15_000 });
  await expect(unanswered(page)).toHaveCount(0);
});

for (const screen of ['Connect to Wi-Fi', 'Check usage', 'History', 'Account', 'Redeem voucher']) test(`${screen} says only that PasoFi does not answer, then opens by itself`, async ({ page, appURL }) => {
  await page.clock.install();
  const { state, sessions } = await weakLine(page);
  await openScreen(page, appURL, screen);
  const notice = unanswered(page); await expect(notice).toBeVisible({ timeout: 15_000 });
  // Nobody knows yet whether this customer is signed in, so nothing here speaks for or against it.
  const untrue = page.getByText(/You are (signed out|not signed in)|No bundle activity yet|Sign up if you are new|saved on this device|on your account/);
  const signIn = page.getByRole('button', { name: 'Sign up or sign in', exact: true });
  // Account is still the place to sign in.
  await expect(untrue).toHaveCount(0); await expect(signIn).toHaveCount(screen === 'Account' ? 1 : 0);
  const before = sessions(); await page.clock.runFor(20_000);
  await expect.poll(sessions).toBe(before + 1); await expect(notice).toHaveCount(1);
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(notice).toHaveCount(0); await expect(signIn).toHaveCount(0);
  if (screen === 'Connect to Wi-Fi') await expect(connect(page)).toBeEnabled();
  if (screen === 'Check usage') { await expect(page.getByTestId('usage-remaining')).toBeVisible(); await expect(page.locator(`[data-entitlement-id="${usageEntitlementId}"]`)).toBeVisible(); }
  if (screen === 'History') await expect(page.locator(`[data-entitlement-id="${usageEntitlementId}"]`)).toBeVisible();
  if (screen === 'Account') await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  if (screen === 'Redeem voucher') await expect(page.getByText('The bundle goes on your account', { exact: false })).toBeVisible();
  const opened = sessions(); await page.clock.runFor(60_000); expect(sessions() - opened).toBeLessThanOrEqual(1);
});

test('the account check repeats at once when the phone is online or the app is looked at again, never hidden and never twice at once', async ({ page, appURL }) => {
  await page.clock.install(); const { state, sessions } = await weakLine(page);
  const look = (hidden: boolean) => page.evaluate(value => { Object.defineProperty(document, 'hidden', { configurable: true, value }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
  const online = () => page.evaluate(() => dispatchEvent(new Event('online')));
  await openScreen(page, appURL, 'Connect to Wi-Fi'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  await look(true); const before = sessions();
  await page.clock.runFor(120_000); await online(); expect(sessions()).toBe(before);
  let release!: () => void; state.held = new Promise(resolve => { release = resolve; });
  await look(false); await expect.poll(sessions).toBe(before + 1);
  await online(); await page.clock.runFor(8_000); expect(sessions()).toBe(before + 1);
  state.lost.clear(); state.held = null; release();
  await expect(unanswered(page)).toHaveCount(0); await expect(connect(page)).toBeEnabled();
});

test('one lost answer to the service check does not take an open screen away', async ({ page, appURL }) => {
  await page.clock.install(); const { state, requests } = await weakLine(page, { lost: [] });
  await openScreen(page, appURL, 'Check usage'); await expect(page.getByTestId('usage-remaining')).toBeVisible();
  await page.clock.runFor(30_000); const before = sent(requests, 'GET', '/api/capabilities').length;
  state.lost.add('/api/capabilities');
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'History', exact: true }).click();
  await expect.poll(() => sent(requests, 'GET', '/api/capabilities').length).toBe(before + 1); state.lost.clear();
  await page.clock.runFor(2_000);
  await expect(page.locator(`[data-entitlement-id="${usageEntitlementId}"]`)).toBeVisible();
  await expect(page.getByText('PasoFi could not be reached', { exact: false })).toHaveCount(0);
  await expect.poll(() => sent(requests, 'GET', '/api/capabilities').length).toBe(before + 2);
});

test('a screen that the service check took away comes back by itself', async ({ page, appURL }) => {
  await page.clock.install(); const { state, requests } = await weakLine(page, { lost: [] });
  await openScreen(page, appURL, 'Check usage'); await expect(page.getByTestId('usage-remaining')).toBeVisible();
  await page.clock.runFor(30_000); state.lost.add('/api/capabilities');
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'History', exact: true }).click();
  const problem = page.getByText('PasoFi could not be reached', { exact: false });
  await expect(async () => { await page.clock.runFor(1_000); await expect(problem).toBeVisible({ timeout: 200 }); }).toPass({ timeout: 15_000 });
  // The explanation stays while the app asks again.
  const before = sent(requests, 'GET', '/api/capabilities').length; await page.clock.runFor(20_000);
  await expect.poll(() => sent(requests, 'GET', '/api/capabilities').length).toBeGreaterThan(before); await expect(problem).toBeVisible();
  state.lost.clear(); await page.clock.runFor(21_000);
  await expect(problem).toHaveCount(0); await expect(page.locator(`[data-entitlement-id="${usageEntitlementId}"]`)).toBeVisible();
});

test('a clear answer that nobody is signed in ends the repeats', async ({ page, appURL }) => {
  await page.clock.install(); const { state, sessions } = await weakLine(page); state.signedOut = true;
  await openScreen(page, appURL, 'Connect to Wi-Fi'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(unanswered(page)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeVisible();
  const before = sessions(); await page.clock.runFor(60_000); expect(sessions()).toBe(before);
});

test('a saved cash code is fetched once when the screen opens late', async ({ page, appURL }) => {
  const desk = cashDesk(); await page.clock.install();
  const { state, requests } = await weakLine(page, { lost: [], respond: desk.respond });
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  state.lost.add('/api/session'); await closedBySystem(page);
  await page.getByRole('button', { name: 'Check usage', exact: true }).click(); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  const asks = () => requests.filter(request => request.method === 'POST' && /receipt-pairings$/.test(request.path)).length, before = asks();
  state.lost.clear(); await page.clock.runFor(20_000);
  // As at any other opening, the code that is waiting comes up.
  await expect(codeCard(page).getByText('CODEAAAAAA', { exact: true })).toBeVisible();
  await page.evaluate(() => dispatchEvent(new Event('online'))); await page.clock.runFor(45_000);
  expect(asks()).toBe(before + 1); expect(desk.codes).toHaveLength(1);
});

test('a customer who has gone on to another screen meanwhile stays there', async ({ page, appURL }) => {
  const desk = cashDesk(); await page.clock.install();
  const { state } = await weakLine(page, { lost: [], respond: desk.respond });
  await page.goto(appURL); await chooseInCatalogue(page, small); await getCode(page).click(); await expect(codeCard(page)).toBeVisible();
  state.lost.add('/api/session'); await closedBySystem(page);
  await page.getByRole('button', { name: 'Check usage', exact: true }).click(); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Purchases', exact: true }).click();
  await expect(unanswered(page)).toHaveCount(1);
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(unanswered(page)).toHaveCount(0); await expect(page.getByRole('button', { name: /^Your cash purchase is waiting/ })).toBeVisible();
  await expect(codeCard(page)).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Purchases', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('a voucher code and the cursor in it survive the late opening', async ({ page, appURL }) => {
  await page.clock.install(); const { state } = await weakLine(page);
  await openScreen(page, appURL, 'Redeem voucher'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  const field = await voucherField(page); await field.click(); await page.keyboard.type('ABCDE'); const typed = await field.inputValue();
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(unanswered(page)).toHaveCount(0); await expect(page.getByText('The bundle goes on your account', { exact: false })).toBeVisible();
  await expect(field).toBeFocused(); await expect(field).toHaveValue(typed);
});

test('a guest session is not extended by a late opening, because that would stop what the customer is doing', async ({ page, appURL }) => {
  await page.clock.install(); const { state, requests } = await weakLine(page, { guest: true });
  await openScreen(page, appURL, 'Account'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  const entry = page.locator('.staff-entry').getByRole('button', { name: 'Staff sign-in', exact: true }); await expect(entry).toBeVisible();
  // Nobody takes the staff entry away while the account of a guest opens.
  await page.evaluate(() => { const gone = new MutationObserver(() => { if (!document.querySelector('.staff-entry')) (window as any).entryGone = true; }); gone.observe(document.body, { childList: true, subtree: true }); });
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(page.getByText('If you bought something in this app, sign up to keep it.', { exact: true })).toBeVisible();
  await expect.poll(() => requests.some(request => request.path.startsWith('/api/access'))).toBe(true);
  expect(await page.evaluate(() => (window as any).entryGone)).toBeUndefined(); await expect(entry).toBeVisible();
  expect(sent(requests, 'POST', '/api/session')).toHaveLength(0);
});

test('hotspot locations that could not be loaded come by themselves', async ({ page, appURL }) => {
  await page.clock.install(); const { state } = await weakLine(page, { lost: ['/api/network/sites'] });
  await openScreen(page, appURL, 'Connect to Wi-Fi');
  const retry = page.getByRole('button', { name: 'Retry locations' }); await expect(retry).toBeVisible({ timeout: 15_000 });
  state.lost.clear(); await page.clock.runFor(20_000);
  await expect(retry).toHaveCount(0); await expect(connect(page)).toBeEnabled();
});

test('History drops the notice about a failed opening once its purchases have loaded', async ({ page, appURL }) => {
  await page.clock.install(); const { state } = await weakLine(page, { lost: ['/api/access', '/api/usage', '/api/orders'] });
  await openScreen(page, appURL, 'History'); await expect(unanswered(page)).toBeVisible({ timeout: 15_000 });
  // Without the list, nothing may say that there is no bundle.
  await expect(page.getByText('No bundle activity yet.')).toHaveCount(0);
  const again = page.getByRole('button', { name: 'Try again', exact: true }).first(); await expect(again).toBeVisible();
  state.lost.clear(); await again.click();
  await expect(again).toHaveCount(0); await expect(unanswered(page)).toHaveCount(0);
  await expect(page.locator(`[data-entitlement-id="${usageEntitlementId}"]`)).toBeVisible();
});

test('a signed-in customer on a slow connection gets the staff entry once at most, not at every visit', async ({ page, appURL }) => {
  await page.clock.install(); const { state, sessions } = await weakLine(page, { lost: [] });
  await openScreen(page, appURL, 'Account'); await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await page.getByRole('navigation').getByRole('button', { name: 'Home', exact: true }).click();
  let release!: () => void; state.held = new Promise(resolve => { release = resolve; }); const before = sessions();
  await openAccount(page); await expect.poll(sessions).toBeGreaterThan(before);
  await page.clock.runFor(4_000); await expect(page.getByText('Checking your account…', { exact: true })).toBeVisible();
  await expect(page.locator('.staff-entry')).toHaveCount(0);
  state.held = null; release(); await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  // After signing out nobody is known here any more.
  await page.getByRole('button', { name: 'Sign out', exact: true }).click(); await expect(page.getByText('You have signed out of PasoFi on this device.', { exact: true })).toBeVisible();
  await page.getByRole('navigation').getByRole('button', { name: 'Home', exact: true }).click();
  state.signedOut = true; state.held = new Promise(resolve => { release = resolve; });
  await openAccount(page); await page.clock.runFor(3_000);
  await expect(page.locator('.staff-entry').getByRole('button', { name: 'Staff sign-in', exact: true })).toBeVisible();
  state.held = null; release();
});

test('staff find their sign-in when the service does not answer, and hear when the page cannot open', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/capabilities' ? reply({ error: 'unavailable' }, 503) : null);
  await page.goto(appURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  const entry = page.getByRole('button', { name: 'Staff sign-in', exact: true });
  await expect(entry).toBeVisible({ timeout: 15_000 });
  await page.evaluate(() => { (window as any).browserFails = true; }); await entry.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Staff sign-in could not be opened. Please try again.' })).toBeVisible();
});

test('a signed-in customer has no staff entry among the account things', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest: false, email: 'customer@example.invalid' }) : null);
  await page.goto(appURL);
  await page.getByRole('navigation').getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Staff sign-in' })).toHaveCount(0);
});

test('a customer who opened the staff page by mistake is not taken for staff, and anyone can put the button away', async ({ page, appURL }) => {
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ error: 'not_authenticated' }, 401) : null);
  await page.goto(appURL);
  const bar = page.getByRole('region', { name: 'PasoFi staff', exact: true });
  const openedPages = (count: number) => expect.poll(() => page.evaluate(() => (window as any).browserPages?.length ?? 0)).toBe(count);
  // The link in Help is there only in an app that talks to the real service, so it is opened here as that link does.
  const fromHelp = () => page.evaluate(async () => { const { openStaffWorkspace } = await import('/src/staff-here.ts' as string); await openStaffWorkspace(); });
  await fromHelp(); await openedPages(1); await expect(bar).toBeVisible();
  await page.evaluate(() => (window as any).closeBrowser()); await expect(bar).toHaveCount(0);
  // Whoever comes back a second time means it, however short that visit is.
  await fromHelp(); await openedPages(2); await page.evaluate(() => (window as any).closeBrowser());
  await page.waitForTimeout(300); await expect(bar).toBeVisible();
  await page.reload(); await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Not staff? Hide' }).click(); await expect(bar).toHaveCount(0);
  await page.reload(); await expect(page.getByRole('button', { name: 'Redeem voucher' }).first()).toBeVisible(); await expect(bar).toHaveCount(0);
});

// Every way an iPad shows the app: upright, on its side, and beside another app.
for (const [width, height] of [[375, 1180], [507, 820], [820, 1180], [1180, 820], [1366, 1024]]) test(`every screen fits an iPad at ${width} by ${height}`, async ({ page, appURL }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem('pasofi.staffHere', '1'));
  await page.setViewportSize({ width, height });
  await nativeApp(page, ({ path }) => path === '/api/session' ? reply({ customerId, guest: true }) : null, { platform: 'ios' });
  await page.goto(appURL);
  const fits = async (name: string) => {
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), name).toBeLessThanOrEqual(0);
    await expect(page.getByRole('region', { name: 'PasoFi staff', exact: true })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
  };
  const home = () => page.getByRole('button', { name: 'PasoFi home', exact: true }).click();
  await fits('Home');
  for (const name of ['Bundles', 'History', 'Account']) { await page.getByRole('navigation').getByRole('button', { name, exact: true }).click(); await fits(name); }
  for (const name of ['Connect to Wi-Fi', 'Redeem voucher', 'Hotspot locations']) { await home(); await page.getByRole('button', { name, exact: true }).first().click(); await fits(name); }
  await home(); await page.getByRole('button', { name: /^Buy / }).first().click(); await fits('Buy');
  await home(); await page.getByRole('button', { name: 'Help', exact: true }).first().click(); await page.waitForTimeout(250);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath('Help.png') });
});
