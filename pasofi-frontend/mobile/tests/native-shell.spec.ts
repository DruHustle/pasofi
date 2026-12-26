import { test as base, expect, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';

// The installed app's shell: Android Back, rechecks between account screens and
// the native router sign-in contract. Only the Capacitor boundary is synthetic.
const apiOrigin = 'https://api.pamofi.test';
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Synthetic location' };
type Reply = { status: number; data: unknown };
const reply = (data: unknown, status = 200): Reply => ({ status, data });
const capabilities = { demo: false, paymentMode: 'production', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true,
  staffSales: true, deliverySms: false, networkAccess: false, mobileCookies: true, nativeCustomerApiVersion: 1 };
const products = [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }];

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
      await expect.poll(() => fetch(origin).then(response => response.ok, () => false), { timeout: 10_000 }).toBe(true);
      await use(origin);
    } finally { server.kill('SIGTERM'); await new Promise(resolve => server.exitCode !== null || server.signalCode ? resolve(null) : server.once('exit', resolve)); }
  }, { scope: 'worker' }],
});

function account(path: string): Reply {
  if (path === '/api/capabilities') return reply(capabilities);
  if (path === '/api/bundles') return reply({ products });
  if (path === '/api/session') return reply({ customerId, guest: false, email: 'customer@example.test' });
  if (path === '/api/recovery/status') return reply({ customerId, configured: true });
  if (path.startsWith('/api/usage?view=activity')) return reply(accountActivity(customerId));
  if (path.startsWith('/api/usage')) return reply(usageSnapshot('1000000000'));
  if (path.startsWith('/api/access')) return reply({ customerId, entitlements: [], hasMore: false, nextOffset: null });
  if (path === '/api/sites') return reply({ sites: [site], purchaseContext: purchaseContext([site]) });
  if (path === '/api/network/session') return reply({ customerId, session: null, purchaseContext: purchaseContext([site]) });
  if (path.startsWith('/api/customer/invoices')) return reply({ invoices: [], hasMore: false });
  if (path === '/api/help/chat/availability') return reply({ version: 1, available: false });
  return reply({ error: 'not_found' }, 404);
}

async function nativeApp(page: Page, platform: 'ios' | 'android', respond: (path: string) => Reply | Promise<Reply> = account) {
  const requests: { path: string; method: string }[] = [], shell: { plugin: string; method: string; options: Record<string, unknown> }[] = [];
  await page.exposeFunction('__request', async (input: { path: string; method: string }) => { requests.push(input); return respond(input.path); });
  await page.exposeFunction('__shell', (plugin: string, method: string, options: Record<string, unknown>) => {
    shell.push({ plugin, method, options });
    return plugin === 'PasoFiRouterLogin' ? { loaded: true } : undefined;
  });
  await page.addInitScript(({ platform, apiOrigin }) => {
    const runtime = window as any, back = new Map<string, () => void>();
    let nextListener = 0;
    runtime.__backListeners = () => back.size;
    runtime.__pressBack = () => { for (const listener of [...back.values()]) listener(); };
    const promise = (name: string) => ({ name, rtype: 'promise' });
    runtime.CapacitorCustomPlatform = { name: platform };
    runtime.Capacitor = {
      PluginHeaders: [
        { name: 'PasoFiCustomerApi', methods: ['availability', 'request', 'cancel'].map(promise) },
        { name: 'App', methods: [{ name: 'addListener', rtype: 'callback' }, promise('removeListener'), promise('minimizeApp'), promise('getLaunchUrl')] },
        ...(platform === 'ios' ? [{ name: 'PasoFiRouterLogin', methods: [promise('signIn')] }] : []),
      ],
      nativeCallback: (_plugin: string, _method: string, options: { eventName: string }, callback: () => void) => {
        const id = String(++nextListener);
        if (options.eventName === 'backButton') back.set(id, callback);
        return id;
      },
      nativePromise: async (plugin: string, method: string, input: Record<string, any>) => {
        if (method === 'removeListener') { back.delete(String(input.callbackId)); return; }
        if (method === 'getLaunchUrl') return;
        if (plugin !== 'PasoFiCustomerApi') return runtime.__shell(plugin, method, input);
        if (method === 'availability') return { requestId: input.requestId, configured: true, origin: apiOrigin, protocol: 1 };
        if (method === 'cancel') return { requestId: input.requestId };
        return { requestId: input.requestId, contentType: 'application/json', ...await runtime.__request({ path: input.path, method: input.method }) };
      },
    };
  }, { platform, apiOrigin });
  return { requests, shell, back: () => page.evaluate(() => (window as any).__pressBack()) };
}
const nav = (page: Page, name: 'Main navigation' | 'Account navigation') => page.getByRole('navigation', { name });

test('Android Back closes account screens, returns to the tab beneath, then Home, then leaves the app', async ({ page, appURL }) => {
  const { shell, back } = await nativeApp(page, 'android');
  await page.goto(appURL);
  await expect.poll(() => page.evaluate(() => (window as any).__backListeners())).toBe(1);
  await nav(page, 'Main navigation').getByRole('button', { name: 'Bundles', exact: true }).click();
  await nav(page, 'Main navigation').getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await nav(page, 'Account navigation').getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your activity', exact: true })).toBeVisible();
  await back();
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await back();
  await expect(nav(page, 'Main navigation').getByRole('button', { name: 'Bundles', exact: true })).toHaveAttribute('aria-current', 'page');
  await back();
  await expect(nav(page, 'Main navigation').getByRole('button', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');
  expect(shell).toEqual([]);
  await back();
  await expect.poll(() => shell.map(call => call.method)).toEqual(['minimizeApp']);
});

test('Android Back always gets out after moving between the same account screens', async ({ page, appURL }) => {
  const { back } = await nativeApp(page, 'android');
  await page.goto(appURL);
  await nav(page, 'Main navigation').getByRole('button', { name: 'Account', exact: true }).click();
  for (const name of ['History', 'Account', 'History', 'Account'] as const) await nav(page, 'Account navigation').getByRole('button', { name, exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await back();
  await expect(nav(page, 'Main navigation').getByRole('button', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('iPhone does not install an Android Back handler', async ({ page, appURL }) => {
  await nativeApp(page, 'ios');
  await page.goto(appURL);
  await expect(nav(page, 'Main navigation')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__backListeners())).toBe(0);
});

for (const outcome of ['confirmed', 'withdrawn', 'unreachable'] as const) {
  test(`an account recheck keeps the last screen readable but inactive until it is ${outcome}`, async ({ page, appURL }) => {
    const startedAt = Date.now(); await page.clock.setFixedTime(startedAt);
    let rechecking = false, answer!: (value: Reply) => void;
    const pending = new Promise<Reply>(resolve => { answer = resolve; });
    const { requests } = await nativeApp(page, 'android', path => path === '/api/capabilities' && rechecking ? pending : account(path));
    await page.goto(appURL);
    await page.getByRole('button', { name: 'Check usage', exact: true }).click();
    await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB');
    const view = page.locator('.mobile-account-view');
    expect(await view.evaluate(element => (element as HTMLElement).inert)).toBe(false);

    rechecking = true; await page.clock.setFixedTime(startedAt + 16_000);
    await page.locator('.mobile-header').getByRole('button', { name: 'My PasoFi', exact: true }).click();
    await expect(view).toHaveAttribute('aria-busy', 'true');
    // The account stays on screen; nothing beneath it can be activated.
    await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
    await expect(page.locator('section[aria-labelledby="pending-customer-heading"]')).toHaveCount(0);
    expect(await view.evaluate(element => (element as HTMLElement).inert)).toBe(true);
    expect(await view.locator('button').first().evaluate(button => { button.focus(); return document.activeElement === button; })).toBe(false);

    answer(outcome === 'confirmed' ? reply(capabilities) : outcome === 'withdrawn' ? reply({ ...capabilities, mobileCookies: false }) : reply({ error: 'unavailable' }, 503));
    if (outcome === 'confirmed') {
      await expect(view).toHaveAttribute('aria-busy', 'false');
      expect(await view.evaluate(element => (element as HTMLElement).inert)).toBe(false);
      await expect(page.locator('.customer-profile-card')).toBeVisible();
    } else {
      await expect(view).toHaveCount(0);
      await expect(page.locator('.customer-profile-card')).toHaveCount(0);
      await expect(page.getByText(outcome === 'withdrawn' ? 'Your account cannot be opened in this app yet' : 'choose PasoFi. The sign-in window opens there.', { exact: false }).first()).toBeVisible();
    }
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });
}

test('leaving during a recheck cannot buy, and opening the account again waits for the answer', async ({ page, appURL }) => {
  const startedAt = Date.now(); await page.clock.setFixedTime(startedAt);
  let rechecking = false, answer!: (value: Reply) => void;
  const pending = new Promise<Reply>(resolve => { answer = resolve; });
  await nativeApp(page, 'android', path => path === '/api/capabilities' && rechecking ? pending : account(path));
  await page.goto(appURL);
  await expect(page.locator('.pf-card-button').first()).toBeEnabled();
  await nav(page, 'Main navigation').getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await expect(page.locator('.mobile-account-view')).toBeVisible();
  rechecking = true; await page.clock.setFixedTime(startedAt + 16_000);
  await nav(page, 'Account navigation').getByRole('button', { name: 'History', exact: true }).click();
  await nav(page, 'Account navigation').getByRole('button', { name: 'Bundles', exact: true }).click();
  await expect(page.locator('.pf-card-button').first()).toBeDisabled();
  await nav(page, 'Main navigation').getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.locator('section[aria-labelledby="pending-customer-heading"]')).toBeVisible();
  await expect(page.locator('.mobile-account-view')).toHaveCount(0);
  answer(reply(capabilities));
  await expect(page.locator('.mobile-account-view')).toBeVisible();
});

test('an unreachable service explains how to reconnect on PasoFi Wi-Fi', async ({ page, appURL }) => {
  await nativeApp(page, 'android', () => reply({ error: 'unavailable' }, 503));
  await page.goto(appURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await expect(page.getByText('PasoFi could not be reached. If this phone is on PasoFi Wi-Fi, open Wi-Fi in your phone’s settings and choose PasoFi. The sign-in window opens there.', { exact: false })).toBeVisible();
});

test('a balance that was never loaded is not described as the last confirmed one', async ({ page, appURL }) => {
  await nativeApp(page, 'android', path => path.startsWith('/api/usage') ? reply({ error: 'unavailable' }, 503) : account(path));
  await page.goto(appURL);
  await page.getByRole('button', { name: 'Check usage', exact: true }).click();
  await expect(page.getByText('Balance check delayed · retrying automatically', { exact: true })).toBeVisible();
  await expect(page.getByText('last confirmed balance', { exact: false })).toHaveCount(0);
});

test('iPhone Wi-Fi help is available without the service', async ({ page, appURL }) => {
  await nativeApp(page, 'ios', () => reply({ error: 'unavailable' }, 503));
  await page.goto(appURL);
  await page.getByRole('button', { name: 'Help', exact: true }).click();
  await page.getByText('Connect now does not open on my iPhone', { exact: false }).first().click();
  await expect(page.getByText('turn off Limit IP Address Tracking', { exact: false }).first()).toBeVisible();
});

test('router sign-in uses the native sheet only where the app provides it', async ({ page, appURL }) => {
  const { shell } = await nativeApp(page, 'ios');
  await page.goto(appURL);
  const credentials = { loginUrl: 'https://login.pasofi.mobile.onesa.eu/login', username: 'fixture-user', password: 'fixture-only' };
  const result = await page.evaluate(async credentials => {
    const login = await import('/src/router-login.ts' as string);
    return { native: login.usesNativeRouterLogin(), opened: await login.openRouterLogin({ ...credentials, expiresAt: 'not sent', siteId: 'not sent' }) };
  }, credentials);
  expect(result).toEqual({ native: true, opened: { loaded: true } });
  expect(shell).toEqual([{ plugin: 'PasoFiRouterLogin', method: 'signIn', options: credentials }]);
});

test('Android keeps submitting the router form itself', async ({ page, appURL }) => {
  await nativeApp(page, 'android');
  await page.goto(appURL);
  expect(await page.evaluate(async () => (await import('/src/router-login.ts' as string)).usesNativeRouterLogin())).toBe(false);
});
