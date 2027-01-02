import { accountActivity, activitySession, purchaseContext } from './customer-contract-fixture';
import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { flowKey, verifiedCallback } from '../src/native-oidc';
import { usageEntitlementId, usageSnapshot } from './usage-fixture';
import { voucherField } from './voucher-field';

const apiOrigin = 'https://api.pamofi.test';
const staffOrigin = 'https://pasofi.mobile.onesa.eu';
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const orderId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type NativeRequest = { requestId: string; path: string; method: string; data?: string; idempotencyKey?: string; responseType: 'json' | 'pdf' };
type NativeReply = { requestId?: string; status: number; data: unknown; contentType: string; retryAfterMs?: number };
type NativeFailure = { nativeFailure: { code: string; message?: string } };
type NativeAuthentication = (url: string, browserMode?: unknown) => Promise<string | { cancelled: true } | { opened: true }>;
const reply = (data: unknown, status = 200): NativeReply => ({ status, data, contentType: 'application/json' });
const capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, agentCashPairing: true,
  staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: true, nativeCustomerApiVersion: 1 };

async function useNativePreview(configuredOrigin: string, use: (baseURL: string) => Promise<void>) {
  const port = await new Promise<number>((resolve, reject) => {
    const socket = createServer(); socket.once('error', reject); socket.listen(0, '127.0.0.1', () => {
      const address = socket.address(); if (!address || typeof address === 'string') return reject(Error('No loopback address'));
      socket.close(error => error ? reject(error) : resolve(address.port));
    });
  });
  const directory = fileURLToPath(new URL('../', import.meta.url));
  const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: directory, env: { ...process.env, VITE_PAMOFI_API_BASE_URL: configuredOrigin }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; server.stdout.on('data', data => { output = (output + data).slice(-4000); }); server.stderr.on('data', data => { output = (output + data).slice(-4000); });
  const origin = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (server.exitCode !== null) throw Error(`Native test preview exited: ${output}`);
      try { if ((await fetch(origin)).ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!ready) throw Error(`Native test preview unavailable: ${output}`);
    await use(origin);
  } finally {
    server.kill('SIGTERM');
    await new Promise<void>(resolve => { if (server.exitCode !== null) return resolve(); const timer = setTimeout(() => { server.kill('SIGKILL'); resolve(); }, 3000); server.once('exit', () => { clearTimeout(timer); resolve(); }); });
  }
}

const test = base.extend<{ staffBaseURL: string }, { configuredBaseURL: string }>({
  configuredBaseURL: [async ({}, use) => useNativePreview(apiOrigin, use), { scope: 'worker' }],
  staffBaseURL: async ({}, use) => useNativePreview(staffOrigin, use),
});

// This fixture mocks only the Capacitor boundary. The production API/session
// modules and React capability gate execute unchanged. Platform cookie/Keychain
// behavior is covered separately by the Android and Swift policy tests.
// Home reads the public catalogue and sales status at launch, like the website.
// Tests that examine the bridge clear those two reads and inspect what follows.
async function afterLaunchReads<T>(records: T[], path: (record: T) => string | undefined) {
  await expect.poll(() => ['/api/bundles', '/api/capabilities'].every(expected => records.some(record => path(record) === expected))).toBe(true);
  records.splice(0, records.length);
}
const requestPath = (request: NativeRequest) => request.path;
const callPath = (call: { method: string; options: Record<string, unknown> }) => call.method === 'request' ? String(call.options.path) : undefined;
async function nativeBridge(page: Page, handler: (request: NativeRequest) => NativeReply | NativeFailure | Promise<NativeReply | NativeFailure>,
  options: { platform?: 'ios' | 'android'; availability?: Record<string, unknown>; absent?: boolean; handoffPending?: boolean; launchUrlFailure?: boolean; signInReturnVerified?: boolean; authenticate?: NativeAuthentication; openDirections?: (url: string) => Promise<void>; writeClipboard?: (value: string) => Promise<void>; cancel?: (requestId: string) => void } = {}) {
  const calls: { method: string; options: Record<string, unknown> }[] = [];
  await page.exposeFunction('__syntheticCustomerApi', async (method: string, input: Record<string, unknown>) => {
    calls.push({ method, options: input });
    if (method === 'availability') return { requestId: input.requestId, configured: true, origin: apiOrigin, protocol: 1, ...options.availability };
    if (method === 'signInReturn' && options.signInReturnVerified !== undefined) return { requestId: input.requestId, verified: options.signInReturnVerified };
    if (method === 'openSignIn') return { requestId: input.requestId, opened: true };
    if (method === 'authenticate' && options.authenticate) {
      const result = await options.authenticate(String(input.authorizationUrl), input.browserMode);
      return typeof result === 'string' ? { callback: result } : result;
    }
    if (method === 'openDirections' && options.openDirections) return options.openDirections(String(input.url));
    if (method === 'writeClipboard' && options.writeClipboard) return options.writeClipboard(String(input.string));
    if (method === 'cancel') { options.cancel?.(String(input.requestId)); return { requestId: input.requestId }; }
    if (method === 'request') return { requestId: input.requestId, ...await handler(input as NativeRequest) };
    throw Error('Unexpected native method');
  });
  await page.addInitScript(({ platform, absent, apiOrigin, managed, publicDirections, publicClipboard, launchUrlFailure, handoffPending }) => {
    const runtime = window as any;
    let nextListener = 0;
    const identityListeners = new Map<string, (event: { url: string }) => void>();
    const handoffListeners = new Map<string, (event: object) => void>(), browserListeners = new Map<string, (event: object) => void>();
    runtime.__closeBrowser = () => { for (const listener of [...browserListeners.values()]) listener({}); };
    runtime.__browserListenerCount = () => browserListeners.size;
    let pendingHandoff = handoffPending ? crypto.randomUUID() : null;
    runtime.__pendingHandoffReturn = () => pendingHandoff;
    runtime.__returnToHandoff = () => {
      pendingHandoff = crypto.randomUUID();
      for (const listener of [...handoffListeners.values()]) listener({});
    };
    runtime.__identityListenerCount = () => identityListeners.size;
    runtime.__deliverIdentityReturn = (url: string) => {
      for (const listener of [...identityListeners.values()]) listener({ url });
    };
    runtime.CapacitorCustomPlatform = { name: platform };
    runtime.Capacitor = {
      PluginHeaders: absent ? [] : [{ name: 'PasoFiCustomerApi', methods: [...['availability', 'request', 'cancel', 'openSignIn', 'signInReturn', 'authenticate', 'accountHandoffReturnState', 'acknowledgeAccountHandoffReturn', 'removeListener'].map(name => ({ name, rtype: 'promise' })), { name: 'addListener', rtype: 'callback' }] }],
      nativeCallback: (plugin: string, method: string, options: Record<string, unknown>, callback: (event: object)=>void) => {
        // Match Capacitor's multiple subscriptions and per-handle removal.
        // StrictMode can overlap asynchronous mount/unmount registrations;
        // a stale listener must not replace the still-mounted subscription.
        const id = String(++nextListener);
        if (plugin === 'App' && method === 'addListener' && options.eventName === 'appUrlOpen') {
          identityListeners.set(id, callback);
        }
        if (plugin === 'App' && options.eventName === 'backButton') runtime.__pressBack = callback;
        if (plugin === 'Browser' && method === 'addListener' && options.eventName === 'browserFinished') browserListeners.set(id, callback);
        if (plugin === 'PasoFiCustomerApi' && method === 'addListener' && options.eventName === 'accountHandoffReturn') {
          handoffListeners.set(id, callback);
        }
        return id;
      },
      nativePromise: async (plugin: string, method: string, input: Record<string, unknown>) => {
        if (plugin === 'App' && method === 'removeListener') { identityListeners.delete(String(input.callbackId)); return; }
        if (plugin === 'App' && method === 'getLaunchUrl') {
          if (launchUrlFailure) throw Error('Synthetic launch URL failure');
          return;
        }
        if (plugin === 'Clipboard' && method === 'write' && publicClipboard) return runtime.__syntheticCustomerApi('writeClipboard', input);
        if (plugin === 'Browser' && method === 'close') return;
        if (plugin === 'Browser' && method === 'removeListener') { browserListeners.delete(String(input.callbackId)); return; }
        if (plugin === 'Browser' && method === 'open') {
          if (publicDirections) return runtime.__syntheticCustomerApi('openDirections', { url: input.url });
          const {callback} = await runtime.__syntheticCustomerApi('authenticate',{authorizationUrl:input.url});
          if (!identityListeners.size) throw Error('appUrlOpen listener was not registered');
          runtime.__deliverIdentityReturn(callback);
          return;
        }
        if (plugin !== 'PasoFiCustomerApi' || absent) return Promise.reject(Error('Native plugin unavailable'));
        if (method === 'removeListener') { handoffListeners.delete(String(input.callbackId)); return; }
        if (method === 'accountHandoffReturnState') return { eventId: pendingHandoff };
        if (method === 'acknowledgeAccountHandoffReturn') {
          if (pendingHandoff === input.eventId) pendingHandoff = null;
          return;
        }
        return runtime.__syntheticCustomerApi(method, input).then((value: any) => {
          if (value?.nativeFailure) throw Object.assign(new Error(value.nativeFailure.message || value.nativeFailure.code), { code: value.nativeFailure.code });
          return value;
        });
      },
    };
    if (managed) {
      runtime.Capacitor.PluginHeaders.push(
        {name:'App',methods:[{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'promise'},{name:'getLaunchUrl',rtype:'promise'}]},
        {name:'Browser',methods:[{name:'open',rtype:'promise'},{name:'close',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'promise'}]});
    } else if (publicDirections) runtime.Capacitor.PluginHeaders.push({ name: 'Browser', methods: [{ name: 'open', rtype: 'promise' }, { name: 'close', rtype: 'promise' }, { name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' }] });
    if (publicClipboard) runtime.Capacitor.PluginHeaders.push({ name: 'Clipboard', methods: [{ name: 'write', rtype: 'promise' }] });
    runtime.browserApiFetches = 0;
    const originalFetch = window.fetch;
    window.fetch = (input, init) => {
      if (String(input).startsWith(apiOrigin)) { runtime.browserApiFetches++; return Promise.reject(Error('Unexpected browser API fallback')); }
      return originalFetch(input, init);
    };
  }, { platform: options.platform || 'ios', absent: !!options.absent, apiOrigin, managed: Boolean(options.authenticate), publicDirections: Boolean(options.openDirections), publicClipboard: Boolean(options.writeClipboard), launchUrlFailure: Boolean(options.launchUrlFailure), handoffPending: Boolean(options.handoffPending) });
  return calls;
}

test.describe('agent receipts access', () => {
  const workspace = `${staffOrigin}/admin`;

  for (const platform of ['ios', 'android'] as const) test(`${platform} Help opens the staff workspace without customer session data`, async ({ page, staffBaseURL }) => {
    const opened: string[] = [];
    const calls = await nativeBridge(page, request => request.path === '/api/capabilities' ? reply(capabilities)
      : request.path === '/api/help/chat/availability' ? reply({ version: 1, available: false })
      : reply({ products: [] }), {
      platform, availability: { origin: staffOrigin }, openDirections: async url => { opened.push(url); },
    });
    await page.goto(staffBaseURL);
    await afterLaunchReads(calls, callPath);
    await page.getByRole('button', { name: 'Help', exact: true }).click();
    await expect.poll(() => calls.some(call => callPath(call) === '/api/help/chat/availability')).toBe(true);
    const link = page.getByRole('button', { name: /Staff sign-in/ });
    await link.click();
    // The app's own browser page opens, so the staff sign-in is the one Account leads back to.
    await expect.poll(() => opened).toEqual([workspace]);
    await expect(link).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('pasofi.staffHere'))).toBe('1');
    // Help now checks the public AI availability before the staff handoff.
    // Permit only that bodyless GET and cancellation of an outstanding bridge
    // request. No customer session reads, authentication or mutations are allowed.
    expect(calls.filter(call => call.method === 'request').length).toBeGreaterThan(0);
    for (const call of calls) {
      if (call.method !== 'openDirections') expect(call.options.requestId).toEqual(expect.stringMatching(uuid));
      if (call.method === 'cancel') {
        expect(call.options).toEqual({ requestId: call.options.requestId });
      } else if (call.method === 'openDirections') {
        expect(call.options).toEqual({ url: workspace });
      } else {
        expect(call).toEqual({ method: 'request', options: {
          requestId: call.options.requestId, method: 'GET',
          path: '/api/help/chat/availability', responseType: 'json',
        } });
      }
    }
  });

  test('Help says so when the staff page could not be opened', async ({ page, staffBaseURL }) => {
    let fails = true; const opened: string[] = [];
    await nativeBridge(page, request => request.path === '/api/capabilities' ? reply(capabilities) : request.path === '/api/help/chat/availability' ? reply({ version: 1, available: false }) : reply({ products: [] }),
      { platform: 'android', availability: { origin: staffOrigin }, openDirections: async url => { if (fails) throw new Error('unavailable'); opened.push(url); } });
    await page.goto(staffBaseURL);
    await page.getByRole('button', { name: 'Help', exact: true }).click();
    const link = page.getByRole('button', { name: /Staff sign-in/ }), problem = page.getByRole('alert').filter({ hasText: 'Staff sign-in could not be opened. Please try again.' });
    await link.click(); await expect(problem).toBeVisible();
    expect((await problem.boundingBox())!.y).toBeGreaterThan((await link.boundingBox())!.y);
    fails = false; await link.click(); await expect.poll(() => opened).toEqual([`${staffOrigin}/admin`]); await expect(problem).toHaveCount(0);
  });
});

test('agent receipts access does not send an alternate native build to production', async ({ page, configuredBaseURL }) => {
  await nativeBridge(page, request => request.path === '/api/capabilities' ? reply(capabilities) : reply({ products: [] }));
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Help', exact: true }).click();
  await expect(page.getByRole('button', { name: /Staff sign-in/ })).toHaveCount(0);
});

test('failed Android launch inspection removes its partially initialized return listener', async ({ page, configuredBaseURL }) => {
  await nativeBridge(page, () => reply(capabilities), {
    platform: 'android', authenticate: async () => '', launchUrlFailure: true,
  });
  await page.goto(configuredBaseURL);
  const outcome = await page.evaluate(async () => {
    const modulePath = '/src/native-oidc-ui.ts';
    const { watchNativeReturn } = await import(modulePath);
    let rejected = false;
    try { await watchNativeReturn(() => {}, () => {}); } catch { rejected = true; }
    return { rejected, listeners: (window as any).__identityListenerCount() };
  });
  expect(outcome).toEqual({ rejected: true, listeners: 0 });
});

test('failed Android return setup offers web sign-in without a code transfer', async ({ page, configuredBaseURL }) => {
  await nativeBridge(page, request => request.path === '/api/capabilities' ? reply(capabilities)
    : request.path === '/api/onesa/availability' ? reply({ origin: apiOrigin, handoff: true })
    : reply({ error: 'not_authenticated' }, 401), {
    platform: 'android', authenticate: async () => '', launchUrlFailure: true,
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Open PasoFi on the web', exact: true })).toBeVisible();
  await expect(page.getByLabel('One-time sign-in code')).toHaveCount(0);
  await expect(page.getByText('Preparing sign-in…')).toHaveCount(0);
});

async function mockAppleSignIn(page: Page, authenticate?: NativeAuthentication, useVerifiedCallback = false, connection?: string, more: Parameters<typeof nativeBridge>[2] = {}) {
  const issuer = 'https://id.pasofi.test/';
  await page.route(issuer + '.well-known/openid-configuration', route => route.fulfill({
    headers: { 'Access-Control-Allow-Origin': '*' },
    json: { issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'token', jwks_uri: issuer + 'keys',
      response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] },
  }));
  return nativeBridge(page, request => request.path === '/api/capabilities' ? reply(capabilities)
    : request.path === '/api/onesa/availability' ? reply({ origin: apiOrigin, native: { issuer, audience: apiOrigin, ios: 'pasofi_apple_test_client', android: 'pasofi_android_test_client', ...(useVerifiedCallback ? { verifiedCallback } : {}), ...(connection ? { connection } : {}) } })
    : reply({ error: 'not_authenticated' }, 401), { authenticate, ...more });
}

test('iOS shows a working web fallback when the sign-in page fails to open', async ({ page, configuredBaseURL }) => {
  let fail!: () => void;
  const opening = new Promise<void>(resolve => { fail = resolve; });
  const calls = await mockAppleSignIn(page, async () => {
    await opening;
    throw Error('Synthetic native browser failure');
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  const signIn = page.getByRole('region', { name: 'Sign in', exact: true });
  const webLink = signIn.getByRole('link', { name: 'Open PasoFi on the web' });
  const button = signIn.getByRole('button', { name: 'Sign in', exact: true });
  const authentications = () => calls.filter(call => call.method === 'authenticate').length;
  // Choosing Sign in already opens the page; this screen waits for it to return.
  await expect(signIn.getByRole('button', { name: 'Opening sign-in…', exact: true })).toBeDisabled();
  await expect.poll(authentications).toBe(1);
  await expect(webLink).toHaveCount(0);
  fail();
  await expect(signIn.getByRole('status')).toHaveText('The sign-in page could not be opened.');
  await expect(webLink).toHaveAttribute('href', 'https://pasofi.mobile.onesa.eu/#account');
  await expect(button).toBeEnabled();
  expect(authentications()).toBe(1);
  await button.click();
  await expect.poll(authentications).toBe(2);
  await expect(signIn.getByRole('status')).toHaveText('The sign-in page could not be opened.');
  expect(calls.filter(call => callPath(call) === '/api/onesa/native-session')).toHaveLength(0);
});

test('iOS sign-in cancellation returns to a retryable sign-in screen', async ({ page, configuredBaseURL }) => {
  const states: (string | null)[] = [];
  const calls = await mockAppleSignIn(page, async url => {
    states.push(new URL(url).searchParams.get('state'));
    return { cancelled: true };
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();

  const signIn = page.getByRole('region', { name: 'Sign in', exact: true });
  const button = signIn.getByRole('button', { name: 'Sign in', exact: true });
  // The first page opens with the choice itself; the button here is only for trying again.
  for (const attempt of [1, 2]) {
    if (attempt > 1) await button.click();
    await expect.poll(() => states.length).toBe(attempt);
    await expect(signIn.getByRole('status')).toHaveText('Sign-in cancelled.');
    await expect(button).toBeEnabled();
    await expect(signIn.getByRole('link', { name: 'Open PasoFi on the web' })).toHaveCount(0);
    expect(await page.evaluate(key => sessionStorage.getItem(key), flowKey)).toBeNull();
  }
  expect(new Set(states).size).toBe(2);
  for (const state of states) expect(state).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(calls.filter(call => callPath(call) === '/api/onesa/native-session')).toHaveLength(0);
});

test('iOS offers an explicit verified system-browser retry after cancellation without establishing a session', async ({ page, configuredBaseURL }) => {
  const starts: { url: URL; mode: unknown }[] = [];
  let cancel!: () => void;
  const cancelled = new Promise<void>(resolve => { cancel = resolve; });
  const calls = await mockAppleSignIn(page, async (url, mode) => {
    starts.push({ url: new URL(url), mode });
    if (mode === 'system') return { opened: true };
    await cancelled; return { cancelled: true };
  }, true);
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  const signIn = page.getByRole('region', { name: 'Sign in', exact: true });
  const button = signIn.getByRole('button', { name: 'Sign in', exact: true });
  const alternate = signIn.getByRole('button', { name: 'Try in your browser', exact: true });
  await expect.poll(() => starts.length).toBe(1);
  await expect(button).toHaveCount(0);
  await expect(alternate).toHaveCount(0);
  cancel();
  await expect(signIn.getByRole('status')).toHaveText('Sign-in cancelled.');
  await expect(button).toBeEnabled();
  await expect(alternate).toBeVisible();
  expect(await page.evaluate(key => sessionStorage.getItem(key), flowKey)).toBeNull();
  expect(starts).toHaveLength(1);
  await alternate.click();
  await expect(signIn.getByRole('status')).toHaveText('Complete sign-in in your browser to return to this screen.');
  expect(starts).toHaveLength(2);
  expect(starts[0].mode).toBeUndefined();
  expect(starts[1].mode).toBe('system');
  for (const { url } of starts) {
    expect(url.origin).toBe('https://id.pasofi.test');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  }
  // The in-app sheet captures its own private-scheme return, which needs no
  // associated-domain verification; only the system browser uses the verified HTTPS return.
  expect(starts[0].url.searchParams.get('redirect_uri')).toBe('com.onesa.pasofi.identity://login/callback');
  expect(starts[1].url.searchParams.get('redirect_uri')).toBe(verifiedCallback);
  expect(starts[0].url.searchParams.get('state')).not.toBe(starts[1].url.searchParams.get('state'));
  expect(await page.evaluate(key => sessionStorage.getItem(key), flowKey)).not.toBeNull();
  expect(calls.filter(call => callPath(call) === '/api/onesa/native-session')).toHaveLength(0);
});

// The service offers the web return to every install. Android opens it in this
// app only once the site names the installed package, so it must be checked.
for (const [state, verified, redirect] of [
  ['verified for the site', true, verifiedCallback],
  ['not verified for the site', false, 'com.onesa.pasofi.identity://login/callback'],
  ['without a verification answer', undefined, 'com.onesa.pasofi.identity://login/callback'],
] as const) {
  test(`Android ${state} signs in with a return that opens the app`, async ({ page, configuredBaseURL }) => {
    const issuer = 'https://id.pasofi.test/', starts: URL[] = [];
    await page.route(issuer + '.well-known/openid-configuration', route => route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: { issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'token', jwks_uri: issuer + 'keys',
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] },
    }));
    await nativeBridge(page, request => request.path === '/api/capabilities' ? reply(capabilities)
      : request.path === '/api/onesa/availability' ? reply({ origin: apiOrigin, native: { issuer, audience: apiOrigin, ios: null, android: 'pasofi_android_test_client', verifiedCallback } })
      : reply({ error: 'not_authenticated' }, 401), {
      platform: 'android', signInReturnVerified: verified,
      authenticate: async url => { starts.push(new URL(url)); return 'https://unrelated.example.test/'; },
    });
    await page.goto(configuredBaseURL);
    await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
    await page.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
    await expect.poll(() => starts.length).toBe(1);
    expect(starts[0].searchParams.get('redirect_uri')).toBe(redirect);
    expect(starts[0].searchParams.get('code_challenge_method')).toBe('S256');
  });
}

for (const platform of ['ios', 'android'] as const) {
  test(`${platform} managed browser callback returns to protected history and the verified account email`, async ({page,configuredBaseURL})=>{
    const issuer='https://id.pasofi.test/', callback='com.onesa.pasofi.identity://login/callback';
    const email='registered.customer.with.a.long.account.address@a-long-customer-identity-subdomain.example.test';
    await page.setViewportSize({ width: 360, height: 780 });
    const registrations={issuer,audience:'https://api.pasofi.test',ios:'pasofi_apple_test_client',android:'pasofi_android_test_client',renewal:true};
    const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
    const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
    let authorization: URLSearchParams | undefined, established=false, readHistory=false, authorizations=0, sessionUnavailable=false;
    const logoutResult = delayedCatalogueReply();
    let releaseAuthorization!: () => void;
    const authorizationReturn = new Promise<void>(resolve => { releaseAuthorization = resolve; });
    await page.route(issuer+'**',async route=>{
      const url=new URL(route.request().url());
      const headers={'access-control-allow-origin':'*','access-control-allow-methods':'POST, GET, OPTIONS',
        'access-control-allow-headers':'*','cache-control':'no-store'};
      if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers});
      if(url.pathname==='/.well-known/openid-configuration')return route.fulfill({headers,json:{
        issuer,authorization_endpoint:issuer+'authorize',token_endpoint:issuer+'token',jwks_uri:issuer+'keys',
        response_types_supported:['code'],subject_types_supported:['public'],id_token_signing_alg_values_supported:['RS256']}});
      if(url.pathname==='/keys')return route.fulfill({headers,json:{keys:[
        {...publicKey.export({format:'jwk'}),kid:'fixture',alg:'RS256',use:'sig'}]}});
      expect(url.pathname).toBe('/token');
      const body=new URLSearchParams(route.request().postData()!);
      expect(body.get('client_id')).toBe(registrations[platform]);expect(body.get('redirect_uri')).toBe(callback);
      expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(authorization?.get('code_challenge'));
      const now=Math.floor(Date.now()/1000), signable=encode({alg:'RS256',kid:'fixture'})+'.'+encode({
        iss:issuer,sub:'existing-account',aud:registrations[platform],iat:now,exp:now+300,nonce:authorization!.get('nonce')});
      const id_token=signable+'.'+sign('sha256',Buffer.from(signable),privateKey).toString('base64url');
      return route.fulfill({headers,json:{token_type:'Bearer',access_token:'fixture-customer-token',refresh_token:'fixture-rotating-token',id_token}});
    });
    await nativeBridge(page,req=>{
      if(req.path==='/api/capabilities')return reply(capabilities);
      if(req.path==='/api/onesa/availability')return reply({origin:apiOrigin,handoff:true,native:registrations});
      if(req.path==='/api/onesa/native-session'){
        expect(req.method).toBe('POST');expect(JSON.parse(req.data!)).toEqual({
          accessToken:'fixture-customer-token',platform,refreshToken:'fixture-rotating-token',
        });
        established=true;return reply({customerId});
      }
      if(req.path==='/api/session') {
        if(req.method==='DELETE') { established=false; return logoutResult.promise; }
        if(sessionUnavailable) return reply({error:'temporarily_unavailable'},503);
        return established?reply({customerId,guest:false,email}):reply({error:'not_authenticated'},401);
      }
      if(req.path==='/api/access' && established){
        readHistory=true;
        return reply({customerId,entitlements:[{id:orderId,bundle_id:'flex',byte_limit:'1000000000',consumed_bytes:'0',
          validity_seconds:86400,purchased_at:'2024-01-01T00:00:00Z',start_by:'2030-01-01T00:00:00Z',activated_at:null,revoked_at:null}],hasMore:false,nextOffset:null});
      }
      if(req.path.startsWith('/api/usage?view=activity')) return reply(accountActivity(customerId));
      if(req.path==='/api/sites')return reply({sites:[],purchaseContext:purchaseContext([])});
      if(req.path==='/api/bundles')return reply({products:[]});
      return reply({error:'unavailable'},503);
    },{platform,authenticate:async value=>{
      if(value==='https://account.onesa.eu/register?audience=user&product=pasofi&platform='+platform){
        return 'com.onesa.pasofi.identity://login/registered';
      }
      const url=new URL(value);expect(url.origin+'/').toBe(issuer);authorization=url.searchParams;
      expect(authorization.get('code_challenge_method')).toBe('S256');expect(authorization.get('redirect_uri')).toBe(callback);
      expect(authorization.get('prompt')).toBe('login');
      expect(authorization.get('scope')).toBe('openid email offline_access');
      expect(authorization.get('acr_values')).toBe('urn:onesa:authentication:pasofi-customer');
      authorizations++; await authorizationReturn;
      return callback+'?code=sample&state='+authorization.get('state');
    }});
    await page.goto(configuredBaseURL);
    await page.getByRole('button',{name:'My PasoFi',exact:true}).click();
    await page.getByRole('button',{name:'History',exact:true}).first().click();
    await expect(page.getByRole('navigation', { name: 'Account tools' })).toHaveCount(0);
    await page.locator('.customer-session-notice').getByRole('button',{name:'Sign up or sign in',exact:true}).click();
    const opening = page.getByRole('button', { name: 'Opening sign-in…', exact: true });
    await expect(opening).toBeVisible(); await expect(opening).toBeDisabled();
    await expect.poll(() => authorizations).toBe(1);
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('online')); });
    await expect(opening).toBeVisible(); await expect(opening).toBeDisabled();
    await expect(page.locator('section[aria-labelledby="pending-customer-heading"]')).toHaveCount(0);
    expect(authorizations).toBe(1);
    releaseAuthorization();
    // The Android system-browser deep link is asynchronous. Wait for the
    // server-side session exchange and protected history read, not a fixed delay.
    await expect.poll(() => established && readHistory, { timeout: 15000 }).toBe(true);
    await expect(page.getByText('Bundle reference: '+orderId)).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('heading',{name:'Your activity'})).toBeVisible();
    expect(readHistory).toBe(true);expect(established).toBe(true);
    expect(authorizations).toBe(1);
    await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
    const profile = page.locator('.customer-profile-card');
    await expect(profile.getByText('Signed in', { exact: true })).toBeVisible();
    await expect(profile.getByText(email, { exact: true })).toBeVisible();
    const signedInBox = (await profile.getByText('Signed in', { exact: true }).boundingBox())!;
    const emailBox = (await profile.getByText(email, { exact: true }).boundingBox())!;
    expect(emailBox.y).toBeGreaterThanOrEqual(signedInBox.y + signedInBox.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await page.evaluate(()=>JSON.stringify(sessionStorage))).not.toContain('fixture-customer-token');
    expect(await page.evaluate(()=>JSON.stringify(sessionStorage))).not.toContain('fixture-rotating-token');
    expect(await page.evaluate(()=>JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(email);
    // A failed session recheck clears the address until another successful check.
    sessionUnavailable=true;
    await page.getByRole('button', { name: 'Load more account options', exact: true }).click();
    await expect(profile.locator('.customer-profile-email')).toHaveCount(0);
    sessionUnavailable=false;
    await page.getByRole('button', { name: 'Load more account options', exact: true }).click();
    await expect(profile.getByText(email, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(profile.locator('.customer-profile-email')).toHaveCount(0);
    logoutResult.resolve(reply(null,204));
    // Signing out stays on Account, says so, and offers the way back in.
    await expect(page.getByText('You have signed out of PasoFi on this device.', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeVisible();
    await expect(page.getByText(email, { exact: true })).toHaveCount(0);
    expect(await page.evaluate(()=>(window as any).browserApiFetches)).toBe(0);
  });
}

for (const platform of ['ios', 'android'] as const) test(`${platform} keeps handling an existing sign-in code link during client updates`, async ({ page, configuredBaseURL }) => {
  let recovered = false;
  const handoffCode = 'N'.repeat(43);
  const calls = await nativeBridge(page, request => {
    if (request.path === '/api/capabilities') return reply(capabilities);
    if (request.path === '/api/onesa/availability') return reply({ origin: apiOrigin, handoff: true });
    if (request.path === '/api/session') return recovered ? reply({ customerId }) : reply({ error: 'not_authenticated' }, 401);
    if (request.path === '/api/handoff/redeem') {
      expect(request.method).toBe('POST'); expect(JSON.parse(request.data!)).toEqual({ handoffCode });
      recovered = true; return reply({ customerId });
    }
    return reply({ error: 'not_authenticated' }, 401);
  }, { platform });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Open PasoFi on the web', exact: true })).toBeVisible();
  expect(recovered).toBe(false);
  await page.evaluate(() => (window as any).__returnToHandoff());
  await expect(page.getByRole('heading', {name: 'Enter a sign-in code'})).toBeVisible();
  await page.getByLabel('One-time sign-in code').fill(handoffCode);
  await expect(page.getByRole('button', { name: 'Confirm sign-in' })).toBeDisabled();
  await page.getByRole('checkbox', { name: /my own PasoFi account/ }).check();
  await page.getByRole('button', { name: 'Confirm sign-in' }).click();
  await expect.poll(() => recovered).toBe(true);
  await expect.poll(() => calls.filter(call => call.method === 'request' && call.options.path === '/api/session').length).toBeGreaterThan(1);
  const storage = await page.evaluate(() => ({ persistent: JSON.stringify(localStorage) + JSON.stringify(sessionStorage), fetches: (window as any).browserApiFetches }));
  expect(storage.persistent).not.toContain(handoffCode); expect(storage.fetches).toBe(0);
});

test('native entry offers web sign-in without a registered app callback', async ({ page, configuredBaseURL }) => {
  const calls = await nativeBridge(page, request => request.path === '/api/capabilities' ? reply(capabilities)
    : request.path === '/api/onesa/availability' ? reply({ origin: apiOrigin }) : reply({ error: 'not_authenticated' }, 401));
  await page.goto(configuredBaseURL); await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Open PasoFi on the web', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open sign-in in browser', exact: true })).toHaveCount(0);
  expect(calls.filter(call => call.method === 'openSignIn')).toHaveLength(0);
});

test('native build fails closed without its bridge or exact pinned origin/protocol and never falls back to browser fetch', async ({ page, configuredBaseURL }) => {
  const calls = await nativeBridge(page, () => reply(capabilities), { absent: true });
  await page.goto(configuredBaseURL);
  const result = await page.evaluate(async () => {
    const path = '/src/api.ts', { api } = await import(path);
    try { await api('/api/capabilities'); return { accepted: true }; } catch { return { accepted: false }; }
  });
  expect(result.accepted).toBe(false); expect(calls.filter(call => call.method === 'request')).toHaveLength(0);
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

for (const availability of [{ configured: false }, { origin: 'https://different.pamofi.test' }, { protocol: 2 }, { requestId: orderId }]) {
  test(`native bridge refuses unqualified configuration ${JSON.stringify(availability)}`, async ({ page, configuredBaseURL }) => {
    const calls = await nativeBridge(page, () => reply(capabilities), { availability });
    await page.goto(configuredBaseURL);
    expect(await page.evaluate(async () => { const path = '/src/api.ts', { api } = await import(path); try { await api('/api/capabilities'); return true; } catch { return false; } })).toBe(false);
    expect(calls.filter(call => call.method === 'request')).toHaveLength(0);
    expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  });
}

for (const patch of [{ nativeCustomerApiVersion: undefined }, { nativeCustomerApiVersion: 2 }, { mobileCookies: false }]) {
  test(`native account UI requires qualified cookie protocol version1 ${JSON.stringify(patch)}`, async ({ page, configuredBaseURL }) => {
    const requests: NativeRequest[] = [];
    await nativeBridge(page, request => { requests.push(request); return reply({ ...capabilities, ...patch }); });
    await page.goto(configuredBaseURL); await afterLaunchReads(requests, requestPath); await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
    await expect(page.getByText('Your account cannot be opened in this app yet', { exact: false })).toBeVisible();
    await expect(page.getByRole('banner')).toBeVisible();
    await expect(page.getByRole('banner').getByRole('button', { name: 'PasoFi home', exact: true })).toBeVisible();
    await expect(page.getByRole('banner').getByRole('button', { name: 'Help', exact: true })).toBeVisible();
    await expect(page.getByRole('link',{name:'Continue to PasoFi account on the web',exact:true})).toHaveAttribute('href','https://pasofi.mobile.onesa.eu/#account');
    await expect(page.getByRole('link',{name:'Sign up',exact:true})).toHaveAttribute('href','https://account.onesa.eu/register?audience=user&product=pasofi&platform=ios');
    await expect(page.getByRole('button', { name: 'Redeem a voucher' })).toHaveCount(0);
    // The public response was already read at launch. Reusing it may
    // withhold account access, but must not start any private request.
    expect(requests).toHaveLength(0);
    expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  });
}


test('signed-out History and Account offer one account button and Forgot password without top tools or recovery keys', async ({ page, configuredBaseURL }) => {
  const requests: NativeRequest[] = [];
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path === '/api/capabilities') return reply(capabilities);
    if (request.path === '/api/session') return reply({ error: 'not_authenticated' }, 401);
    if (request.path === '/api/onesa/availability') return reply({ origin: apiOrigin, handoff: true });
    return availableCatalogueReply(request);
  });
  await page.goto(configuredBaseURL);
  for (const [label, heading] of [['History', 'Your activity'], ['Account', 'Your account']]) {
    await page.getByRole('navigation', { name: /^(Main|Account) navigation$/ }).getByRole('button', { name: label, exact: true }).click();
    const title = page.getByRole('heading', { name: heading, exact: true });
    await expect(title).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Account tools' })).toHaveCount(0);
    for (const name of ['← Back to PasoFi', 'My WiFi', 'My account', 'Recover']) {
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    const entry = page.locator('.customer-session-notice');
    await expect(entry.getByRole('button')).toHaveText(['Sign up or sign in', 'Forgot password?']);
    await expect(entry.getByRole('link')).toHaveCount(0);
    const titleFrame = (await title.boundingBox())!, entryFrame = (await entry.boundingBox())!;
    expect(entryFrame.y).toBeGreaterThanOrEqual(titleFrame.y + titleFrame.height);
    await expect(page.getByRole('main').getByText(/recover|account reference/i)).toHaveCount(0);
    await entry.getByRole('button', { name: 'Forgot password?', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close sign-in', exact: true }).click();
    await expect(title).toBeVisible();
  }
  await page.locator('.customer-session-notice').getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

const recoveryBundle = { id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 };
const openCatalogueCapabilities = { ...capabilities, paymentMode: 'production', paymentCheckout: true };
const headerBundles = [
  { id: 'mini', price_minor: 50, currency: 'USD', byte_limit: '2000000000', validity_seconds: 259200 },
  recoveryBundle,
  { id: 'week', price_minor: 300, currency: 'USD', byte_limit: '20000000000', validity_seconds: 604800 },
  { id: 'fortnight', price_minor: 500, currency: 'USD', byte_limit: '35000000000', validity_seconds: 1209600 },
  { id: 'three-week', price_minor: 800, currency: 'USD', byte_limit: '60000000000', validity_seconds: 1814400 },
  { id: 'month', price_minor: 1000, currency: 'USD', byte_limit: '75000000000', validity_seconds: 2592000 },
];
const offeredCard = { code: 'STRIPE_CARD', name: 'Card or mobile wallet', currency: 'USD', minMinor: 100, maxMinor: 99999999 };
function headerJourneyReply(request: NativeRequest): NativeReply {
  if (request.path === '/api/capabilities') return reply({ ...openCatalogueCapabilities, staffSales: true });
  if (request.path === '/api/bundles') return reply({ products: headerBundles });
  if (request.path === '/api/session') return reply({ customerId });
  if (request.path === '/api/access') return reply({ customerId, entitlements: [], hasMore: false, nextOffset: null });
  if (request.path === '/api/usage') return reply(usageSnapshot('0', { allowanceBytes: '0' }));
  if (request.path === '/api/sites') return reply({ sites: [{ id: orderId, name: 'Synthetic cash location' }], purchaseContext: purchaseContext([{ id: orderId, name: 'Synthetic cash location' }]) });
  if (request.path === '/api/network/session') return reply({ customerId, session: null, purchaseContext: purchaseContext([{ id: orderId, name: 'Synthetic cash location' }]) });
  if (request.path.startsWith('/api/usage?view=activity')) return reply(accountActivity(customerId));
  if (request.path.startsWith('/api/payments/methods?')) return reply({ enabled: true, methods: new URL(request.path, apiOrigin).searchParams.get('bundleId') === 'mini' ? [] : [offeredCard] });
  return availableCatalogueReply(request);
}

test('short Android guest viewport reaches the selected Flex cash and online review without mutations', async ({ page, configuredBaseURL }, testInfo) => {
  // Match the 320x640 emulator after its 24px status/navigation system bars.
  await page.setViewportSize({ width: 320, height: 592 });
  const requests: NativeRequest[] = [];
  await nativeBridge(page, request => {
    requests.push(request);
    return request.path === '/api/session' ? reply({ error: 'not_authenticated' }, 401) : headerJourneyReply(request);
  }, { platform: 'android' });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
  const buy = page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true });
  await expect(buy).toBeEnabled();
  await page.evaluate(() => document.fonts.ready);
  const initialBounds = await buy.boundingBox();
  const navigationBounds = await page.getByRole('navigation', { name: 'Main navigation' }).boundingBox();
  await testInfo.attach('initial Android catalogue bounds', { body: JSON.stringify({ initialBounds, navigationBounds }), contentType: 'application/json' });
  await page.screenshot({ path: testInfo.outputPath('android-guest-before-scroll.png') });
  // User-visible scrolling is necessary when a card sits behind fixed chrome.
  // Playwright checks the actual hit target before clicking the chosen button.
  await buy.click();
  await expect(page.getByRole('heading', { name: 'Buy with an agent', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Cash bundle', exact: true })).toHaveValue('flex');
  await page.getByRole('navigation', { name: 'Payment options' }).getByRole('button', { name: 'Online payment', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Checkout', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Bundle', exact: true })).toHaveValue('flex');
  await expect(page.getByRole('radio', { name: 'Card', exact: true })).toBeChecked();
  await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeVisible();
  await expect(page.getByText('Provider limits:', { exact: false })).toHaveCount(0);
  await expect(page.locator('.customer-workspace .notice')).toHaveCount(0);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

for (const viewport of [{ width: 320, height: 700 }, { width: 390, height: 844 }, { width: 430, height: 932 }, { width: 844, height: 390 }]) {
  test(`configured iPhone keeps a stable top bar ${viewport.width}x${viewport.height} across account and bundle entry`, async ({ page, configuredBaseURL }, testInfo) => {
    await page.setViewportSize(viewport);
    const requests: NativeRequest[] = [];
    await nativeBridge(page, request => {
      requests.push(request);
      return headerJourneyReply(request);
    });
    await page.goto(configuredBaseURL);
    await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled();
    const header = page.locator('.mobile-header');
    const baseline = await header.boundingBox();
    expect(baseline).not.toBeNull();
    async function stableHeader() {
      await expect(header).toBeVisible();
      const box = await header.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.y).toBeCloseTo(0, 0);
      expect(box!.height).toBeCloseTo(baseline!.height, 0);
      const buttons = await header.getByRole('button').all();
      expect(buttons).toHaveLength(3);
      for (const label of ['PasoFi home', 'Help', 'My PasoFi']) {
        const button = header.getByRole('button', { name: label, exact: true });
        await expect(button).toBeVisible();
        const frame = (await button.boundingBox())!;
        expect(frame.x).toBeGreaterThanOrEqual(0);
        expect(frame.x + frame.width).toBeLessThanOrEqual(viewport.width);
        expect(frame.y).toBeGreaterThanOrEqual(box!.y);
        expect(frame.y + frame.height).toBeLessThanOrEqual(box!.y + box!.height);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      // Heading focus must not scroll the destination underneath the sticky bar.
      await expect.poll(() => page.evaluate(() => {
        const topBar = document.querySelector('.mobile-header')!.getBoundingClientRect();
        const heading = document.querySelector('#mobile-content h1, #mobile-content h2')?.getBoundingClientRect();
        return !!heading && heading.top >= topBar.bottom - 1;
      })).toBe(true);
    }
    async function compactOwnedAccount() {
      await expect(page.getByRole('navigation', { name: 'Account tools' })).toHaveCount(0);
      for (const name of ['← Back to PasoFi', 'My WiFi', 'My account', 'Recover', 'Sign up or sign in']) {
        await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
      }
    }
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'History', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your activity', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No bundle activity yet.', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Receive an agent receipt', exact: true })).toHaveCount(0);
    await compactOwnedAccount();
    if (viewport.width === 390) await page.screenshot({ path: testInfo.outputPath('history-header.png') });
    await stableHeader();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
    await compactOwnedAccount();
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
    await expect(page.locator('.customer-profile-card .customer-profile-email')).toHaveCount(0);
    await expect(page.locator('.customer-profile-card').getByText('Signed in', { exact: true })).toBeVisible();
    await stableHeader();
    await header.getByRole('button', { name: 'My PasoFi', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
    await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'History', exact: true }).click();
    await header.getByRole('button', { name: 'My PasoFi', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
    await header.getByRole('button', { name: 'Help', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Here to help.', exact: true })).toBeVisible();
    await stableHeader();
    await header.getByRole('button', { name: 'PasoFi home', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
    for (const [action, heading] of [['Redeem voucher', 'Redeem a voucher'], ['Check usage', 'Your usage'], ['Usage in History', 'Your usage']]) {
      if (action === 'Usage in History') {
        await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'History', exact: true }).click();
        await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Usage', exact: true }).click();
      } else await page.locator('.mobile-quick-actions').getByRole('button', { name: action, exact: true }).click();
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
      await stableHeader();
      await header.getByRole('button', { name: 'PasoFi home', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
    }
    const story = page.getByRole('region', { name: 'More from every connection.', exact: true });
    await story.getByRole('button', { name: 'Compare bundles', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toBeVisible();
    await stableHeader();
    await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Buy with an agent', exact: true })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Cash bundle', exact: true })).toHaveValue('flex');
    await stableHeader();
    const pairing = page.getByRole('button', { name: 'Get a code for the agent', exact: true });
    const cashBundle = page.getByRole('combobox', { name: 'Cash bundle', exact: true });
    expect((await cashBundle.locator('option').allTextContents()).map(text => text.replace(/\s/g, ' '))).toEqual([
      'Choose a bundle', '2 GB · 3 days · $0.50', '5 GB · 7 days · $1.00', '20 GB · 7 days · $3.00',
      '35 GB · 14 days · $5.00', '60 GB · 21 days · $8.00', '75 GB · 30 days · $10.00',
    ]);
    await page.evaluate(() => document.fonts.ready);
    const optionFit = await cashBundle.evaluate((select: HTMLSelectElement) => {
      const style = getComputedStyle(select), context = document.createElement('canvas').getContext('2d')!;
      context.font = style.font;
      const available = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 24;
      return [...select.options].filter(option => option.value).map(option => ({ id: option.value, fits: context.measureText(option.text).width <= available }));
    });
    expect(optionFit).toEqual(headerBundles.map(bundle => ({ id: bundle.id, fits: true })));
    for (const bundle of headerBundles) { await cashBundle.selectOption(bundle.id); await expect(cashBundle).toHaveValue(bundle.id); }
    await cashBundle.selectOption('flex');
    await pairing.scrollIntoViewIfNeeded();
    const fields = await page.locator('.customer-workspace fieldset.form-grid').boundingBox();
    const action = await pairing.boundingBox();
    expect(fields).not.toBeNull(); expect(action).not.toBeNull();
    expect(action!.x).toBeCloseTo(fields!.x, 0);
    expect(action!.width).toBeCloseTo(fields!.width, 0);
    expect(action!.y - fields!.y - fields!.height).toBeGreaterThanOrEqual(16);
    expect(action!.y - fields!.y - fields!.height).toBeLessThanOrEqual(24);
    expect(action!.height).toBeGreaterThanOrEqual(48);
    if (viewport.width === 390) await page.screenshot({ path: testInfo.outputPath('cash-pairing-spacing.png') });
    await page.getByRole('navigation', { name: 'Payment options' }).getByRole('button', { name: 'Online payment', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Checkout', exact: true })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Bundle', exact: true })).toHaveValue('flex');
    await stableHeader();
    await page.getByRole('button', { name: 'Back to bundles', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Find your fit.', exact: true })).toBeVisible();
    await stableHeader();
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  });
}

function availableCatalogueReply(request: NativeRequest): NativeReply {
  if (request.path === '/api/help/chat/availability') return reply({ version: 1, available: false });
  if (request.path === '/api/bundles') return reply({ products: [recoveryBundle] });
  if (request.path === '/api/capabilities') return reply(openCatalogueCapabilities);
  if (request.path === '/api/sites') return reply({ sites: [] });
  if (request.path === '/api/onesa/availability') return reply({ origin: apiOrigin, handoff: true });
  return reply({ error: 'not_authenticated' }, 401);
}
function delayedCatalogueReply() {
  let resolve!: (response: NativeReply) => void;
  const promise = new Promise<NativeReply>(done => { resolve = done; });
  return { promise, resolve };
}

const mapTile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X7sAAAAASUVORK5CYII=', 'base64');

async function zoomOutAndSettle(map: Locator) {
  const pins = map.getByRole('button', { name: /^(Kuwadzana|Lawfield Farm)$/ });
  await expect(pins).toHaveCount(2);
  const separation = () => pins.evaluateAll(elements => {
    if (elements.length !== 2) return Number.POSITIVE_INFINITY;
    const [first, second] = elements.map(element => element.getBoundingClientRect());
    if (!first.width || !first.height || !second.width || !second.height) return Number.POSITIVE_INFINITY;
    return Math.abs(first.x + first.width / 2 - second.x - second.width / 2);
  });
  const before = await separation();
  expect(Number.isFinite(before) && before > 0).toBe(true);
  await map.getByRole('button', { name: 'Zoom out', exact: true }).click();
  // Leaflet starts zoom on a later frame: first observe the real zoom result.
  await expect.poll(separation).toBeLessThan(before * 0.75);
  await expect.poll(() => map.evaluate(canvas =>
    !canvas.matches('.leaflet-zoom-anim, .leaflet-pan-anim') && !canvas.querySelector('.leaflet-zoom-anim, .leaflet-pan-anim'))).toBe(true);
}

async function expectSettledLocationPopup(map: Locator, manual = false) {
  await expect.poll(() => map.evaluate((canvas, manual) => {
    const popup = canvas.querySelector<HTMLElement>('.leaflet-popup:not([aria-hidden="true"])');
    const scroller = popup?.querySelector<HTMLElement>('.leaflet-popup-content');
    const details = popup?.querySelector<HTMLElement>('[class$="location-details"]');
    if (!popup || !scroller || !details) return { present: false };
    const inside = (child: DOMRect, parent: DOMRect) => child.left >= parent.left && child.right <= parent.right && child.top >= parent.top && child.bottom <= parent.bottom;
    const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const frame = canvas.getBoundingClientRect(), content = scroller.getBoundingClientRect();
    const zoom = Array.from(canvas.querySelectorAll('.leaflet-control-zoom a'), element => element.getBoundingClientRect());
    const targets = manual
      ? [details.querySelector('input'), popup.querySelector('.leaflet-popup-close-button')]
      : [details.querySelector('h2,h3'), details.querySelector('p'), ...details.querySelectorAll('a,button,[role="status"]'), popup.querySelector('.leaflet-popup-close-button')];
    const edgesOutside = (child: DOMRect, parent: DOMRect) => [
      ...(child.left < parent.left ? ['left'] : []), ...(child.right > parent.right ? ['right'] : []),
      ...(child.top < parent.top ? ['top'] : []), ...(child.bottom > parent.bottom ? ['bottom'] : []),
    ];
    const rect = (bounds: DOMRect) => ({ left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom });
    const clippedControls = targets.map(element => {
      const bounds = element?.getBoundingClientRect();
      const outsideMap = bounds ? edgesOutside(bounds, frame) : ['missing'];
      const outsideScroller = bounds && details.contains(element) ? edgesOutside(bounds, content) : [];
      if (!outsideMap.length && !outsideScroller.length) return null;
      return {
        tag: element?.tagName.toLowerCase() ?? 'missing', role: element?.getAttribute('role') ?? null,
        rect: bounds ? rect(bounds) : null, map: rect(frame), scroller: rect(content), outsideMap, outsideScroller,
        scrollTop: scroller.scrollTop, clientHeight: scroller.clientHeight, scrollHeight: scroller.scrollHeight,
      };
    }).filter(Boolean);
    return {
      present: true,
      opaque: getComputedStyle(popup).opacity === '1',
      stationary: !canvas.matches('.leaflet-zoom-anim, .leaflet-pan-anim') && !canvas.querySelector('.leaflet-zoom-anim, .leaflet-pan-anim'),
      canvasUnscrolled: canvas.scrollTop === 0 && canvas.scrollLeft === 0,
      popupContained: inside(popup.getBoundingClientRect(), frame),
      controlsVisible: targets.every(element => element && inside(element.getBoundingClientRect(), frame)
        && (!details.contains(element) || inside(element.getBoundingClientRect(), content))),
      controlsUnoccluded: targets.every(element => element && zoom.every(control => !overlaps(element.getBoundingClientRect(), control))),
      clippedControls,
    };
  }, manual), { message: 'Selected location is settled, fully visible, and clear of the zoom controls' }).toEqual({
    present: true, opaque: true, stationary: true, canvasUnscrolled: true,
    popupContained: true, controlsVisible: true, controlsUnoccluded: true, clippedControls: [],
  });
}

test('a native pin selected before the zoom frame keeps its actions visible after zooming', async ({ page, configuredBaseURL }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ contentType: 'image/png', body: mapTile }));
  const copied: string[] = [], requests: NativeRequest[] = [];
  await nativeBridge(page, request => { requests.push(request); return availableCatalogueReply(request); }, {
    writeClipboard: async value => { copied.push(value); },
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  const map = page.getByRole('region', { name: 'Hotspot map', exact: true });
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeInViewport();
  const zoomOut = map.getByRole('button', { name: 'Zoom out', exact: true });
  await zoomOut.evaluate(control => {
    const pin = control.closest('[aria-label="Hotspot map"]')!.querySelector<HTMLElement>('[aria-label="Lawfield Farm"]')!;
    // Queue the actual pin keyboard handler in the zoom click task, before Leaflet's next frame.
    control.addEventListener('click', () => {
      pin.focus({ preventScroll: true });
      pin.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
    }, { once: true });
  });
  await zoomOut.click();
  const copy = map.getByRole('button', { name: 'Copy Address for Lawfield Farm (map link)', exact: true });
  await copy.focus(); await copy.press('Enter');
  await expect(map.getByText('Map link copied.', { exact: true })).toBeVisible();
  expect(copied).toEqual(['https://maps.app.goo.gl/zmJ7f3DXCnHj58T86']);
  await expectSettledLocationPopup(map);
  await expect(copy).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('rapid-zoom-pin-320.png'), fullPage: true });
  await copy.press('Escape');
  await expect(map.locator('.mobile-location-details')).toHaveCount(0);
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeFocused();
  expect(new Set(requests.map(request => request.path))).toEqual(new Set(['/api/bundles', '/api/capabilities']));
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

for (const [width, height] of [[320, 844], [320, 640], [390, 844], [768, 1024], [844, 390]]) test('native Hotspot locations keeps address, copy and directions actions inside one selected pin at ' + width + 'px' + (height === 640 ? ' with 640px height' : ''), async ({ page, configuredBaseURL }, testInfo) => {
  await page.setViewportSize({ width, height });
  let tileRequests = 0;
  await page.route('https://tile.openstreetmap.org/**', async route => { tileRequests++; await route.fulfill({ contentType: 'image/png', body: mapTile }); });
  const opened: string[] = [], copied: string[] = [], requests: NativeRequest[] = [];
  await nativeBridge(page, request => { requests.push(request); return availableCatalogueReply(request); }, {
    openDirections: async url => { opened.push(url); }, writeClipboard: async value => { copied.push(value); },
  });
  await page.goto(configuredBaseURL);
  const quickActions = page.getByRole('region', { name: 'Quick actions', exact: true });
  await expect(quickActions.getByRole('button')).toHaveText(['Connect to Wi-Fi', 'Redeem voucher', 'Check usage', 'Hotspot locations']);
  await expect(page.getByRole('region', { name: 'Find Wi-Fi', exact: true })).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'PasoFi locations', exact: true })).toHaveCount(0);
  expect(tileRequests).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('home-four-shortcuts.png') });
  await quickActions.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hotspot locations', level: 1, exact: true })).toBeFocused();
  const locations = page.getByRole('region', { name: 'Hotspot locations', exact: true });
  const map = locations.getByRole('region', { name: 'Hotspot map', exact: true });
  const guidance = locations.getByText('Select a pin for location details and directions. Ask the local agent about opening hours and current Wi-Fi availability.', { exact: true });
  await expect(guidance).toBeVisible();
  await expect(map).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); });
  const mapBox = await map.boundingBox(), guidanceBox = await guidance.boundingBox();
  expect(mapBox!.height).toBeGreaterThanOrEqual(280);
  expect(guidanceBox!.y).toBeGreaterThanOrEqual(mapBox!.y + mapBox!.height);
  if (height >= 640) {
    const navigationBox = await page.getByRole('navigation', { name: 'Main navigation', exact: true }).boundingBox();
    const unusedSpace = navigationBox!.y - (guidanceBox!.y + guidanceBox!.height);
    expect(unusedSpace).toBeGreaterThanOrEqual(0);
    expect(unusedSpace).toBeLessThanOrEqual(16);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(height + 1);
  }
  await expect(locations.getByRole('button', { name: 'Show all locations', exact: true })).toHaveCount(0);
  await expect(map.getByRole('button', { name: 'Kuwadzana', exact: true })).toBeVisible();
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeVisible();
  await expect(locations.getByRole('list', { name: 'PasoFi locations', exact: true })).toHaveCount(0);
  await expect(locations.getByRole('combobox')).toHaveCount(0);
  await expect(locations.locator('.mobile-location-details')).toHaveCount(0);
  await expect.poll(() => map.locator('img.leaflet-tile-loaded').count()).toBeGreaterThan(0);
  for (const control of await map.locator('.leaflet-control-zoom a').all()) {
    const box = await control.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44); expect(box!.height).toBeGreaterThanOrEqual(44);
  }

  for (const [index, place] of [
    { name: 'Kuwadzana', url: 'https://maps.app.goo.gl/K6o1SSb8gzUtYBQr5', label: 'address', value: '3964, Kuwadzana 5' },
    { name: 'Lawfield Farm', url: 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86', label: 'map link', value: 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86' },
  ].entries()) {
    if (index === 1) {
      await zoomOutAndSettle(map);
    }
    const pin = map.getByRole('button', { name: place.name, exact: true });
    await expect(pin).toBeInViewport();
    if (index === 0) await pin.click();
    else { await pin.focus(); await pin.press('Space'); }
    const details = map.locator('.mobile-location-details');
    await expect(details).toHaveCount(1);
    await expect(details.getByRole('heading', { name: place.name, exact: true })).toBeFocused();
    await expect(details.getByText(place.label === 'address' ? place.value : 'Use the published map pin to find this location.', { exact: true })).toHaveCount(0);
    const link = details.getByRole('link', { name: 'Get Directions to ' + place.name, exact: true });
    await expect(link).toHaveText('Get Directions');
    await expect.poll(() => link.locator('img').evaluate(element => {
      const image = element as HTMLImageElement;
      const source = new URL(image.currentSrc || image.src);
      return {
        loaded: image.complete && image.naturalWidth > 0 && image.naturalHeight > 0,
        sameOrigin: source.origin === location.origin && source.protocol === location.protocol,
        inline: source.protocol === 'data:',
      };
    })).toEqual({ loaded: true, sameOrigin: true, inline: false });
    await expect(link).toHaveAttribute('href', place.url);
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    const copy = details.getByRole('button', { name: 'Copy Address for ' + place.name + (place.label === 'address' ? '' : ' (map link)'), exact: true });
    const chat = details.getByRole('link', { name: 'Contact Agent on WhatsApp', exact: true });
    const rows = details.locator('.mobile-location-actions');
    await expect(rows.locator('a,button')).toHaveText(['Contact Agent', 'Copy Address', 'Get Directions']);
    await expect(rows).not.toContainText('+263');
    await page.keyboard.press('Tab'); await expect(chat).toBeFocused();
    await page.keyboard.press('Tab'); await expect(copy).toBeFocused();
    await page.keyboard.press('Tab'); await expect(link).toBeFocused();
    await link.click();
    await expect.poll(() => opened.length).toBe(index * 2 + 1);
    expect(opened.at(-1)).toBe(place.url);
    await expect(chat).toHaveAttribute('href', 'https://wa.me/263715092221');
    await expect(chat).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(chat).toHaveText('Contact Agent');
    await expect(chat.locator('svg')).toHaveAttribute('aria-hidden', 'true');
    await chat.click();
    await expect.poll(() => opened.length).toBe(index * 2 + 2);
    expect(opened.at(-1)).toBe('https://wa.me/263715092221');
    const rowGeometry = await rows.evaluate(element => ({
      width: element.getBoundingClientRect().width,
      closeBottom: element.closest('.leaflet-popup')!.querySelector('.leaflet-popup-close-button')!.getBoundingClientRect().bottom,
      boxes: Array.from(element.querySelectorAll('a,button'), action => {
        const box = action.getBoundingClientRect();
        const typography = getComputedStyle(action.querySelector('span')!);
        const icon = action.querySelector(':scope > svg, :scope > img');
        const iconBox = icon?.getBoundingClientRect();
        return {
          width: box.width, height: box.height, top: box.top, bottom: box.bottom,
          typography: { family: typography.fontFamily, size: typography.fontSize, weight: typography.fontWeight, lineHeight: typography.lineHeight, color: typography.color },
          icon: { width: Number(iconBox?.width.toFixed(2)), height: Number(iconBox?.height.toFixed(2)), hidden: icon?.getAttribute('aria-hidden') },
        };
      }),
    }));
    expect(rowGeometry.boxes[0].top).toBeGreaterThanOrEqual(rowGeometry.closeBottom);
    let previousBottom = Number.NEGATIVE_INFINITY;
    for (const box of rowGeometry.boxes) {
      // Normalize transform precision while retaining the compact popup target size.
      expect(Number(box.height.toFixed(2))).toBeGreaterThanOrEqual(36); expect(Number(box.width.toFixed(2))).toBeGreaterThanOrEqual(44);
      expect(box.typography).toEqual(rowGeometry.boxes[0].typography);
      expect(box.icon).toEqual({ width: 16, height: 16, hidden: 'true' });
      expect(Number(box.width.toFixed(2))).toBe(Number(rowGeometry.width.toFixed(2)));
      expect(box.top).toBeGreaterThanOrEqual(previousBottom); previousBottom = box.bottom;
    }
    await copy.focus();
    await copy.press('Enter');
    await expect(details.getByText(place.label === 'address' ? 'Address copied.' : 'Map link copied.', { exact: true })).toBeVisible();
    await expect(copy).toBeFocused();
    await map.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'nearest' }));
    await expectSettledLocationPopup(map);
    await page.screenshot({ path: testInfo.outputPath('hotspot-pin-' + place.name.replaceAll(' ', '-') + '.png') });
    await copy.press('Escape');
    await expect(details).toHaveCount(0);
    await expect(link).toHaveCount(0);
    await expect(pin).toBeFocused();
    await pin.press('Enter');
    const close = map.getByRole('button', { name: 'Close popup' });
    await close.focus();
    await close.press(index === 0 ? 'Space' : 'Escape');
    await expect(details).toHaveCount(0);
    await expect(pin).toBeFocused();
  }
  expect(opened).toEqual(['https://maps.app.goo.gl/K6o1SSb8gzUtYBQr5', 'https://wa.me/263715092221', 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86', 'https://wa.me/263715092221']);
  expect(copied).toEqual(['3964, Kuwadzana 5', 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86']);
  await expect(locations).not.toContainText(/online|available now|buy here/i);
  await expect(map.getByRole('link', { name: /^Get Directions to / })).toHaveCount(0);
  await expect(map.locator('.leaflet-popup, .leaflet-pan-anim, .leaflet-zoom-anim')).toHaveCount(0);
  await expect(map.getByRole('button', { name: 'Kuwadzana', exact: true })).toBeInViewport();
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('hotspot-locations.png'), fullPage: true });
  await page.getByRole('banner').getByRole('button', { name: 'Help', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Need a hand?', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Find Wi-Fi locations', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hotspot locations', level: 1, exact: true })).toBeFocused();
  await expect(map.getByRole('button', { name: 'Kuwadzana', exact: true })).toBeVisible();
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeVisible();
  await expect(locations.getByRole('list', { name: 'PasoFi locations', exact: true })).toHaveCount(0);
  await page.getByRole('banner').getByRole('button', { name: 'PasoFi home', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Browse bundles', exact: true })).toBeVisible();
  expect(new Set(requests.map(request => request.path))).toEqual(new Set(['/api/bundles', '/api/capabilities', '/api/help/chat/availability']));
  expect(requests.every(request => request.method === 'GET')).toBe(true);
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

for (const clipboard of ['unavailable', 'denied'] as const) test('native pin copy ' + clipboard + ' keeps selected public text reachable while map tiles and directions fail', async ({ page, configuredBaseURL }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.route('https://tile.openstreetmap.org/**', route => route.abort());
  const opened: string[] = [], copies: string[] = [];
  const bridgeCalls = await nativeBridge(page, availableCatalogueReply, {
    openDirections: async url => { opened.push(url); throw Error('Synthetic browser unavailable'); },
    writeClipboard: async value => {
      // Register the native method in both cases: a missing header on this
      // custom platform would silently select Capacitor's browser clipboard.
      if (clipboard === 'unavailable') throw Error('Synthetic clipboard unavailable');
      copies.push(value); throw Error('Synthetic clipboard denied');
    },
  });
  await page.goto(configuredBaseURL);
  await page.evaluate(() => {
    const runtime = window as any, original = runtime.__syntheticCustomerApi;
    runtime.__syntheticCustomerApi = async (method: string, input: unknown) => {
      try { return await original(method, input); }
      finally {
        if (method === 'writeClipboard') document.body.dataset.mapCopyResults = String(Number(document.body.dataset.mapCopyResults ?? 0) + 1);
      }
    };
  });
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  await expect(page.getByText('Map background is unavailable. Select a pin for its location details and directions.', { exact: true })).toBeVisible();
  const map = page.getByRole('region', { name: 'Hotspot map', exact: true });
  await expect(page.getByRole('combobox', { name: 'Location', exact: true })).toHaveCount(0);
  await map.getByRole('button', { name: 'Lawfield Farm', exact: true }).click();
  await map.getByRole('link', { name: 'Get Directions to Lawfield Farm', exact: true }).click();
  await expect(map.getByText('Directions could not be opened. Please try again.', { exact: true })).toBeVisible();
  await expect(map.getByRole('link', { name: 'Get Directions to Lawfield Farm', exact: true })).toBeFocused();
  const chat = map.getByRole('link', { name: 'Contact Agent on WhatsApp', exact: true });
  await chat.click();
  await expect(map.getByText('WhatsApp could not be opened. Please try again.', { exact: true })).toBeVisible();
  await expect(chat).toBeFocused();
  await expect(map.getByText('Directions could not be opened. Please try again.', { exact: true })).toHaveCount(0);
  expect(opened).toEqual(['https://maps.app.goo.gl/zmJ7f3DXCnHj58T86', 'https://wa.me/263715092221']);
  const copy = map.getByRole('button', { name: 'Copy Address for Lawfield Farm (map link)', exact: true });
  await copy.click();
  await expect(page.locator('body')).toHaveAttribute('data-map-copy-results', '1');
  const fallback = map.getByRole('textbox', { name: 'Map link for Lawfield Farm', exact: true });
  await expect(fallback).toHaveValue('https://maps.app.goo.gl/zmJ7f3DXCnHj58T86');
  await expect(fallback).toHaveAttribute('readonly', '');
  await expect(fallback).toBeFocused();
  expect(await fallback.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86'.length]);
  await expect.poll(() => fallback.evaluate(input => {
    const field = input.getBoundingClientRect(), map = input.closest('.mobile-map-canvas')!.getBoundingClientRect();
    return field.top >= map.top && field.bottom <= map.bottom && field.left >= map.left && field.right <= map.right;
  })).toBe(true);
  expect(bridgeCalls.filter(call => call.method === 'writeClipboard')).toHaveLength(1);
  expect(copies.length).toBe(clipboard === 'denied' ? 1 : 0);
  // Repeating the action must focus the field again, without re-focusing on unrelated renders.
  await copy.click();
  await expect(page.locator('body')).toHaveAttribute('data-map-copy-results', '2');
  expect(bridgeCalls.filter(call => call.method === 'writeClipboard')).toHaveLength(2);
  expect(copies.length).toBe(clipboard === 'denied' ? 2 : 0);
  await expect(fallback).toBeFocused();
  // Ordinary page scrolling keeps the selected field between the fixed app bars.
  await map.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'nearest' }));
  await expectSettledLocationPopup(map, true);
  const fieldClearOfAppBars = () => fallback.evaluate(input => {
    const field = input.getBoundingClientRect();
    const header = document.querySelector('.mobile-header')!.getBoundingClientRect();
    const navigation = document.querySelector('.mobile-nav')!.getBoundingClientRect();
    return field.top >= header.bottom && field.bottom <= navigation.top
      && [[field.left + field.width / 2, field.top + 1], [field.left + field.width / 2, field.bottom - 1]].every(([x, y]) => document.elementFromPoint(x, y) === input);
  });
  await expect.poll(fieldClearOfAppBars).toBe(true);
  const captureGeometry = () => map.evaluate(canvas => {
    const popup = canvas.querySelector<HTMLElement>('.leaflet-popup:not([aria-hidden="true"])')!;
    const content = popup.querySelector<HTMLElement>('.leaflet-popup-content')!;
    const input = popup.querySelector<HTMLInputElement>('input')!;
    const rect = (element: Element) => {
      const bounds = element.getBoundingClientRect();
      return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom };
    };
    return {
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY },
      map: rect(canvas), popup: rect(popup), content: rect(content), input: rect(input),
      canvasScroll: { left: canvas.scrollLeft, top: canvas.scrollTop },
      contentScroll: { top: content.scrollTop, height: content.clientHeight, total: content.scrollHeight },
      mapPaneTransform: getComputedStyle(canvas.querySelector('.leaflet-map-pane')!).transform,
      popupTransform: getComputedStyle(popup).transform,
      location: popup.querySelector('h2')?.textContent,
      copyResults: Number(document.body.dataset.mapCopyResults), inputFocused: document.activeElement === input,
      selection: [input.selectionStart, input.selectionEnd],
      stationary: !canvas.matches('.leaflet-zoom-anim, .leaflet-pan-anim') && !canvas.querySelector('.leaflet-zoom-anim, .leaflet-pan-anim'),
    };
  });
  const before = await captureGeometry();
  // Keep capture at the viewport used by the strict bounds assertions.
  await page.screenshot({ path: testInfo.outputPath('hotspot-manual-copy-' + clipboard + '-320.png') });
  const after = await captureGeometry();
  await testInfo.attach('manual-copy-' + clipboard + '-geometry', {
    body: JSON.stringify({ before, after }, null, 2), contentType: 'application/json',
  });
  await expectSettledLocationPopup(map, true);
  await expect(fallback).toBeFocused();
  await expect.poll(fieldClearOfAppBars).toBe(true);
  await map.getByRole('button', { name: 'Close popup', exact: true }).click();
  await expect(fallback).toHaveCount(0);
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeFocused();
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

test('a stalled native clipboard offers manual copying on the selected pin', async ({ page, configuredBaseURL }) => {
  await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ contentType: 'image/png', body: mapTile }));
  const calls = await nativeBridge(page, availableCatalogueReply, {
    writeClipboard: () => new Promise<void>(() => {}),
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  const map = page.getByRole('region', { name: 'Hotspot map', exact: true });
  await map.getByRole('button', { name: 'Kuwadzana', exact: true }).click();

  const copy = map.getByRole('button', { name: 'Copy Address for Kuwadzana', exact: true });
  await copy.click();
  await expect(map.getByText('Copying…', { exact: true })).toBeVisible();
  await expect(copy).toBeDisabled();
  const fallback = map.getByRole('textbox', { name: 'Address for Kuwadzana', exact: true });
  await expect(fallback).toHaveValue('3964, Kuwadzana 5', { timeout: 6_000 });
  await expect(fallback).toBeFocused();
  await expect(copy).toBeEnabled();
  await expect(map.getByText('Address copied.', { exact: true })).toHaveCount(0);
  expect(calls.filter(call => call.method === 'writeClipboard')).toHaveLength(1);
});

test('a failed native map module preserves directions and copying for one selected location', async ({ page, configuredBaseURL }) => {
  await page.route(/\/src\/MobileHotspotMap\.tsx(?:\?.*)?$/, route => route.abort());
  const opened: string[] = [], copied: string[] = [];
  await nativeBridge(page, availableCatalogueReply, {
    openDirections: async url => { opened.push(url); }, writeClipboard: async value => { copied.push(value); },
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  const locations = page.getByRole('region', { name: 'Hotspot locations', exact: true });
  await expect(locations.getByText('The map could not load. Choose a location for its details and directions.', { exact: true })).toBeVisible();
  await expect(locations.getByRole('region', { name: 'Hotspot map', exact: true })).toHaveCount(0);
  await expect(locations.getByRole('list', { name: 'PasoFi locations', exact: true })).toHaveCount(0);
  await expect(locations.locator('.mobile-location-details')).toHaveCount(0);
  await locations.getByRole('combobox', { name: 'Location', exact: true }).selectOption('Kuwadzana');
  await expect(locations.locator('.mobile-location-details')).toHaveCount(1);
  await locations.getByRole('button', { name: 'Copy Address for Kuwadzana', exact: true }).click();
  await expect(locations.getByText('Address copied.', { exact: true })).toBeVisible();
  await locations.getByRole('combobox', { name: 'Location', exact: true }).selectOption('Lawfield Farm');
  await expect(locations.getByRole('heading', { level: 2 })).toHaveText('Lawfield Farm');
  await expect(locations.locator('.mobile-location-details')).toHaveCount(1);
  await locations.getByRole('link', { name: 'Get Directions to Lawfield Farm', exact: true }).click();
  await expect.poll(() => opened.length).toBe(1);
  await locations.getByRole('link', { name: 'Contact Agent on WhatsApp', exact: true }).click();
  await expect.poll(() => opened.length).toBe(2);
  await locations.getByRole('button', { name: 'Copy Address for Lawfield Farm (map link)', exact: true }).click();
  await expect(locations.getByText('Map link copied.', { exact: true })).toBeVisible();
  expect(opened).toEqual(['https://maps.app.goo.gl/zmJ7f3DXCnHj58T86', 'https://wa.me/263715092221']);
  expect(copied).toEqual(['3964, Kuwadzana 5', 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86']);
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

test('delayed native copy, WhatsApp and directions failures cannot replace another pin or reclaim focus after leaving the map', async ({ page, configuredBaseURL }) => {
  await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ contentType: 'image/png', body: mapTile }));
  let rejectCopy: ((error: Error) => void) | null = null, rejectDirections: ((error: Error) => void) | null = null;
  const calls = await nativeBridge(page, availableCatalogueReply, {
    writeClipboard: () => new Promise<void>((_, reject) => { rejectCopy = reject; }),
    openDirections: () => new Promise<void>((_, reject) => { rejectDirections = reject; }),
  });
  await page.goto(configuredBaseURL);
  // Observe delivery back across the synthetic native bridge, not just rejection in Node.
  await page.evaluate(() => {
    const runtime = window as any, original = runtime.__syntheticCustomerApi;
    runtime.__syntheticCustomerApi = async (method: string, input: unknown) => {
      try { return await original(method, input); }
      finally {
        if (method === 'writeClipboard' || method === 'openDirections') {
          document.body.dataset.locationActionsSettled = String(Number(document.body.dataset.locationActionsSettled ?? 0) + 1);
        }
      }
    };
  });
  await page.getByRole('button', { name: 'Hotspot locations', exact: true }).click();
  const map = page.getByRole('region', { name: 'Hotspot map', exact: true });
  await map.getByRole('button', { name: 'Kuwadzana', exact: true }).click();
  await map.getByRole('link', { name: 'Contact Agent on WhatsApp', exact: true }).click();
  await map.getByRole('button', { name: 'Copy Address for Kuwadzana', exact: true }).click();
  await expect.poll(() => calls.filter(call => call.method === 'writeClipboard').length).toBe(1);
  await expect.poll(() => calls.filter(call => call.method === 'openDirections').length).toBe(1);
  await map.getByRole('button', { name: 'Close popup', exact: true }).click();
  await expect(map.locator('.mobile-location-details')).toHaveCount(0);
  await expect(map.getByRole('button', { name: 'Kuwadzana', exact: true })).toBeFocused();
  await zoomOutAndSettle(map);
  await expect(map.getByRole('button', { name: 'Lawfield Farm', exact: true })).toBeInViewport();
  await map.getByRole('button', { name: 'Lawfield Farm', exact: true }).click();
  await expect(map.getByRole('heading', { name: 'Lawfield Farm', exact: true })).toBeFocused();
  rejectCopy!(Error('Delayed native clipboard failure'));
  rejectDirections!(Error('Delayed native directions failure'));
  await expect(page.locator('body')).toHaveAttribute('data-location-actions-settled', '2');
  await expect(map.getByRole('heading', { name: 'Lawfield Farm', exact: true })).toBeFocused();
  await expect(map.getByRole('textbox')).toHaveCount(0);
  await expect(map.getByText('Directions could not be opened. Please try again.', { exact: true })).toHaveCount(0);
  await expect(map.getByText('WhatsApp could not be opened. Please try again.', { exact: true })).toHaveCount(0);
  await expect(map.locator('.mobile-location-details')).toHaveCount(1);
  await map.getByRole('link', { name: 'Get Directions to Lawfield Farm', exact: true }).click();
  await map.getByRole('button', { name: 'Copy Address for Lawfield Farm (map link)', exact: true }).click();
  await expect.poll(() => calls.filter(call => call.method === 'writeClipboard').length).toBe(2);
  await expect.poll(() => calls.filter(call => call.method === 'openDirections').length).toBe(2);
  await page.getByRole('banner').getByRole('button', { name: 'PasoFi home', exact: true }).click();
  rejectCopy!(Error('Delayed native clipboard failure after leaving'));
  rejectDirections!(Error('Delayed native directions failure after leaving'));
  await expect(page.locator('body')).toHaveAttribute('data-location-actions-settled', '4');
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeFocused();
  await expect(page.getByRole('region', { name: 'Hotspot map', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

test('guest Help opens the shared WhatsApp chat and handles native failures without stale feedback', async ({ page, configuredBaseURL }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 844 });
  const opened: string[] = [], requests: NativeRequest[] = [];
  let mode: 'success' | 'failed' | 'pending' = 'success';
  let rejectChat: ((error: Error) => void) | null = null;
  await nativeBridge(page, request => { requests.push(request); return availableCatalogueReply(request); }, {
    openDirections: async url => {
      opened.push(url);
      if (mode === 'failed') throw Error('Synthetic browser unavailable');
      if (mode === 'pending') await new Promise<void>((_, reject) => { rejectChat = reject; });
    },
  });
  await page.goto(configuredBaseURL);
  await page.evaluate(() => {
    const runtime = window as any, original = runtime.__syntheticCustomerApi;
    runtime.__syntheticCustomerApi = async (method: string, input: unknown) => {
      try { return await original(method, input); }
      finally {
        if (method === 'openDirections') document.body.dataset.helpChatSettled = String(Number(document.body.dataset.helpChatSettled ?? 0) + 1);
      }
    };
  });
  await page.getByRole('banner').getByRole('button', { name: 'Help', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Here to help.', exact: true })).toBeFocused();
  const chat = page.getByRole('link', { name: 'Chat on WhatsApp', exact: true });
  await expect(chat).toHaveAttribute('href', 'https://wa.me/263715092221');
  await expect(chat).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(chat).toHaveText('Chat on WhatsApp');
  await expect(chat.locator('svg')).toHaveAttribute('aria-hidden', 'true');
  await chat.focus();
  await chat.press('Enter');
  await expect.poll(() => opened.length).toBe(1);
  await expect(chat).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('help-whatsapp-320.png'), fullPage: true });

  mode = 'failed';
  await chat.press('Enter');
  await expect(page.getByText('WhatsApp could not be opened. Please try again.', { exact: true })).toBeVisible();
  await expect(chat).toBeFocused();
  mode = 'pending';
  await chat.press('Enter');
  await expect.poll(() => opened.length).toBe(3);
  await expect(page.getByText('WhatsApp could not be opened. Please try again.', { exact: true })).toHaveCount(0);
  await page.getByRole('banner').getByRole('button', { name: 'PasoFi home', exact: true }).click();
  rejectChat!(Error('Delayed native browser failure after leaving Help'));
  await expect(page.locator('body')).toHaveAttribute('data-help-chat-settled', '3');
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeFocused();
  await page.getByRole('banner').getByRole('button', { name: 'Help', exact: true }).click();
  await expect(chat).toBeVisible();
  await expect(page.getByText('WhatsApp could not be opened. Please try again.', { exact: true })).toHaveCount(0);
  expect(opened).toEqual(Array(3).fill('https://wa.me/263715092221'));
  expect(new Set(requests.map(request => request.path))).toEqual(new Set(['/api/bundles', '/api/capabilities', '/api/help/chat/availability']));
  expect(requests.every(request => request.method === 'GET')).toBe(true);
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

// Use an eligible $3 bundle to exercise an empty provider response. Mini is cash-only.
test('native payment-method read failure offers an explicit retry and distinguishes an empty bundle offer', async ({ page, configuredBaseURL }) => {
  const requests: NativeRequest[] = [], retry = delayedCatalogueReply();
  let phase: 'failed' | 'retrying' | 'ready' = 'failed';
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path.startsWith('/api/payments/methods?')) {
      if (phase === 'failed') return reply({ error: 'temporarily_unavailable' }, 503);
      if (phase === 'retrying') return retry.promise;
    }
    if (request.path.startsWith('/api/payments/methods?') && new URL(request.path, apiOrigin).searchParams.get('bundleId') === 'week') {
      return reply({ enabled: true, methods: [] });
    }
    return headerJourneyReply(request);
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await page.getByRole('button', { name: 'Online payment', exact: true }).click();
  const method = page.getByRole('radio', { name: 'Card', exact: true });
  await expect(page.getByText('Payment methods could not be loaded.', { exact: true })).toBeVisible();
  await expect(method).toHaveCount(0);
  await expect(page.getByText('No online payment method is currently available', { exact: false })).toHaveCount(0);
  const initialReads = requests.filter(request => request.path.startsWith('/api/payments/methods?')).length;
  phase = 'retrying';
  await page.getByRole('button', { name: 'Retry payment methods', exact: true }).click();
  await expect(method).toHaveCount(0);
  await expect(page.getByText('Checking payment methods…', { exact: true })).toBeVisible();
  await expect.poll(() => requests.filter(request => request.path.startsWith('/api/payments/methods?')).length).toBe(initialReads + 1);
  phase = 'ready'; retry.resolve(reply({ enabled: true, methods: [offeredCard] }));
  await expect(method).toBeEnabled(); await expect(method).toBeChecked();
  await expect(page.getByRole('button', { name: 'Retry payment methods', exact: true })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Bundle', exact: true })).toHaveValue('flex');
  await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption('week');
  await expect(page.getByText('No online payment method is currently available for this bundle.', { exact: false })).toBeVisible();
  await expect(method).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry payment methods', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeDisabled();
  expect(requests.every(request => request.method === 'GET')).toBe(true);
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

test('Android checkout offers PDF download and email when SMS delivery is unavailable', async ({ page, configuredBaseURL }) => {
  await nativeBridge(page, request => request.path === '/api/capabilities'
    ? reply({ ...openCatalogueCapabilities, staffSales: true, invoices: true, invoiceEmail: true, invoiceSms: false })
    : headerJourneyReply(request), { platform: 'android' });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await page.getByRole('button', { name: 'Online payment', exact: true }).click();
  const copy = page.getByRole('combobox', { name: 'Invoice copy', exact: true });
  await expect(copy.locator('option')).toHaveText(['Download PDF', 'Email PDF']);
  await copy.selectOption('email');
  await expect(page.getByLabel('Invoice email', { exact: true })).toBeEditable();
});

test('late payment methods from a previous bundle cannot enable the current empty offer', async ({ page, configuredBaseURL }) => {
  const oldMethods = delayedCatalogueReply(), requests: NativeRequest[] = [];
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path.startsWith('/api/payments/methods?') && new URL(request.path, apiOrigin).searchParams.get('bundleId') === 'flex') return oldMethods.promise;
    if (request.path.startsWith('/api/payments/methods?') && new URL(request.path, apiOrigin).searchParams.get('bundleId') === 'week') {
      return reply({ enabled: true, methods: [] });
    }
    return headerJourneyReply(request);
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await page.getByRole('button', { name: 'Online payment', exact: true }).click();
  const method = page.getByRole('radio', { name: 'Card', exact: true });
  await expect(page.getByText('Checking payment methods…', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Bundle', exact: true }).selectOption('week');
  await expect(page.getByText('No online payment method is currently available for this bundle.', { exact: false })).toBeVisible();
  oldMethods.resolve(reply({ enabled: true, methods: [offeredCard] }));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(method).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeDisabled();
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

for (const availability of ['current', 'none', 'unverified', 'ambiguous'] as const) {
  test(`a native guest sees the balance under Usage and no usage history: ${availability}`, async ({ page, configuredBaseURL }) => {
    const requests: NativeRequest[] = [];
    await nativeBridge(page, request => {
      requests.push(request);
      if (request.path === '/api/capabilities') return reply({ ...openCatalogueCapabilities, staffSales: true, invoices: true });
      if (request.path === '/api/session') return reply({ customerId, guest: true });
      if (request.path.startsWith('/api/usage?view=activity')) return reply({ customerId, asOf: new Date().toISOString(), scope: 'session', availability, session: availability === 'current' ? activitySession() : null });
      return headerJourneyReply(request);
    });
    // This guest was already extended today, so opening the screen only reads.
    await page.addInitScript(key => localStorage.setItem(key, String(Date.now())), 'pamofi.guestSessionRenewedAt');
    await page.goto(configuredBaseURL);
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'History', exact: true }).click();
    await expect(page.getByText('Your bundles are under Usage. Sign up to keep your purchases and receipts.', { exact: true })).toBeVisible();
    await expect(page.getByRole('main').getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Bundle history', exact: true })).toHaveCount(0);
    // Purchases asks only whether this session may see them. The balance is read under Usage.
    expect(requests.filter(request => request.path.startsWith('/api/usage')).every(request => request.path === '/api/usage?view=activity')).toBe(true);
    const invoiceReads = () => requests.filter(request => request.path.startsWith('/api/customer/invoices')).length; expect(invoiceReads()).toBe(0);
    await page.getByRole('navigation', { name: 'History sections' }).getByRole('button', { name: 'Usage', exact: true }).click();
    await expect(page.getByTestId('live-usage')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Usage history', exact: true })).toHaveCount(0);
    await expect(page.getByText('Synthetic current hotspot', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Bundle history', exact: true })).toHaveCount(0);
    await expect(page.getByText('Used in total', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Receive an agent receipt', exact: true })).toHaveCount(0);
    // Nothing is left to use, so the app looks once for a bundle an agent sold while it was closed. No invoice is shown.
    await expect.poll(invoiceReads).toBe(1); await expect(page.getByText('Paid invoices', { exact: false })).toHaveCount(0);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  });
}

test('native cash pairing ignores routing and digital checkout requires a verified route', async ({ page, configuredBaseURL }) => {
  const requests: NativeRequest[] = [], selected = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Verified connection site' };
  let ready = false;
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path === '/api/network/session') return ready ? reply({ customerId, session: null, purchaseContext: { ...purchaseContext([selected]), cash: { status: 'ready', site: selected, source: 'network_session' }, online: { status: 'ready', site: selected, source: 'network_session' } } }) : reply({ error: 'unavailable' }, 503);
    return headerJourneyReply(request);
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Get a code for the agent', exact: true })).toBeEnabled();
  await expect(page.getByRole('combobox', { name: 'Cash location', exact: true })).toHaveCount(0);
  expect(requests.some(request => request.path === '/api/network/session' || request.path === '/api/sites')).toBe(false);
  await page.getByRole('button', { name: 'Online payment', exact: true }).click();
  await expect(page.getByText('Checkout is unavailable here. Try again or ask an agent for help.', { exact: true })).toBeVisible();
  expect(requests.some(request => request.path.startsWith('/api/payments/methods?'))).toBe(false);
  ready = true; await page.getByRole('button', { name: 'Retry checkout', exact: true }).click();
  await expect(page.locator('.purchase-location')).toHaveCount(0);
  await expect(page.getByRole('radio', { name: 'Card', exact: true })).toBeChecked();
  expect(requests.filter(request => request.path.startsWith('/api/payments/methods?')).every(request => new URL(request.path, apiOrigin).searchParams.get('siteId') === selected.id)).toBe(true);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

for (const reason of ['no_qualified_site', 'ambiguous_sites', 'ambiguous_session'] as const) {
  test(`native digital checkout remains unavailable for ${reason}`, async ({ page, configuredBaseURL }) => {
    const requests: NativeRequest[] = [];
    await nativeBridge(page, request => {
      requests.push(request);
      if (request.path === '/api/network/session') return reply({ customerId, session: null, purchaseContext: { asOf: new Date().toISOString(), cash: { status: 'unavailable', reason }, online: { status: 'unavailable', reason } } });
      return headerJourneyReply(request);
    });
    await page.goto(configuredBaseURL);
    await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Get a code for the agent', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Online payment', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Retry checkout', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeDisabled();
    await expect(page.getByRole('combobox', { name: /^(Cash location|Purchase site)$/ })).toHaveCount(0);
    expect(requests.some(request => request.path.startsWith('/api/payments/methods?'))).toBe(false);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });
}

test('native late online routing is discarded after switching through cash checkout', async ({ page, configuredBaseURL }) => {
  const held = delayedCatalogueReply(), requests: NativeRequest[] = [];
  const selected = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Fresh online attribution' };
  let fresh = false;
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path === '/api/network/session') return fresh ? reply({ customerId, session: null, purchaseContext: purchaseContext([selected]) }) : held.promise;
    return headerJourneyReply(request);
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await page.getByRole('button', { name: 'Online payment', exact: true }).click();
  await expect(page.getByText('Checking checkout availability…', { exact: true })).toBeVisible();
  await expect.poll(() => requests.filter(request => request.path === '/api/network/session').length).toBe(1);
  await page.getByRole('button', { name: 'Cash with an agent', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Get a code for the agent', exact: true })).toBeEnabled();
  fresh = true; await page.getByRole('button', { name: 'Online payment', exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Card', exact: true })).toBeChecked();
  held.resolve(reply({ customerId, session: null, purchaseContext: purchaseContext([{ id: orderId, name: 'Old online route' }]) }));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.locator('.purchase-location')).toHaveCount(0);
  expect(requests.filter(request => request.path.startsWith('/api/payments/methods?')).every(request => new URL(request.path, apiOrigin).searchParams.get('siteId') === selected.id)).toBe(true);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

test('native empty card offer explains the authoritative minimum without creating a checkout', async ({ page, configuredBaseURL }) => {
  const requests: NativeRequest[] = [];
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path.startsWith('/api/payments/methods?')) return reply({ enabled: true, methods: [], unavailableReason: 'amount_below_minimum', minimumMinor: 100, currency: 'USD' });
    return headerJourneyReply(request);
  });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'Buy 2 GB for 3 days', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Cash bundle', exact: true })).toHaveValue('mini');
  await page.getByRole('button', { name: 'Online payment', exact: true }).click();
  const onlineBundle = page.getByRole('combobox', { name: 'Bundle', exact: true });
  await expect(onlineBundle.locator('option[value="mini"]')).toHaveAttribute('disabled', '');
  await expect(onlineBundle).toHaveValue('');
  await expect(page.getByText('No online payment method is currently available', { exact: false })).toHaveCount(0);
  await expect(page.getByText('Online payments start at $1.00.', { exact: false })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Card', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeDisabled();
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

for (const platform of ['ios', 'android'] as const) {
  test(`${platform} bundle tabs retain the same duration controls and sorting across real and planned offers`, async ({ page, configuredBaseURL }) => {
    await page.setViewportSize({ width: platform === 'ios' ? 320 : 390, height: 844 });
    const requests: NativeRequest[] = [];
    const short = { ...recoveryBundle, id: 'short-euro-v1', byte_limit: '2000000000', validity_seconds: 259200, price_minor: 50, currency: 'EUR', allowance_type: 'metered' };
    // The catalog's revised five-day terms must replace the draft's 30-minute label and filter bucket.
    const publishedTimed = { id: 'unlimited-30m-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 432000, price_minor: 225, currency: 'USD' };
    await nativeBridge(page, request => {
      requests.push(request);
      const path = request.path.replace(/^\/api\/v2\//, '/api/');
      if (path === '/api/capabilities') return reply({ ...openCatalogueCapabilities, allowanceContractVersion: 2 });
      if (path === '/api/bundles') return reply({ products: request.path.startsWith('/api/v2/')
        ? [{ ...recoveryBundle, allowance_type: 'metered' }, short, publishedTimed] : [recoveryBundle, short] });
      if (path === '/api/session') return reply({ error: 'not_authenticated' }, 401);
      return headerJourneyReply({ ...request, path });
    }, { platform });
    await page.goto(configuredBaseURL);
    await page.getByRole('navigation', { name: 'Main navigation', exact: true }).getByRole('button', { name: 'Bundles', exact: true }).click();
    const catalogue = page.getByRole('region', { name: 'Find your fit.', exact: true });
    const fixed = catalogue.getByRole('tab', { name: 'Fixed Bundles', exact: true });
    const unlimited = catalogue.getByRole('tab', { name: 'Unlimited Bundles', exact: true });
    const filters = catalogue.getByRole('group', { name: 'Bundle duration' });
    const sort = catalogue.getByRole('combobox', { name: 'Sort bundles' });
    await expect(catalogue.getByText('Showing 2 of 2 bundles', { exact: true })).toBeVisible();
    const toolbar = await catalogue.locator('.pf-catalogue-toolbar').elementHandle();
    const filterRow = await filters.elementHandle();
    const labels = await filters.getByRole('button').allTextContents();
    await expect(sort.locator('option')).toHaveText(['Default order', 'Price: low to high', 'Price: high to low', 'Duration: shortest', 'Duration: longest']);
    await page.evaluate(() => document.fonts.ready);
    const sortLabelWidth = await sort.evaluate((select: HTMLSelectElement) => {
      const style = getComputedStyle(select), measure = document.createElement('canvas').getContext('2d')!;
      measure.font = style.font;
      return {
        available: select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20,
        needed: Math.max(...[...select.options].map(option => measure.measureText(option.textContent ?? '').width)),
      };
    });
    expect(sortLabelWidth.available, 'all sort labels fit beside the select arrow').toBeGreaterThanOrEqual(sortLabelWidth.needed);
    // An iPhone zooms into the app at a field with smaller letters.
    expect(await sort.evaluate(select => parseFloat(getComputedStyle(select).fontSize))).toBeGreaterThanOrEqual(16);
    await sort.selectOption('validity-asc');
    await expect(catalogue.locator('.pf-plan-name')).toHaveText(['3 days', '7 days']);
    await filters.getByRole('button', { name: 'Weekly', exact: true }).click();
    await unlimited.click();
    const panel = catalogue.getByRole('tabpanel', { name: 'Unlimited Bundles', exact: true });
    await expect(filters.getByRole('button')).toHaveText(labels);
    await expect(sort).toHaveValue('validity-asc');
    await expect(filters.getByRole('button', { name: 'Weekly', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(catalogue.getByText('Showing 2 of 6 bundles', { exact: true })).toBeVisible();
    await expect(panel.getByRole('heading')).toHaveText(['5 days', '7 days']);
    await expect(panel.getByRole('button')).toHaveCount(1);
    await expect(panel.getByRole('button', { name: 'Buy 5 days unlimited bundle', exact: true })).toBeEnabled();
    await expect(panel.getByText('Coming soon', { exact: true })).toHaveCount(1);
    await sort.selectOption('price-desc');
    await expect(panel.getByRole('heading')).toHaveText(['7 days', '5 days']);
    await expect(panel.locator('.pf-bundle-price strong')).toHaveText(['$6.00', '$2.25']);
    await expect(catalogue.getByText('Prices are grouped by currency.', { exact: true })).toBeVisible();
    await fixed.click();
    await expect(catalogue.getByText('Prices are grouped by currency.', { exact: true })).toBeVisible();
    await expect(sort).toHaveValue('price-desc');
    await unlimited.click();
    await sort.selectOption('published');
    await expect(panel.getByRole('heading')).toHaveText(['5 days', '7 days']);
    await sort.selectOption('price-asc');
    await expect(panel.getByRole('heading')).toHaveText(['5 days', '7 days']);
    await sort.selectOption('validity-desc');
    await expect(panel.getByRole('heading')).toHaveText(['7 days', '5 days']);
    await filters.getByRole('button', { name: 'Monthly', exact: true }).click();
    await expect(panel.getByRole('heading')).toHaveText(['30 days']);
    await expect(panel.getByRole('button')).toHaveCount(0);
    await expect(panel.getByText('Coming soon', { exact: true })).toBeVisible();
    await fixed.click();
    await expect(catalogue.getByText('Showing 0 of 2 bundles', { exact: true })).toBeVisible();
    await expect(catalogue.getByRole('heading', { name: 'No bundles match this duration.', exact: true })).toBeVisible();
    await catalogue.getByRole('button', { name: 'Show all bundles', exact: true }).click();
    await expect(catalogue.locator('.pf-plan-name')).toHaveText(['7 days', '3 days']);
    await expect(sort).toHaveValue('validity-desc');
    expect(await catalogue.locator('.pf-catalogue-toolbar').evaluate((element, original) => element === original, toolbar)).toBe(true);
    expect(await filters.evaluate((element, original) => element === original, filterRow)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });

  test(`${platform} Unlimited keeps published pricing and selected identity separate from planned cards`, async ({ page, configuredBaseURL }) => {
    const requests: NativeRequest[] = [];
    const unlimited = { id: 'unlimited-30m-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 1800, price_minor: 125, currency: 'USD' };
    await nativeBridge(page, request => {
      requests.push(request);
      const path = request.path.replace(/^\/api\/v2\//, '/api/');
      if (path === '/api/capabilities') return reply({ ...openCatalogueCapabilities, allowanceContractVersion: 2 });
      if (path === '/api/bundles') return reply({ products: request.path.startsWith('/api/v2/')
        ? [{ ...recoveryBundle, allowance_type: 'metered' }, unlimited] : [recoveryBundle] });
      if (path === '/api/session') return reply({ error: 'not_authenticated' }, 401);
      return headerJourneyReply({ ...request, path });
    }, { platform });
    await page.goto(configuredBaseURL);
    await page.getByRole('navigation', { name: 'Main navigation', exact: true }).getByRole('button', { name: 'Bundles', exact: true }).click();
    await expect(page.getByText('Showing 1 of 1 bundle', { exact: true })).toBeVisible();
    await expect(page.locator('.pf-plan-name')).toHaveText(['7 days']);
    await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
    const panel = page.getByRole('tabpanel', { name: 'Unlimited Bundles', exact: true });
    const live = panel.getByRole('listitem', { name: '30 mins', exact: true });
    await expect(live.locator('.pf-bundle-price strong')).toHaveText('$1.25');
    await expect(panel.getByText('Coming soon', { exact: true })).toHaveCount(5);
    await expect(panel.getByRole('listitem', { name: '7 days', exact: true }).getByRole('button')).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Bundle duration' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Sort bundles' })).toBeVisible();
    await live.getByRole('button', { name: 'Buy 30 mins unlimited bundle', exact: true }).click();
    const bundle = page.getByRole('combobox', { name: 'Bundle', exact: true });
    await expect(bundle).toHaveValue(unlimited.id);
    await expect(bundle.locator('option:checked')).toHaveText('Unlimited · 30 minutes · $1.25');
    const summary = page.locator('.customer-payment-card .summary-tile');
    await expect(summary.locator('strong')).toHaveText('$1.25');
    await expect(summary.locator('span')).toHaveText('Unlimited data · 30 minutes · Works on this phone. Sign up to use it on all your devices.');
    await expect(summary.locator('p')).toHaveText('Starts when this bundle reaches the front of your bundle queue. Once activated, time runs continuously, including while disconnected.');
    await expect(page.getByRole('radio', { name: 'Card', exact: true })).toBeChecked();
    expect(requests.some(request => request.path === '/api/v2/bundles')).toBe(true);
    expect(requests.some(request => request.path.startsWith('/api/v2/payments/methods?'))).toBe(true);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  });

  test(`${platform} failed catalogue refresh shares recovery and retains an unmatched duration after retry`, async ({ page, configuredBaseURL }) => {
    let phase: 'initial' | 'failed' | 'recovered' = 'initial';
    const requests: NativeRequest[] = [];
    const short = { ...recoveryBundle, id: 'short-stay', validity_seconds: 259200 };
    const publishedTimed = { id: 'unlimited-30m-v1', allowance_type: 'time_only', byte_limit: null, validity_seconds: 432000, price_minor: 225, currency: 'USD' };
    await nativeBridge(page, request => {
      requests.push(request);
      const path = request.path.replace(/^\/api\/v2\//, '/api/');
      if (path === '/api/capabilities') return phase === 'initial' ? reply({ error: 'temporarily_unavailable' }, 503)
        : reply({ ...openCatalogueCapabilities, allowanceContractVersion: 2 });
      if (path === '/api/bundles') return phase === 'initial' ? reply({ products: [recoveryBundle, short] })
        : phase === 'failed' ? reply({ error: 'temporarily_unavailable' }, 503)
        : reply({ products: [{ ...recoveryBundle, allowance_type: 'metered' }, publishedTimed] });
      return availableCatalogueReply({ ...request, path });
    }, { platform });
    await page.goto(configuredBaseURL);
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
    const catalogue = page.getByRole('region', { name: 'Find your fit.', exact: true });
    const fixed = catalogue.getByRole('tab', { name: 'Fixed Bundles', exact: true });
    const unlimited = catalogue.getByRole('tab', { name: 'Unlimited Bundles', exact: true });
    const filters = catalogue.getByRole('group', { name: 'Bundle duration' });
    const sort = catalogue.getByRole('combobox', { name: 'Sort bundles' });
    await expect(catalogue.getByText('Showing 2 of 2 bundles', { exact: true })).toBeVisible();
    await sort.selectOption('validity-desc');
    await filters.getByRole('button', { name: 'Short stays', exact: true }).click();
    await unlimited.click();
    const toolbar = await catalogue.locator('.pf-catalogue-toolbar').elementHandle();
    phase = 'failed';
    await catalogue.getByRole('button', { name: 'Retry availability', exact: true }).click();
    const retry = catalogue.getByRole('button', { name: 'Retry bundles', exact: true });
    await expect(retry).toBeVisible();
    const originalRetry = await retry.elementHandle();
    await expect(catalogue.locator('.pf-bundle-card')).toHaveCount(0);
    await expect(catalogue.getByText('Coming soon', { exact: true })).toHaveCount(0);
    await expect(catalogue.getByText('Bundle information unavailable', { exact: true })).toBeVisible();
    await expect(sort).toBeDisabled();
    await expect(sort).toHaveValue('validity-desc');
    await expect(filters.getByRole('button', { name: 'Short stays', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await fixed.click();
    await expect(retry).toBeVisible();
    await expect(catalogue.locator('.pf-bundle-card')).toHaveCount(0);
    expect(await retry.evaluate((element, original) => element === original, originalRetry)).toBe(true);
    await unlimited.click();
    phase = 'recovered';
    await retry.click();
    await expect(catalogue.getByText('Showing 0 of 6 bundles', { exact: true })).toBeVisible();
    await expect(catalogue.getByRole('heading', { name: 'No bundles match this duration.', exact: true })).toBeVisible();
    await expect(unlimited).toHaveAttribute('aria-selected', 'true');
    await expect(filters.getByRole('button', { name: 'Short stays', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(sort).toBeEnabled();
    await expect(sort).toHaveValue('validity-desc');
    await catalogue.getByRole('button', { name: 'Show all bundles', exact: true }).click();
    const panel = catalogue.getByRole('tabpanel', { name: 'Unlimited Bundles', exact: true });
    await expect(panel.getByRole('heading')).toHaveText(['30 days', '7 days', '5 days', '1 day', '5 hours', '1 hour']);
    await expect(panel.getByRole('button', { name: 'Buy 5 days unlimited bundle', exact: true })).toBeEnabled();
    await expect(panel.getByText('Coming soon', { exact: true })).toHaveCount(5);
    expect(await catalogue.locator('.pf-catalogue-toolbar').evaluate((element, original) => element === original, toolbar)).toBe(true);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });
}

for (const told of [true, false]) test(`a bundle list that was lost comes back by itself ${told ? 'as soon as the phone is online again' : 'although the phone never says that it was offline'}`, async ({ page, configuredBaseURL }) => {
  await page.clock.install(); let down = true, reads = 0;
  await nativeBridge(page, request => { if (request.path !== '/api/bundles') return availableCatalogueReply(request); reads++; if (down) throw Error('offline'); return availableCatalogueReply(request); }, { platform: 'android' });
  await page.goto(configuredBaseURL); const retry = page.getByRole('button', { name: 'Retry bundles', exact: true });
  await expect(async () => { await page.clock.runFor(1_000); await expect(retry).toBeVisible({ timeout: 200 }); }).toPass({ timeout: 15_000 });
  const before = reads; await page.clock.runFor(21_000); await expect.poll(() => reads).toBe(before + 1); await expect(retry).toBeVisible();
  down = false; await (told ? page.evaluate(() => dispatchEvent(new Event('online'))) : page.clock.runFor(21_000));
  await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled(); await expect(retry).toHaveCount(0);
  const good = reads; await page.clock.runFor(60_000); expect(reads).toBe(good);
});

for (const failedPath of ['/api/capabilities', '/api/bundles']) {
  test(`mobile catalogue recovers initial ${failedPath} failure after account return`, async ({ page, configuredBaseURL }) => {
    let phase: 'launch' | 'account' | 'return' = 'launch';
    const requests: { phase: string; request: NativeRequest }[] = [];
    await nativeBridge(page, request => {
      requests.push({ phase, request });
      return phase === 'launch' && request.path === failedPath
        ? reply({ error: 'temporarily_unavailable' }, 503) : availableCatalogueReply(request);
    }, { platform: 'android' });
    await page.goto(configuredBaseURL);
    if (failedPath === '/api/bundles') await expect(page.getByRole('button', { name: 'Retry bundles', exact: true })).toBeVisible();
    else {
      await expect(page.locator('.pf-card-button')).not.toHaveText('Checking…');
      await expect(page.locator('.pf-card-button')).toBeDisabled();
    }

    // StrictMode may replay launch effects. The explicit phase keeps every
    // launch read failed until a separate account connection has recovered.
    phase = 'account';
    await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
    await expect(page.getByRole('navigation', { name: 'Account navigation' })).toBeVisible();
    await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
    phase = 'return';
    await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled();
    expect(requests.filter(record => record.phase === 'return').map(record => record.request.path)).toEqual(['/api/bundles']);
    expect(requests.every(record => record.request.method === 'GET')).toBe(true);
    expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  });
}

test('mobile catalogue offers a deliberate availability retry and stays disabled until both fresh reads settle', async ({ page, configuredBaseURL }) => {
  await page.clock.install();
  let phase: 'failed' | 'failed-retry' | 'recovered' = 'failed';
  const requests: { phase: string; request: NativeRequest }[] = [];
  const freshCapabilities = delayedCatalogueReply(), freshBundles = delayedCatalogueReply();
  await nativeBridge(page, request => {
    requests.push({ phase, request });
    if (phase === 'recovered' && request.path === '/api/capabilities') return freshCapabilities.promise;
    if (phase === 'recovered' && request.path === '/api/bundles') return freshBundles.promise;
    return request.path === '/api/capabilities' ? reply({ error: 'temporarily_unavailable' }, 503) : availableCatalogueReply(request);
  }, { platform: 'android' });
  await page.goto(configuredBaseURL);
  await expect(page.getByText('Purchase status unavailable', { exact: true })).toBeVisible();
  await expect(page.getByText('Purchases paused', { exact: true })).toHaveCount(0);
  await expect(page.locator('.pf-card-button')).toHaveText('Unavailable');
  await expect(page.locator('.pf-card-button')).toHaveAccessibleName('5 GB for 7 days purchase status unavailable');
  await expect(page.locator('.pf-card-button')).toBeDisabled();
  const failedReads = requests.filter(record => record.phase === 'failed');
  await page.clock.runFor(20_000);
  expect(requests.filter(record => record.phase === 'failed')).toEqual(failedReads);
  await expect(page.getByRole('button', { name: 'Retry availability', exact: true })).toBeVisible();

  phase = 'failed-retry';
  await page.getByRole('button', { name: 'Retry availability', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry availability', exact: true })).toBeVisible();
  await expect(page.locator('.pf-card-button')).toBeDisabled();
  // A lost answer is asked for again twice, quickly, before the button comes back.
  const retried = (path: string) => requests.filter(record => record.phase === 'failed-retry' && record.request.path === path).length;
  await expect.poll(() => [retried('/api/bundles'), retried('/api/capabilities')]).toEqual([1, 3]);
  await expect(page.getByRole('button', { name: 'Retry availability', exact: true })).toBeVisible();

  phase = 'recovered';
  await page.getByRole('button', { name: 'Retry availability', exact: true }).click();
  // The fresh capability response chooses the catalogue contract; a bundle
  // request cannot run while that negotiation is still pending.
  await expect.poll(() => requests.filter(record => record.phase === 'recovered').map(record => record.request.path)).toEqual(['/api/capabilities']);
  await expect(page.locator('.pf-card-button')).toHaveText('Checking…');
  await expect(page.locator('.pf-card-button')).toBeDisabled();
  freshCapabilities.resolve(reply(openCatalogueCapabilities));
  await expect.poll(() => requests.filter(record => record.phase === 'recovered').map(record => record.request.path)).toEqual(['/api/capabilities', '/api/bundles']);
  await expect(page.locator('.pf-card-button')).toHaveText('Checking…');
  await expect(page.locator('.pf-card-button')).toBeDisabled();
  freshBundles.resolve(reply({ products: [recoveryBundle] }));
  await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled();
  expect(requests.filter(record => record.phase === 'recovered').map(record => record.request.path)).toEqual(['/api/capabilities', '/api/bundles']);
  expect(requests.every(record => record.request.method === 'GET')).toBe(true);
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
});

for (const patch of [{ paymentCheckout: false }, { mobileCookies: false }, { nativeCustomerApiVersion: 2 }, { nativeCustomerApiVersion: undefined }]) {
  test(`mobile catalogue recovery keeps authoritative paused or unqualified service disabled ${JSON.stringify(patch)}`, async ({ page, configuredBaseURL }) => {
    let retry = false;
    const requests: NativeRequest[] = [];
    await nativeBridge(page, request => {
      requests.push(request);
      return request.path === '/api/capabilities'
        ? retry ? reply({ ...openCatalogueCapabilities, ...patch }) : reply({ error: 'temporarily_unavailable' }, 503)
        : availableCatalogueReply(request);
    }, { platform: 'android' });
    await page.goto(configuredBaseURL);
    await expect(page.getByRole('button', { name: 'Retry availability', exact: true })).toBeVisible();
    retry = true;
    await page.getByRole('button', { name: 'Retry availability', exact: true }).click();
    await expect(page.getByText('Purchases paused', { exact: true })).toBeVisible();
    await expect(page.getByText('Purchase status unavailable', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Retry availability', exact: true })).toHaveCount(0);
    await expect(page.locator('.pf-card-button')).toHaveText('Paused');
    await expect(page.locator('.pf-card-button')).toBeDisabled();
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  });
}

for (const platform of ['ios', 'android'] as const) {
  for (const initialStatus of ['pending', 'ready'] as const) {
    test(`${platform} rapid Bundles and Account navigation shares ${initialStatus} service readiness`, async ({ page, configuredBaseURL }) => {
      const requests: NativeRequest[] = [], cancelled: string[] = [];
      const initialCapabilities = delayedCatalogueReply();
      await nativeBridge(page, request => {
        requests.push(request);
        if (request.path === '/api/capabilities' && initialStatus === 'pending') return initialCapabilities.promise;
        return availableCatalogueReply(request);
      }, { platform, cancel: requestId => { cancelled.push(requestId); } });
      await page.goto(configuredBaseURL);
      if (initialStatus === 'ready') await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled();
      else {
        await expect(page.getByRole('status', { name: 'Loading bundle information' })).toBeVisible();
        await expect(page.locator('.pf-card-button')).toHaveCount(0);
        expect(requests.some(request => request.path === '/api/bundles')).toBe(false);
      }
      await expect.poll(() => requests.some(request => request.path === '/api/capabilities')).toBe(true);
      const publicReads = requests.filter(request => request.path === '/api/capabilities');
      const activeRequest = publicReads.at(-1)!.requestId;
      await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
      if (initialStatus === 'pending') {
        const loading = page.getByRole('status', { name: 'Loading bundle information' });
        const originalLoading = await loading.elementHandle();
        await page.getByRole('tab', { name: 'Unlimited Bundles', exact: true }).click();
        await expect(loading).toBeVisible();
        expect(await loading.evaluate((element, original) => element === original, originalLoading)).toBe(true);
        await expect(page.locator('.pf-bundle-card')).toHaveCount(0);
        await expect(page.getByText('Coming soon', { exact: true })).toHaveCount(0);
        await expect(page.getByText('Checking bundles…', { exact: true })).toBeVisible();
        await expect(page.getByRole('combobox', { name: 'Sort bundles' })).toBeDisabled();
      }
      await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
      await expect(page.getByRole('navigation', { name: 'Account navigation' })).toBeVisible();
      if (initialStatus === 'pending') {
        await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
        await expect(page.locator('section[aria-labelledby="pending-customer-heading"]')).toHaveAttribute('aria-busy', 'true');
        expect(cancelled).not.toContain(activeRequest);
        expect(requests.some(request => !['/api/capabilities', '/api/bundles'].includes(request.path))).toBe(false);
        initialCapabilities.resolve(reply(openCatalogueCapabilities));
      }
      await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
      await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
      expect(requests.filter(request => request.path === '/api/capabilities')).toHaveLength(publicReads.length);

      await page.evaluate(() => {
        (window as any).repeatedServiceCheck = false;
        new MutationObserver(() => {
          if (document.getElementById('pending-customer-heading')) (window as any).repeatedServiceCheck = true;
        }).observe(document.body, { subtree: true, childList: true, characterData: true });
      });
      for (let visit = 0; visit < 10; visit++) {
        await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'History', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Your activity', exact: true })).toBeVisible();
        await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
        await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
      }
      await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => (window as any).repeatedServiceCheck)).toBe(false);
      expect(requests.filter(request => request.path === '/api/capabilities')).toHaveLength(publicReads.length);
      expect(requests.filter(request => request.path === '/api/session').length).toBeGreaterThanOrEqual(4);
      expect(requests.every(request => request.method === 'GET')).toBe(true);
      expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
    });
  }
}

for (const outcome of ['paused', 'unqualified', 'unavailable'] as const) {
  test(`expired mobile service readiness fails closed when the next check is ${outcome}`, async ({ page, configuredBaseURL }) => {
    const startedAt = Date.now(); await page.clock.setFixedTime(startedAt);
    let refreshing = false;
    const requests: NativeRequest[] = [], freshCapabilities = delayedCatalogueReply();
    await nativeBridge(page, request => {
      requests.push(request);
      if (refreshing && request.path === '/api/capabilities') return freshCapabilities.promise;
      return availableCatalogueReply(request);
    });
    await page.goto(configuredBaseURL);
    await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled();
    refreshing = true; await page.clock.setFixedTime(startedAt + 16000);
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
    await expect(page.locator('section[aria-labelledby="pending-customer-heading"]')).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Account navigation' })).toBeVisible();
    expect(requests.some(request => request.path === '/api/session')).toBe(false);
    await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
    await expect(page.locator('.pf-card-button')).toBeDisabled();
    freshCapabilities.resolve(outcome === 'unavailable' ? reply({ error: 'temporarily_unavailable' }, 503)
      : reply({ ...openCatalogueCapabilities, ...(outcome === 'paused' ? { paymentCheckout: false } : { mobileCookies: false }) }));
    await expect(page.getByText(outcome === 'unavailable' ? 'Purchase status unavailable' : 'Purchases paused', { exact: true })).toBeVisible();
    await expect(page.locator('.pf-card-button')).toBeDisabled();
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });
}

test('a superseded public check cannot restore availability after a foreground recheck disables the app', async ({ page, configuredBaseURL }) => {
  let phase: 'launch' | 'foreground' = 'launch';
  const oldCapabilities = delayedCatalogueReply(), currentCapabilities = delayedCatalogueReply();
  const requests: NativeRequest[] = [];
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path === '/api/capabilities') return phase === 'launch' ? oldCapabilities.promise : currentCapabilities.promise;
    return availableCatalogueReply(request);
  });
  await page.goto(configuredBaseURL);
  await expect(page.getByRole('status', { name: 'Loading bundle information' })).toBeVisible();
  await expect(page.locator('.pf-card-button')).toHaveCount(0);
  expect(requests.some(request => request.path === '/api/bundles')).toBe(false);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  phase = 'foreground';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  currentCapabilities.resolve(reply({ ...openCatalogueCapabilities, mobileCookies: false }));
  await expect(page.getByText('Your account cannot be opened in this app yet', { exact: false })).toBeVisible();
  oldCapabilities.resolve(reply(openCatalogueCapabilities));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.getByText('Your account cannot be opened in this app yet', { exact: false })).toBeVisible();
  expect(requests.some(request => request.path === '/api/session')).toBe(false);
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
  await expect(page.getByText('Purchases paused', { exact: true })).toBeVisible();
  await expect(page.locator('.pf-card-button')).toBeDisabled();
});

test('a customer whose sign-in has run out is led to sign-in, not to a new account', async ({ page, configuredBaseURL }) => {
  await nativeBridge(page, request => request.path === '/api/session' ? reply({ error: 'onesa_sign_in_required' }, 401) : availableCatalogueReply(request));
  await page.goto(configuredBaseURL);
  expect(await page.evaluate(() => localStorage.getItem('pasofi.accountKnown'))).toBeNull();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('main').getByRole('button', { name: 'Sign up or sign in', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('pasofi.accountKnown'))).toBe('1');
});

test('rapid Account reentry cannot display a late response from an earlier customer session', async ({ page, configuredBaseURL }) => {
  let phase: 'old' | 'signed-out' = 'old';
  const oldSession = delayedCatalogueReply(), requests: NativeRequest[] = [];
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path === '/api/session') return phase === 'old' ? oldSession.promise : reply({ error: 'not_authenticated' }, 401);
    return availableCatalogueReply(request);
  });
  await page.goto(configuredBaseURL);
  await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled();
  const serviceReads = requests.filter(request => request.path === '/api/capabilities').length;
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByText('Checking your account…', { exact: true })).toBeVisible();
  await expect.poll(() => requests.some(request => request.path === '/api/session')).toBe(true);
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
  phase = 'signed-out';
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
  const previousEmail = 'previous.customer@example.test';
  oldSession.resolve(reply({ customerId, guest: false, email: previousEmail }));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
  await expect(page.locator('.customer-profile-card')).toHaveCount(0);
  await expect(page.getByText(previousEmail, { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeVisible();
  expect(requests.filter(request => request.path === '/api/capabilities')).toHaveLength(serviceReads);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
});

for (const boundary of ['signed_out', 'recovered', 'online'] as const) {
  test(`mobile public readiness is invalidated by ${boundary} while Account is closed`, async ({ page, configuredBaseURL }) => {
    let changed = false;
    const refreshed = delayedCatalogueReply(), requests: NativeRequest[] = [];
    await nativeBridge(page, request => {
      requests.push(request);
      if (changed && request.path === '/api/capabilities') return refreshed.promise;
      return availableCatalogueReply(request);
    });
    await page.goto(configuredBaseURL);
    await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled();
    const initialReads = requests.filter(request => request.path === '/api/capabilities').length;
    changed = true;
    await page.evaluate(boundary => {
      if (boundary === 'online') window.dispatchEvent(new Event('online'));
      else { const channel = new BroadcastChannel('pamofi.session'); channel.postMessage(boundary); channel.close(); }
    }, boundary);
    await expect(page.locator('.pf-card-button')).toBeDisabled();
    await expect.poll(() => requests.filter(request => request.path === '/api/capabilities').length).toBe(initialReads + 1);
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
    await expect(page.locator('section[aria-labelledby="pending-customer-heading"]')).toBeVisible();
    expect(requests.some(request => request.path === '/api/session')).toBe(false);
    refreshed.resolve(reply({ ...openCatalogueCapabilities, nativeCustomerApiVersion: 2 }));
    await expect(page.getByText('Your account cannot be opened in this app yet', { exact: false })).toBeVisible();
    expect(requests.filter(request => request.path === '/api/capabilities')).toHaveLength(initialReads + 1);
    expect(requests.some(request => request.path === '/api/session')).toBe(false);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });
}

for (const [code, fault] of [['native_session_storage_unavailable', 'PasoFi could not use the storage on this phone. Close and reopen PasoFi, then try again.'], ['native_session_storage_locked', 'PasoFi could not use the storage on this phone. Unlock your phone, then try again.']] as const) {
  test(`a sign-in code that this phone could not keep asks for a fresh one (${code})`, async ({ page, configuredBaseURL }) => {
    await nativeBridge(page, request => request.path === '/api/capabilities' ? reply(capabilities) : reply({ error: 'not_authenticated' }, 401), { platform: 'android', handoffPending: true });
    await page.goto(configuredBaseURL);
    const entered = page.getByLabel('One-time sign-in code', { exact: true });
    await entered.fill('SYNTHETIC-SIGN-IN-CODE'); await page.getByRole('checkbox', { name: /my own PasoFi account/ }).check();
    // The service accepts the code. Only this phone fails, after the answer.
    await page.evaluate(code => {
      const runtime = window as any, native = runtime.Capacitor.nativePromise;
      runtime.Capacitor.nativePromise = async (plugin: string, method: string, input: Record<string, any>) => {
        if (method === 'request' && input.path === '/api/handoff/redeem') throw Object.assign(new Error('native'), { code });
        return native(plugin, method, input);
      };
    }, code);
    await page.getByRole('button', { name: 'Confirm sign-in', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText(`${fault} Create a new sign-in code on your other device first.`);
    await expect(entered).toHaveValue('');
  });
}
for (const event of ['visibilitychange', 'online'] as const) {
  test(`a sign-in code being entered survives ${event} and the service is checked before the next account entry`, async ({ page, configuredBaseURL }) => {
    let returned = false;
    const refreshed = delayedCatalogueReply(), requests: NativeRequest[] = [];
    await nativeBridge(page, request => {
      requests.push(request);
      if (returned && request.path === '/api/capabilities') return refreshed.promise;
      return availableCatalogueReply(request);
    });
    await page.goto(configuredBaseURL);
    await expect(page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true })).toBeEnabled();
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
    await expect(page.locator('.customer-session-notice')).toBeVisible();
    await page.evaluate(() => (window as any).__returnToHandoff());
    const code = page.getByLabel('One-time sign-in code', { exact: true }), own = page.getByRole('checkbox', { name: /my own PasoFi account/ });
    await code.fill('SYNTHETIC-SIGN-IN-CODE'); await own.check();
    const serviceReads = requests.filter(request => request.path === '/api/capabilities').length;
    returned = true;
    await page.evaluate(event => (event === 'online' ? window : document).dispatchEvent(new Event(event)), event);
    await expect(code).toHaveValue('SYNTHETIC-SIGN-IN-CODE');
    await expect(own).toBeChecked();
    await expect(page.locator('section[aria-labelledby="pending-customer-heading"]')).toHaveCount(0);
    expect(requests.filter(request => request.path === '/api/capabilities')).toHaveLength(serviceReads);
    await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
    await expect.poll(() => requests.filter(request => request.path === '/api/capabilities').length).toBe(serviceReads + 1);
    await expect(page.locator('.pf-card-button')).toBeDisabled();
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
    await expect(page.locator('section[aria-labelledby="pending-customer-heading"]')).toBeVisible();
    refreshed.resolve(reply({ ...openCatalogueCapabilities, mobileCookies: false }));
    await expect(page.getByText('Your account cannot be opened in this app yet', { exact: false })).toBeVisible();
    expect(requests.filter(request => request.path === '/api/capabilities')).toHaveLength(serviceReads + 1);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });
}

for (const platform of ['ios', 'android'] as const) {
  test(`${platform} disabled shortcuts link to their matching web screens`, async ({ page, configuredBaseURL }) => {
    const calls = await nativeBridge(page, request => request.path === '/api/bundles'
      ? reply({ products: [], candidate: false })
      : reply({ ...capabilities, mobileCookies: false }), { platform });
    await page.goto(configuredBaseURL);
    await afterLaunchReads(calls, callPath);

    for (const [title, action, path] of [
      ['Redeem voucher', 'Redeem voucher on the web', '#voucher'],
      ['Check usage', 'Check usage on the web', '#usage'],
    ]) {
      await page.getByRole('button', { name: title, exact: true }).click();
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'This feature is currently unavailable in the app.' })).toBeVisible();
      await expect(page.getByRole('link', { name: action, exact: true })).toHaveAttribute('href', `https://pasofi.mobile.onesa.eu/${path}`);
      await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
      await page.getByRole('banner').getByRole('button', { name: 'PasoFi home', exact: true }).click();
      await expect.poll(() => calls.filter(call => call.method === 'request' && call.options.path === '/api/bundles').length).toBe(['Redeem voucher', 'Check usage'].indexOf(title) + 1);
    }

    const reads = calls.filter(call => call.method === 'request');
    expect(reads.every(call => call.options.method === 'GET' && ['/api/capabilities', '/api/bundles'].includes(String(call.options.path)))).toBe(true);
    expect(reads.filter(call => call.options.path === '/api/capabilities')).toHaveLength(0);
    expect(reads.filter(call => call.options.path === '/api/bundles')).toHaveLength(2);
    expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  });
}

test('unresponsive native capabilities request returns to offline preview without exposing account mutations', async ({ page, configuredBaseURL }) => {
  const calls = await nativeBridge(page, request => request.path === '/api/capabilities'
    ? new Promise<NativeReply>(() => {})
    : reply({ error: 'not_authenticated' }, 401));
  await page.goto(configuredBaseURL);
  await expect.poll(() => calls.some(call => callPath(call) === '/api/capabilities')).toBe(true);
  const serviceReads = calls.filter(call => callPath(call) === '/api/capabilities').length;
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await expect(page.locator('section[aria-labelledby="pending-customer-heading"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible({ timeout: 16000 });
  await expect(page.getByRole('navigation', { name: 'Account navigation' })).toBeVisible();
  await expect(page.getByRole('banner').getByRole('button', { name: 'PasoFi home', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Redeem a voucher' })).toHaveCount(0);
  // The check repeats a read that got no answer, but opening the account starts no second check.
  expect(calls.filter(call => callPath(call) === '/api/capabilities').length - serviceReads).toBeLessThanOrEqual(1);
  expect(calls.filter(call => call.method === 'request').every(call => call.options.method === 'GET' && ['/api/capabilities', '/api/bundles'].includes(String(call.options.path)))).toBe(true);
  await page.getByRole('banner').getByRole('button', { name: 'PasoFi home', exact: true }).click();
  await expect(page.getByRole('button', { name: 'My PasoFi', exact: true })).toBeVisible();
});
for (const platform of ['ios', 'android'] as const) {
  test(`${platform} account creation keeps retry custody native while customer mutations preserve their idempotency keys`, async ({ page, configuredBaseURL }) => {
    const requests: NativeRequest[] = []; let hasSession = false;
    await nativeBridge(page, request => {
      requests.push(request);
      if (request.path === '/api/session') {
        if (request.method === 'POST') { hasSession = true; return reply({ customerId }, 201); }
        return hasSession ? reply({ customerId }) : reply({ error: 'not_authenticated' }, 401);
      }
      if (request.path === '/api/orders') return reply({ order: { id: orderId } }, 201);
      throw Error('Unexpected request');
    }, { platform });
    await page.goto(configuredBaseURL);
    const result = await page.evaluate(async () => {
      const sessionPath = '/src/session.ts', apiPath = '/src/api.ts';
      const { ensureSession } = await import(sessionPath), { api } = await import(apiPath);
      const identities = await Promise.all([ensureSession(), ensureSession()]);
      const key = crypto.randomUUID();
      const order = await api('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ bundleId: 'flex' }) });
      return { identities, key, order, creationRetry: sessionStorage.getItem('pamofi.sessionCreationRetry'), local: JSON.stringify(localStorage), fetches: (window as any).browserApiFetches };
    });
    expect(result.identities).toEqual([customerId, customerId]); expect(result.order).toEqual({ order: { id: orderId } });
    expect(result.creationRetry).toBeNull(); expect(result.local).toBe('{}'); expect(result.fetches).toBe(0);
    expect(requests.filter(request => request.path === '/api/session').map(request => request.method)).toEqual(['GET', 'POST', 'GET']);
    const creation = requests.find(request => request.path === '/api/session' && request.method === 'POST')!;
    expect(creation).not.toHaveProperty('idempotencyKey');
    const order = requests.find(request => request.path === '/api/orders')!;
    expect(order.idempotencyKey).toBe(result.key); expect(JSON.parse(order.data!)).toEqual({ bundleId: 'flex' });
    for (const request of requests) {
      expect(request.requestId).toMatch(uuid); expect(request.responseType).toBe('json');
      expect(Object.keys(request).every(key => ['requestId', 'path', 'method', 'data', 'idempotencyKey', 'responseType'].includes(key))).toBe(true);
    }
  });
}

test('an ambiguous native account-creation failure retries through private native custody without minting a JS retry secret', async ({ page, configuredBaseURL }) => {
  const requests: NativeRequest[] = []; let creations = 0, hasSession = false;
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path !== '/api/session') throw Error('Unexpected request');
    if (request.method === 'POST') { creations++; if (creations === 1) throw Error('Synthetic lost response'); hasSession = true; return reply({ customerId }, 201); }
    return hasSession ? reply({ customerId }) : reply({ error: 'not_authenticated' }, 401);
  });
  await page.goto(configuredBaseURL);
  expect(await page.evaluate(async () => { const path = '/src/session.ts', { ensureSession } = await import(path); try { await ensureSession(); return false; } catch { return true; } })).toBe(true);
  // A restarted WebView has no JS retry credential to recover or accidentally replace.
  await page.reload();
  expect(await page.evaluate(async () => { const path = '/src/session.ts', { ensureSession } = await import(path); return ensureSession(); })).toBe(customerId);
  expect(creations).toBe(2);
  for (const request of requests.filter(request => request.method === 'POST')) expect(request).not.toHaveProperty('idempotencyKey');
  expect(await page.evaluate(() => sessionStorage.getItem('pamofi.sessionCreationRetry'))).toBeNull();
});

for (const code of ['session_changed', 'logout_pending']) {
  test(`native ${code} session read cannot create a replacement account`, async ({ page, configuredBaseURL }) => {
    const requests: NativeRequest[] = [];
    await nativeBridge(page, request => { requests.push(request); return { nativeFailure: { code } }; });
    await page.goto(configuredBaseURL); await afterLaunchReads(requests, requestPath);
    const result = await page.evaluate(async () => {
      const path = '/src/session.ts', { ensureSession } = await import(path);
      try { await ensureSession(); return { accepted: true }; } catch (error) { return { accepted: false, code: (error as { code?: string }).code }; }
    });
    expect(result).toEqual({ accepted: false, code });
    expect(requests.map(request => `${request.method} ${request.path}`)).toEqual(['GET /api/session']);
    expect(await page.evaluate(() => sessionStorage.getItem('pamofi.sessionCreationRetry'))).toBeNull();
  });
}

test('native OS failures expose only fixed error codes and reject JS attempts to supply authority headers', async ({ page, configuredBaseURL }) => {
  const requests: NativeRequest[] = [];
  await nativeBridge(page, request => { requests.push(request); return { nativeFailure: { code: 'untrusted_os_code', message: 'https://private.invalid/?cookie=SYNTHETIC_PRIVATE_MATERIAL' } }; });
  await page.goto(configuredBaseURL); await afterLaunchReads(requests, requestPath);
  const result = await page.evaluate(async () => {
    const path = '/src/api.ts', { api } = await import(path), failures = [];
    for (const headers of [{ Cookie: '__Host-pamofi_session=synthetic' }, { Origin: 'https://evil.test' }, { Authorization: 'Bearer synthetic' },
      { 'X-PasoFi-Native-Customer': '1' }, { 'X-Pamofi-Client-Ip': '192.0.2.1' }]) {
      try { await api('/api/session', { headers }); failures.push('accepted'); } catch (error) { failures.push((error as { code?: string }).code); }
    }
    let nativeFailure;
    try { await api('/api/session'); } catch (error) { nativeFailure = { code: (error as { code?: string }).code, message: (error as Error).message }; }
    return { failures, nativeFailure };
  });
  expect(result.failures).toEqual(Array(5).fill('native_request_rejected'));
  // Private native details stay out of the answer; the screens only learn that nothing came back.
  expect(result.nativeFailure).toEqual({ code: 'no_connection', message: 'no_connection' });
  expect(requests).toHaveLength(1);
});

test('native refuses an old response ID before releasing its private data to the caller', async ({ page, configuredBaseURL }) => {
  await nativeBridge(page, () => ({ ...reply({ customerId }), requestId: orderId }));
  await page.goto(configuredBaseURL);
  const result = await page.evaluate(async () => {
    const path = '/src/api.ts', { api } = await import(path);
    try { return { accepted: true, data: await api('/api/session') }; }
    catch (error) { return { accepted: false, code: (error as { code?: string }).code }; }
  });
  expect(result).toEqual({ accepted: false, code: 'native_response_rejected' });
});

test('native API preserves rate-limit errors and exact invoice PDF bytes without returning headers or browser cookies', async ({ page, configuredBaseURL }) => {
  const pdf = '%PDF-1.4\nsynthetic invoice\n%%EOF';
  const requests: NativeRequest[] = [];
  await nativeBridge(page, request => {
    requests.push(request);
    if (request.path === '/api/session') return { ...reply({ error: 'rate_limited' }, 429), retryAfterMs: 20_000 };
    if (request.path === `/api/customer/invoices/${orderId}/pdf`) return { status: 200, data: Buffer.from(pdf).toString('base64'), contentType: 'application/pdf' };
    throw Error('Unexpected request');
  });
  await page.goto(configuredBaseURL);
  const result = await page.evaluate(async ({ orderId }) => {
    const path = '/src/api.ts', { api, apiPdf } = await import(path);
    let failure;
    try { await api('/api/session'); } catch (error) { const value = error as { status: number; code: string; retryAfterMs?: number }; failure = { status: value.status, code: value.code, retryAfterMs: value.retryAfterMs }; }
    const invoice = await apiPdf(`/api/customer/invoices/${orderId}/pdf`);
    return { failure, text: await invoice.text(), type: invoice.type, cookie: document.cookie, fetches: (window as any).browserApiFetches };
  }, { orderId });
  expect(result.failure).toEqual({ status: 429, code: 'rate_limited', retryAfterMs: 20_000 });
  expect(result.text).toBe(pdf); expect(result.type).toBe('application/pdf'); expect(result.cookie).toBe(''); expect(result.fetches).toBe(0);
  const invoiceRequests = requests.filter(request => request.path === `/api/customer/invoices/${orderId}/pdf`);
  expect(invoiceRequests).toHaveLength(1);
  expect(invoiceRequests[0]).toMatchObject({ method: 'GET', responseType: 'pdf' });
});

test('native invoice decoding rejects disguised or excessive PDF data', async ({ page, configuredBaseURL }) => {
  let attempt = 0;
  await nativeBridge(page, () => {
    const body = attempt++ === 0 ? '<html>not a PDF</html>' : '%PDF-' + 'x'.repeat(2 * 1024 * 1024);
    return { status: 200, data: Buffer.from(body).toString('base64'), contentType: 'application/pdf' };
  });
  await page.goto(configuredBaseURL);
  const result = await page.evaluate(async ({ orderId }) => {
    const path = '/src/api.ts', { apiPdf } = await import(path), accepted = [];
    for (let i = 0; i < 2; i++) { try { await apiPdf(`/api/customer/invoices/${orderId}/pdf`); accepted.push(true); } catch { accepted.push(false); } }
    return accepted;
  }, { orderId });
  expect(result).toEqual([false, false]);
});

test('aborting an active native request cancels its exact request ID and cannot return a late private response', async ({ page, configuredBaseURL }) => {
  let pending: { requestId: string; resolve: (value: NativeReply) => void } | undefined;
  const calls = await nativeBridge(page, request => request.path === '/api/session'
    ? new Promise<NativeReply>(resolve => { pending = { requestId: request.requestId, resolve }; })
    : availableCatalogueReply(request));
  await page.goto(configuredBaseURL); await afterLaunchReads(calls, callPath); pending = undefined;
  await page.evaluate(async () => {
    const path = '/src/api.ts', { api } = await import(path), runtime = window as any;
    runtime.nativeAbort = new AbortController();
    runtime.nativePending = api('/api/session', { signal: runtime.nativeAbort.signal }).then((data: unknown) => ({ accepted: true, data }), () => ({ accepted: false }));
  });
  await expect.poll(() => pending?.requestId).toMatch(uuid);
  await page.evaluate(() => (window as any).nativeAbort.abort());
  await expect.poll(() => calls.filter(call => call.method === 'cancel').length).toBe(1);
  expect(calls.find(call => call.method === 'cancel')?.options.requestId).toBe(pending!.requestId);
  pending!.resolve(reply({ customerId }));
  expect(await page.evaluate(() => (window as any).nativePending)).toEqual({ accepted: false });
});


test('Android cold-start return survives a missed notification and is acknowledged after navigation', async ({ page, configuredBaseURL }) => {
  await nativeBridge(page, request => request.path === '/api/capabilities' ? reply(capabilities)
    : reply({ error: 'not_authenticated' }, 401), { platform: 'android', handoffPending: true });
  await page.goto(configuredBaseURL);
  await expect(page.getByRole('heading', { name: 'Enter a sign-in code' })).toBeVisible({ timeout: 5000 });
  await expect.poll(() => page.evaluate(() => (window as any).__pendingHandoffReturn())).toBeNull();
  await page.locator('.mobile-header').getByRole('button', { name: 'PasoFi home', exact: true }).click();
  await expect(page.getByRole('button', { name: 'My PasoFi', exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).__returnToHandoff());
  await expect(page.getByRole('heading', { name: 'Enter a sign-in code' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__pendingHandoffReturn())).toBeNull();
});


test('unavailable native capabilities keep the read-only fallback and do not imply a completed mutation', async ({ page, configuredBaseURL }) => {
  const calls = await nativeBridge(page, () => reply({ error: 'unavailable' }, 503));
  await page.goto(configuredBaseURL); await afterLaunchReads(calls, callPath);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await expect(page.getByText('PasoFi could not be reached.', { exact: false })).toBeVisible();
  await expect(page.getByText('A request may still have completed', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Start a new customer account' })).toHaveCount(0);
  expect(calls.filter(call => call.method === 'request').every(call => call.options.method === 'GET' && call.options.path === '/api/capabilities')).toBe(true);
  await page.locator('.mobile-header').getByRole('button', { name: 'PasoFi home', exact: true }).click();
  await expect(page.getByRole('button', { name: 'My PasoFi', exact: true })).toBeVisible();
});

for (const platform of ['ios', 'android'] as const) {
  test(`${platform} preserves timed usage, guest sign-in and disconnect across an explicit allowance upgrade refusal`, async ({ page, configuredBaseURL }) => {
    const requests: NativeRequest[] = [];
    const grantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', entitlementId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', nasId = '11111111-1111-4111-8111-111111111111';
    const product = { id: 'unlimited-1h-v1', allowance_type: 'time_only', byte_limit: null, price_minor: 75, currency: 'USD', validity_seconds: 3600 };
    let refuse = false;
    await page.clock.install();
    await nativeBridge(page, request => {
      requests.push(request);
      const path = new URL(request.path, apiOrigin).pathname;
      const asOf = new Date().toISOString(), activatedAt = new Date(Date.now() - 60_000).toISOString(), expiresAt = new Date(Date.now() + 3540_000).toISOString();
      if (path === '/api/capabilities') return reply({ ...capabilities, allowanceContractVersion: 2, networkAccess: true, invoices: true });
      if (path === '/api/v2/bundles') return reply({ products: [{ ...recoveryBundle, allowance_type: 'metered' }, product] });
      if (path === '/api/session') return reply({ customerId, guest: true });
      if (path === '/api/v2/access') return reply({ customerId, entitlements: [{ ...product, id: entitlementId, bundle_id: product.id, consumed_bytes: '250000000', activated_at: activatedAt, revoked_at: null, start_by: expiresAt }], hasMore: false, nextOffset: null });
      if (path === '/api/v2/usage') {
        if (refuse) return reply({ error: 'upgrade_required' }, 426);
        return reply({ ...usageSnapshot('0', { allowanceBytes: '0' }), contractVersion: 2, hasUsableAllowance: true,
          lifetimeAccountedBytes: '250000000', lastAccountingAt: asOf, connectivity: 'recent_accounting',
          timeOnly: { active: [{ id: entitlementId, bundleId: product.id, validitySeconds: 3600, purchasedAt: activatedAt, startBy: expiresAt, activatedAt, expiresAt, consumedBytes: '250000000' }], queued: [] },
          session: { grantId, entitlementId, siteId, nasId, state: 'active', issuedAt: activatedAt, deadline: expiresAt, lastAccountingAt: asOf, allowanceType: 'time_only', reservedBytes: null, reservationOutstandingBytes: null, chargedBytes: '250000000', disconnectRequested: false, accountingAnomaly: false, accountingStale: false, connected: true },
          entitlementUpdates: [{ id: entitlementId, allowance_type: 'time_only', consumed_bytes: '250000000', activated_at: activatedAt, revoked_at: null, start_by: expiresAt, expires_at: expiresAt }] });
      }
      if (path === '/api/network/sites') return reply({ accessPoints: [] });
      if (path === '/api/network/session') return reply({ customerId, session: { id: grantId, state: 'active', disconnectRequested: false } });
      if (path === '/api/network/disconnect') return reply({ requested: true });
      if (path === '/api/recovery/status') return reply({ configured: false });
      return headerJourneyReply(request);
    }, { platform });
    await page.goto(configuredBaseURL);
    await page.getByRole('button', { name: 'Check usage', exact: true }).click();
    await expect(page.getByTestId('usage-remaining')).toHaveText('Unlimited data');
    await expect(page.getByText('0.250 GB recorded usage · no data cap', { exact: true })).toBeVisible();
    await expect(page.getByRole('progressbar', { name: 'Data allowance used' })).toHaveCount(0);
    refuse = true; await page.clock.runFor(5_000);
    await expect(page.getByRole('heading', { name: 'Update PasoFi to continue' })).toBeVisible();
    const stoppedAt = requests.filter(request => request.path.startsWith('/api/v2/usage')).length;
    await page.clock.runFor(20_000); await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.clock.runFor(5_000);
    expect(requests.filter(request => request.path.startsWith('/api/v2/usage'))).toHaveLength(stoppedAt);
    await expect(page.getByRole('button', { name: 'Refresh data balance' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Disconnect current session', exact: true }).click();
    await expect(page.getByText('Disconnect requested. Check again for confirmed final status.')).toBeVisible();
    const disconnect = requests.filter(request => request.path === '/api/network/disconnect');
    expect(disconnect).toHaveLength(1); expect(JSON.parse(disconnect[0].data!)).toEqual({ grantId });
    await expect(page.getByText('Paid invoices', { exact: false })).toHaveCount(0);
    await page.getByRole('button', { name: 'Open Account', exact: true }).click();
    await expect(page.locator('.customer-profile-card')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Sign up or sign in', exact: true }).getByRole('button', { name: 'Sign up or sign in', exact: true })).toBeEnabled();
    expect(requests.some(request => request.path.startsWith('/api/customer/invoices'))).toBe(false);
    expect(requests.some(request => /^\/api\/(access|usage|network\/credentials)(\?|$)/.test(request.path))).toBe(false);
    expect(requests.some(request => request.path.endsWith('/network/credentials'))).toBe(false);
    expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  });
}

test('sign-up opens PasoFi\'s own login on its create-account screen', async ({ page, configuredBaseURL }) => {
  const issuer = 'https://id.pasofi.test/', client = 'PasoFiCustomerApp0000000000001';
  const registrations = { issuer, audience: 'https://api.pasofi.test', ios: client, android: client, connection: 'pasofi-customers', renewal: true };
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-allow-headers': '*', 'cache-control': 'no-store' };
  await page.route(issuer + '**', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    expect(new URL(route.request().url()).pathname).toBe('/.well-known/openid-configuration');
    return route.fulfill({ headers, json: { issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'token', jwks_uri: issuer + 'keys',
      response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] } });
  });
  const opened: URL[] = [];
  await nativeBridge(page, request => {
    if (request.path === '/api/capabilities') return reply(capabilities);
    if (request.path === '/api/onesa/availability') return reply({ origin: apiOrigin, handoff: true, native: registrations });
    if (request.path === '/api/session') return reply({ error: 'not_authenticated' }, 401);
    return availableCatalogueReply(request);
  }, { platform: 'ios', authenticate: async value => { opened.push(new URL(value)); return { cancelled: true }; } });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  const screen = page.locator('section[aria-labelledby="onesa-app-heading"]');
  await expect(screen.getByRole('heading', { name: 'Create your PasoFi account', exact: true })).toBeVisible();
  await expect(screen).not.toContainText('Onesa');
  // The create-account page opened with the choice itself. This screen stays for trying again.
  await expect.poll(() => opened.length).toBe(1);
  await expect(screen.getByRole('status')).toHaveText('Sign-up cancelled.');
  await screen.getByRole('button', { name: 'Sign up', exact: true }).click();
  await expect.poll(() => opened.length).toBe(2);
  expect(opened[1].searchParams.get('screen_hint')).toBe('signup');
  await expect(screen.getByRole('status')).toHaveText('Sign-up cancelled.');
  const created = opened[0].searchParams;
  expect(opened[0].origin + opened[0].pathname).toBe(issuer + 'authorize');
  expect(created.get('client_id')).toBe(client);
  expect(created.get('connection')).toBe('pasofi-customers');
  expect(created.get('screen_hint')).toBe('signup');
  expect(created.get('prompt')).toBe('login');
  expect(created.get('acr_values')).toBe('urn:onesa:authentication:pasofi-customer');
  // An existing customer switches to sign-in on the same screen.
  await screen.getByRole('button', { name: 'Sign in', exact: true }).first().click();
  await expect(screen.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await screen.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.poll(() => opened.length).toBe(3);
  expect(opened[2].searchParams.get('screen_hint')).toBeNull();
  expect(opened[2].searchParams.get('connection')).toBe('pasofi-customers');
});

for (const platform of ['ios', 'android'] as const) test(`${platform} member with a PasoFi login deletes their account in the app`, async ({ page, configuredBaseURL }) => {
  let established = true, closeStatus = 503;
  const closeRequests: unknown[] = [], signOuts: string[] = [];
  await nativeBridge(page, request => {
    if (request.path === '/api/capabilities') return reply(capabilities);
    if (request.path === '/api/onesa/availability') return reply({ origin: apiOrigin, handoff: true });
    if (request.path === '/api/session') {
      if (request.method === 'DELETE') { signOuts.push(request.method); established = false; return reply(null, 204); }
      return established ? reply({ customerId, guest: false, email: 'member@example.test' }) : reply({ error: 'not_authenticated' }, 401);
    }
    if (request.path === '/api/recovery/status') return established ? reply({ authentication: 'onesa', configured: false, closure: 'in-app' }) : reply({ error: 'not_authenticated' }, 401);
    if (request.path === '/api/access' && established) return reply({ customerId, entitlements: [], hasMore: false, nextOffset: null });
    if (request.path.startsWith('/api/usage?view=activity') && established) return reply(accountActivity(customerId));
    if (request.path === '/api/onesa/close-account') {
      expect(request.method).toBe('POST');
      closeRequests.push(JSON.parse(request.data!));
      return closeStatus === 200 ? reply({ closed: true, loginRemoved: true }) : reply({ error: 'closure_unavailable' }, closeStatus);
    }
    if (request.path === '/api/usage' && established) return reply(usageSnapshot('0', { customerId, allowanceBytes: '0' }));
    return availableCatalogueReply(request);
  }, { platform });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  const deletion = page.getByRole('region', { name: 'Delete your account' });
  await expect(deletion).not.toContainText('Onesa');
  await deletion.getByRole('button', { name: 'Delete account…', exact: true }).click();
  await deletion.getByRole('button', { name: 'Delete my account', exact: true }).click();
  await expect(deletion.getByRole('alert')).toHaveText('Your account could not be deleted right now. Nothing was changed. Check your connection and try again.');
  expect(signOuts).toEqual([]);
  closeStatus = 200;
  await deletion.getByRole('button', { name: 'Delete my account', exact: true }).click();
  await expect(page.getByText('Your PasoFi account has been deleted and you are signed out.', { exact: false })).toBeVisible();
  expect(closeRequests).toEqual([{ confirm: 'delete-account' }, { confirm: 'delete-account' }]);
  expect(signOuts).toEqual(['DELETE']);
  await expect(page.getByRole('region', { name: 'Delete your account' })).toHaveCount(0);
  // With the account gone, the account button opens sign-up again.
  expect(await page.evaluate(() => localStorage.getItem('pasofi.accountKnown'))).toBeNull();
});

for (const platform of ['ios', 'android'] as const) {
  test(platform + ' names the new price on the pay button when the buyer changes bundle', async ({ page, configuredBaseURL }) => {
    const requests: NativeRequest[] = [];
    await nativeBridge(page, request => {
      requests.push(request);
      return headerJourneyReply(request);
    }, { platform });
    await page.goto(configuredBaseURL);
    await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Cash bundle', exact: true })).toHaveValue('flex');
    await page.getByRole('button', { name: 'Online payment', exact: true }).click();
    const method = page.getByRole('radio', { name: 'Card', exact: true });
    const submit = page.getByRole('button', { name: /^Continue to pay/ });
    await expect(method).toBeChecked();
    await expect(submit).toBeEnabled();
    const firstPrice = await submit.textContent();
    const bundle = page.getByRole('combobox', { name: 'Bundle', exact: true });
    await bundle.selectOption('week');
    await expect(bundle).toHaveValue('week');
    await expect(method).toBeChecked();
    await expect(submit).toBeEnabled();
    await expect(submit).not.toHaveText(firstPrice!);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });
}

// A guest bought in this app and signs in. As in the service, the guest session
// is claimed only by a login without an account, two accounts are never merged,
// and another session cannot start while the guest session is still there.
const memberId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const otherId = (digit: string) => orderId.replaceAll('b', digit);
const guestOrder = { id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800,
  status: 'awaiting_payment', purchase_mode: 'checkout', created_at: daysFromNow(-0.01), quote_expires_at: daysFromNow(0.01) };
const paidInvoice = (id: string) => ({ id, number: 'PF-000001', issuedAt: daysFromNow(-1), paidAt: daysFromNow(-1), currency: 'USD', totalMinor: 100, sourceType: 'cash',
  saleId: otherId('8'), orderId: null, simulation: false, requestedChannel: 'download' });
const ecocashManual = { state: 'not_found', amountMinor: 100, currency: 'USD', number: '0771234567', name: 'PasoFi Example', open: true, hours: null,
  code: 'PP261226.1327.P50037', reason: 'code_not_found', submittedAt: daysFromNow(-5), submissionsLeft: 4 };
// Unlimited bundles are read through the second version of the bundle routes.
const timedBundle = { id: otherId('7'), bundleId: 'unlimited-1d-v1', validitySeconds: 86400, purchasedAt: daysFromNow(-1), startBy: daysFromNow(29), consumedBytes: '9000000000' };
const timedUsage = (timeOnly: { active: unknown[]; queued: unknown[] }) => ({ ...usageSnapshot('0', { allowanceBytes: '0' }), entitlementUpdates: [],
  contractVersion: 2, hasUsableAllowance: timeOnly.active.length + timeOnly.queued.length > 0, timeOnly });
// The service dates every payment attempt. Here it began with its order, unless a test says otherwise.
type HeldOrder = Partial<typeof guestOrder> & { ecocash_manual_state?: string; attempts?: { state: string; createdAt?: string | null }[]; safeToRequote?: boolean };
type GuestHolds = { usage?: () => Record<string, unknown>; orders?: HeldOrder[]; invoices?: unknown[]; unreadable?: string; cashCode?: 'pending' | 'expired' };
// Answers the purchase check itself in place of the account: a failure, or a read that never ends.
type CheckedRead = (path: string, count: number) => NativeReply | Promise<NativeReply> | null;
type SignInAnswer = 'cancelled' | 'returned' | 'unconfirmed' | Promise<void>;
async function guestApp(page: Page, configuredBaseURL: string, { platform = 'android', existing = false, holds = {}, answers = [], waitFor, checked, redeeming, networkAccess = false }: {
  platform?: 'ios' | 'android'; existing?: boolean; holds?: GuestHolds; answers?: SignInAnswer[]; waitFor?: Promise<void>; checked?: CheckedRead; redeeming?: Promise<void>; networkAccess?: boolean } = {}) {
  const issuer = 'https://id.pasofi.test/', callback = 'com.onesa.pasofi.identity://login/callback', client = 'pasofi_customer_test_client';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const app = { session: 'guest' as 'guest' | 'member' | null, sessionUnreadable: false, holds, opened: [] as URLSearchParams[], exchanges: [] as Record<string, unknown>[], requests: [] as string[] };
  await page.route(issuer + '**', route => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-allow-headers': '*' };
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (path === '/.well-known/openid-configuration') return route.fulfill({ headers, json: {
      issuer, authorization_endpoint: issuer + 'authorize', token_endpoint: issuer + 'token', jwks_uri: issuer + 'keys',
      response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] } });
    if (path === '/keys') return route.fulfill({ headers, json: { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' }] } });
    const now = Math.floor(Date.now() / 1000), signable = encode({ alg: 'RS256', kid: 'fixture' }) + '.' + encode({
      iss: issuer, sub: 'account', aud: client, iat: now, exp: now + 300, nonce: app.opened.at(-1)!.get('nonce') });
    return route.fulfill({ headers, json: { token_type: 'Bearer', access_token: 'fixture-customer-token',
      id_token: signable + '.' + sign('sha256', Buffer.from(signable), privateKey).toString('base64url') } });
  });
  const owner = () => app.session === 'member' && existing ? memberId : customerId;
  const nothingHeld = () => usageSnapshot('0', { allowanceBytes: '0' });
  await nativeBridge(page, request => {
    app.requests.push(`${request.method} ${request.path}`);
    const usage = (app.session === 'guest' && app.holds.usage || nothingHeld)(), unlimited = 'contractVersion' in (app.holds.usage?.() ?? {});
    if (request.path === '/api/capabilities') return reply({ ...capabilities, staffSales: true, invoices: true, networkAccess, ...(unlimited ? { allowanceContractVersion: 2 } : {}) });
    if (request.path === '/api/onesa/availability') return reply({ origin: apiOrigin, native: { issuer, audience: apiOrigin, ios: client, android: client, connection: 'pasofi-customers', claimGuest: true } });
    if (request.path === '/api/onesa/native-session') {
      const sent = JSON.parse(request.data!); app.exchanges.push(sent);
      if (sent.claimGuest === true) {
        if (app.session !== 'guest') return reply({ error: 'guest_session_changed' }, 409);
        if (existing) return reply({ error: 'guest_transfer_requires_review' }, 409);
      } else if (app.session) return reply({ error: 'session_already_exists' }, 409);
      app.session = 'member'; return reply({ customerId: owner() });
    }
    if (request.path === '/api/session' && app.sessionUnreadable) return reply({ error: 'unavailable' }, 503);
    if (request.path === '/api/session' && request.method === 'DELETE') { app.session = null; return reply(null, 204); }
    if (!app.session) return reply({ error: 'not_authenticated' }, 401);
    if (request.path === '/api/session') return reply(app.session === 'member' ? { customerId: owner(), guest: false, email: 'member@example.test' } : { customerId, guest: true });
    const held = app.session === 'guest' ? app.holds : {}, path = unlimited ? request.path.replace('/api/v2/', '/api/') : request.path;
    if (held.unreadable && path.startsWith(held.unreadable)) return reply({ error: 'unavailable' }, 503);
    if (checked && app.session === 'guest' && app.exchanges.length) {
      const answer = checked(path, app.requests.slice(app.requests.lastIndexOf('POST /api/onesa/native-session')).filter(sent => sent === `GET ${request.path}`).length);
      if (answer) return answer;
    }
    if (path === '/api/access') return reply({ customerId: owner(), entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/orders') return reply({ customerId: owner(), orders: (held.orders ?? []).map(({ attempts, safeToRequote, ...order }) => ({ ...guestOrder, ...order })) });
    const asked = held.orders?.find(order => path === `/api/orders/${order.id ?? orderId}/status`);
    if (asked) {
      const { attempts = [], safeToRequote = false, ecocash_manual_state, ...order } = asked;
      return reply({ order: { ...guestOrder, ...order }, attempts: attempts.map(attempt => ({ id: otherId('9'), provider: 'STRIPE_CARD', failureCode: null, createdAt: order.created_at ?? guestOrder.created_at, ...attempt })),
        entitlementId: null, entitlementRevokedAt: null, fulfillmentState: 'unconfirmed', safeToRequote, simulation: false, ...(ecocash_manual_state ? { ecocashManual: { ...ecocashManual, state: ecocash_manual_state } } : {}) });
    }
    if (path.startsWith('/api/customer/invoices')) return reply({ invoices: held.invoices ?? [], hasMore: false, nextOffset: null });
    if (path.startsWith('/api/usage?view=activity')) return reply(accountActivity(owner()));
    if (path === '/api/usage') return reply({ ...usage, customerId: owner() });
    if (path === '/api/vouchers/redeem') return Promise.resolve(redeeming).then(() => { app.holds = { usage: () => usageSnapshot('0') }; return reply({ entitlementId: usageEntitlementId, replayed: false }); });
    if (path === '/api/receipt-pairings') return reply({ pairing: { id: orderId, code: 'ABCD-EFGH-JK', expiresAt: daysFromNow(0.003), status: held.cashCode ?? 'pending', quote: null } });
    if (path === `/api/receipt-pairings/${orderId}`) return reply({ status: 'pending', quote: null });
    if (path === '/api/recovery/status') return reply({ authentication: 'onesa', closure: 'in-app' });
    return reply({ error: 'unavailable' }, 503);
  }, { platform, authenticate: async url => {
    app.opened.push(new URL(url).searchParams);
    await waitFor;
    const at = app.opened.length - 1;
    if (answers[at] === 'cancelled') return { cancelled: true };
    if (answers[at] === 'unconfirmed') return callback + '?error=access_denied&error_description=PasoFi%20email%20verification%20is%20required.&state=' + app.opened[at].get('state');
    if (typeof answers[at] === 'object') await answers[at];
    return callback + '?code=sample&state=' + app.opened[at].get('state');
  } });
  await page.goto(configuredBaseURL);
  // The app keeps the request for a code. Opening Account asks the service again what became of it.
  if (holds.cashCode) await saveCashRequest(page, 'tab');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true }).click();
  const entry = page.getByRole('region', { name: 'Sign up or sign in', exact: true });
  await expect(entry.getByText('If you bought something in this app, sign up to keep it.', { exact: true })).toBeVisible();
  const navigation = page.getByRole('navigation', { name: 'Account navigation' }), view = page.locator('.mobile-account-view');
  return Object.assign(app, { entry, navigation, view, account: navigation.getByRole('button', { name: 'Account', exact: true }),
    profile: page.locator('.customer-profile-card'), alreadyExists: page.getByRole('region', { name: 'You already have a PasoFi account', exact: true }),
    backToPurchase: page.getByRole('button', { name: 'Back to my purchase', exact: true }), signInAnyway: page.getByRole('button', { name: 'Sign in anyway', exact: true }) });
}
// The app saves the request for a cash code in tab storage, and a dated copy that outlives a restart.
async function saveCashRequest(page: Page, where: 'tab' | 'device', minutesAgo = 0) {
  await page.evaluate(([customerId, where, minutesAgo]) => {
    const request = { key: crypto.randomUUID(), payload: JSON.stringify({ bundleId: 'flex' }) };
    if (where === 'device') localStorage.setItem('pasofi.cashReference.v1', JSON.stringify({ customerId, ...request, at: Date.now() - minutesAgo * 60_000 }));
    else sessionStorage.setItem(`pamofi.operation:customer:${customerId}:receipt-pairing`, JSON.stringify(request));
  }, [customerId, where, minutesAgo] as const);
}
const cannotMove = 'You may still have something here that you bought without signing in. It cannot be moved to that account. Use it first, then sign in. If you sign in now, you lose it.';
const withClaim = (platform: string) => ({ accessToken: 'fixture-customer-token', platform, claimGuest: true });
const withoutClaim = (platform: string) => ({ accessToken: 'fixture-customer-token', platform });
const purchaseReads = ['GET /api/customer/invoices?limit=100', 'GET /api/orders', 'GET /api/usage'];

for (const [platform, code, advice] of [['ios', 'native_session_storage_locked', 'PasoFi could not use the storage on this phone. Unlock your phone, then try again.'], ['android', 'native_session_storage_unavailable', 'PasoFi could not use the storage on this phone. Close and reopen PasoFi, then try again.']] as const) {
  test(`${platform} sign-in that this phone could not save says so`, async ({ page, configuredBaseURL }) => {
    const app = await guestApp(page, configuredBaseURL, { platform });
    await page.evaluate(code => {
      const runtime = window as any, native = runtime.Capacitor.nativePromise;
      runtime.Capacitor.nativePromise = async (plugin: string, method: string, input: Record<string, any>) => {
        if (method === 'request' && input.path === '/api/onesa/native-session') throw Object.assign(new Error('native'), { code });
        return native(plugin, method, input);
      };
    }, code);
    await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
    await expect(page.getByText(`Sign-in could not finish. ${advice}`, { exact: true })).toBeVisible();
    await expect(page.getByText('Sign-in could not finish. Please try again.', { exact: false })).toHaveCount(0);
  });
}
for (const [who, choice, known, hint] of [['a new guest', 'Sign up or sign in', false, 'signup'], ['a guest with an account', 'Sign up or sign in', true, null], ['a guest', 'Forgot password?', false, null]] as const) {
  test(`${who} who chooses ${choice} goes straight to the ${hint ? 'sign-up' : 'sign-in'} page and keeps what they bought`, async ({ page, configuredBaseURL }) => {
    let finish!: () => void;
    const app = await guestApp(page, configuredBaseURL, { holds: { usage: () => usageSnapshot('0') }, waitFor: new Promise<void>(resolve => { finish = resolve; }) });
    if (known) await page.evaluate(() => localStorage.setItem('pasofi.accountKnown', '1'));
    await app.entry.getByRole('button', { name: choice, exact: true }).click();
    await expect.poll(() => app.opened.length).toBe(1);
    expect(app.opened[0].get('screen_hint')).toBe(hint);
    expect(app.opened[0].get('prompt')).toBe('login');
    expect(app.opened[0].get('connection')).toBe('pasofi-customers');
    const waiting = page.getByRole('region', { name: hint ? 'Create your PasoFi account' : 'Sign in', exact: true });
    await expect(waiting.getByText(hint ? 'Create an account with your email and a password for PasoFi. PasoFi will reopen this screen when you finish. What you bought in this app is added to it.'
      : 'PasoFi will reopen this screen when you sign in. If you bought something in this app, sign up to keep it.', { exact: true })).toBeVisible();
    await expect(waiting.getByRole('button', { name: hint ? 'Opening sign-up…' : 'Opening sign-in…', exact: true })).toBeDisabled();
    finish();
    await expect(app.profile.getByText('Signed in', { exact: true })).toBeVisible();
    await expect(app.entry).toHaveCount(0);
    expect(app.exchanges).toEqual([withClaim('android')]);
    expect(app.opened).toHaveLength(1);
    expect(app.requests).not.toContain('DELETE /api/session');
  });
}

for (const platform of ['ios', 'android'] as const) for (const [held, holds] of [
  ['bought nothing', {}],
  ['has only used-up bundles and closed payments', {
    usage: () => usageSnapshot('5000000000'),
    // Declined, given back, never started, closed by the service, delivered, and a payment page left open for over an hour.
    orders: [{ attempts: [{ state: 'failed' }, { state: 'reversed' }] }, { id: otherId('1'), attempts: [] }, { id: otherId('2'), attempts: [{ state: 'pending' }], safeToRequote: true },
      { id: otherId('3'), status: 'payment_confirmed' }, { id: otherId('4'), created_at: minutesFromNow(-65), attempts: [{ state: 'pending', createdAt: minutesFromNow(-62) }] },
      { id: otherId('5'), ecocash_manual_state: 'cancelled', attempts: [{ state: 'failed' }] }],
    // A receipt without a voucher that still waits.
    invoices: [paidInvoice(otherId('6'))],
  }],
  ['has only an unlimited bundle whose time is over', { usage: () => timedUsage({ active: [], queued: [] }) }],
  ['has a cash code that expired', { cashCode: 'expired' }],
] as [string, GuestHolds][]) {
  test(`${platform} opens the existing account at once for a guest who ${held}`, async ({ page, configuredBaseURL }) => {
    const app = await guestApp(page, configuredBaseURL, { platform, existing: true, holds });
    await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
    await expect(app.profile.getByText('Signed in', { exact: true })).toBeVisible();
    await expect(app.profile.getByText('member@example.test', { exact: true })).toBeVisible();
    expect(app.exchanges).toEqual([withClaim(platform), withoutClaim(platform)]);
    // The guest session ends only after the check, and only then does the account open.
    const exchange = app.requests.indexOf('POST /api/onesa/native-session'), end = app.requests.indexOf('DELETE /api/session');
    const reads = app.requests.slice(exchange + 1, end).map(request => request.replace('/api/v2/', '/api/'));
    expect(reads.filter(request => !request.endsWith('/status')).sort()).toEqual(purchaseReads);
    // Only an order that still waits for its payment is looked at more closely.
    expect(reads.filter(request => request.endsWith('/status')).sort()).toEqual((holds.orders ?? []).filter(order => order.status !== 'payment_confirmed')
      .map(order => `GET /api/orders/${order.id ?? orderId}/status`).sort());
    expect(app.requests[end + 1]).toBe('POST /api/onesa/native-session');
    expect(app.requests.filter(request => request === 'DELETE /api/session')).toHaveLength(1);
    // Nothing was asked: one sign-in page, no choice to make.
    expect(app.opened).toHaveLength(1);
    await expect(app.alreadyExists).toHaveCount(0);
    await expect(app.signInAnyway).toHaveCount(0);
  });
}

for (const [held, holds, screen] of [
  ['a bundle that has not started', { usage: () => usageSnapshot('0', { queuedBytes: '5000000000' }) }, 'Your usage'],
  ['one byte left in a bundle', { usage: () => usageSnapshot('4999999999') }, 'Your usage'],
  ['an unlimited bundle in use', { usage: () => timedUsage({ active: [{ ...timedBundle, activatedAt: daysFromNow(-0.9), expiresAt: daysFromNow(0.1) }], queued: [] }) }, 'Your usage'],
  ['an unlimited bundle that has not started', { usage: () => timedUsage({ active: [], queued: [{ ...timedBundle, activatedAt: null, expiresAt: null }] }) }, 'Your usage'],
  ['a paid voucher that is not redeemed', { invoices: [paidInvoice(otherId('6')), { ...paidInvoice(otherId('5')), pairingId: otherId('4') }] }, 'Your usage'],
  // An open payment is what the app shows first, as after every start.
  ['a payment that may still arrive', { orders: [{ attempts: [{ state: 'failed' }, { state: 'pending' }] }] }, 'Checkout'],
  ['a payment page opened just now for a three-day-old order', { orders: [{ created_at: daysFromNow(-3), attempts: [{ state: 'failed' }, { state: 'pending', createdAt: minutesFromNow(-50) }] }] }, 'Your usage'],
  ['an open payment without a date', { orders: [{ created_at: daysFromNow(-3), attempts: [{ state: 'pending', createdAt: null }] }] }, 'Your usage'],
  ['a payment without an answer for three days', { orders: [{ created_at: daysFromNow(-3), attempts: [{ state: 'unknown' }] }] }, 'Your usage'],
  ['an EcoCash code to send for a five-day-old order', { orders: [{ created_at: daysFromNow(-5), ecocash_manual_state: 'awaiting_code', attempts: [{ state: 'pending' }] }] }, 'Your usage'],
  ['an EcoCash payment staff have checked for five days', { orders: [{ created_at: daysFromNow(-5), ecocash_manual_state: 'to_check', attempts: [{ state: 'pending' }] }] }, 'Your usage'],
  ['an EcoCash payment staff could not find', { orders: [{ created_at: daysFromNow(-5), ecocash_manual_state: 'not_found', attempts: [{ state: 'pending' }] }] }, 'Checkout'],
  ['a cash code that is waiting', { cashCode: 'pending' }, 'Your usage'],
  ['a balance that could not be read', { unreadable: '/api/usage' }, 'Your usage'],
  ['orders that could not be read', { unreadable: '/api/orders' }, 'Your usage'],
  ['receipts that could not be read', { unreadable: '/api/customer/invoices' }, 'Your usage'],
] as [string, GuestHolds, string][]) {
  test(`a guest with ${held} is asked before an existing account opens`, async ({ page, configuredBaseURL }, testInfo) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const app = await guestApp(page, configuredBaseURL, { existing: true, holds });
    await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
    await expect(app.alreadyExists.getByRole('status')).toHaveText(cannotMove);
    // They have an account, so the account button opens sign-in from now on.
    expect(await page.evaluate(() => localStorage.getItem('pasofi.accountKnown'))).toBe('1');
    await expect(app.backToPurchase).toBeInViewport(); await expect(app.signInAnyway).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('existing-account.png') });
    // A screen of its own: no second sign-in button that would only lead back here,
    // no earlier "complete sign-in in your browser", and nothing about the service being down.
    expect(await app.view.getByRole('button').allTextContents()).toEqual(['Back to my purchase', 'Sign in anyway']);
    await expect(app.view.getByRole('link')).toHaveCount(0); await expect(app.view.getByRole('heading')).toHaveCount(1);
    await expect(page.locator('.mobile-notice')).toHaveCount(0); await expect(app.entry).toHaveCount(0);
    expect(app.exchanges).toEqual([withClaim('android')]);
    // A read that fails is tried twice more before the customer is asked.
    if (holds.unreadable) expect(app.requests.slice(app.requests.indexOf('POST /api/onesa/native-session')).filter(request => request.startsWith(`GET ${holds.unreadable}`))).toHaveLength(3);
    expect(app.requests).not.toContain('DELETE /api/session');
    expect(app.session).toBe('guest');
    // Declining keeps the guest and their bundle, and the next sign-in asks again.
    await app.backToPurchase.click();
    await expect(page.getByRole('heading', { name: screen, exact: true })).toBeVisible();
    await expect(app.alreadyExists).toHaveCount(0); await expect(app.signInAnyway).toHaveCount(0);
    await app.account.click();
    await expect(app.entry).toBeVisible();
    await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
    await expect(app.alreadyExists).toBeVisible();
    expect(app.exchanges).toEqual([withClaim('android'), withClaim('android')]);
    expect(app.requests).not.toContain('DELETE /api/session');
    expect(app.session).toBe('guest');
  });
}

// An open payment page counts for one hour. The phone and the service disagree about the time; only the service's counts.
for (const [described, opened, serverTime, asked] of [
  ['opened 58 minutes ago by the time of the service is asked about', -90, -32, true],
  ['opened 62 minutes ago by the time of the service is given up', -30, 32, false],
] as const) test(`a payment page ${described}, whatever the clock of the phone says`, async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { existing: true, holds: { usage: () => ({ ...usageSnapshot('0', { allowanceBytes: '0' }), asOf: minutesFromNow(serverTime) }),
    orders: [{ created_at: minutesFromNow(opened - 5), attempts: [{ state: 'pending', createdAt: minutesFromNow(opened) }] }] } });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  if (asked) await expect(app.alreadyExists).toBeVisible();
  else await expect(app.profile.getByText('member@example.test', { exact: true })).toBeVisible();
  expect(app.session).toBe(asked ? 'guest' : 'member');
  expect(app.exchanges).toEqual(asked ? [withClaim('android')] : [withClaim('android'), withoutClaim('android')]);
});

// The code closes after five minutes. Only the dated copy counts, and only for ten.
for (const [described, where, minutesAgo, asked] of [
  ['asked for nine minutes ago, before the app was closed, is asked about', 'device', 9, true],
  ['asked for eleven minutes ago is given up', 'device', 11, false],
  ['whose request is left only in tab storage is given up', 'tab', 0, false],
] as const) test(`a cash code ${described}`, async ({ page, configuredBaseURL }) => {
  let finish!: () => void;
  const app = await guestApp(page, configuredBaseURL, { existing: true, waitFor: new Promise<void>(resolve => { finish = resolve; }) });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect.poll(() => app.opened.length).toBe(1);
  await saveCashRequest(page, where, minutesAgo);
  finish();
  if (asked) await expect(app.alreadyExists.getByRole('status')).toHaveText(cannotMove);
  else await expect(app.profile.getByText('member@example.test', { exact: true })).toBeVisible();
  expect(app.session).toBe(asked ? 'guest' : 'member');
  expect(app.exchanges).toEqual(asked ? [withClaim('android')] : [withClaim('android'), withoutClaim('android')]);
  expect(app.requests.filter(request => request === 'DELETE /api/session')).toHaveLength(asked ? 0 : 1);
});

test('a purchase check that fails twice still opens the existing account without a question', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { existing: true, holds: { orders: [{ attempts: [{ state: 'failed' }] }] },
    // Every read is dropped twice, as on a phone that is just joining Wi-Fi.
    checked: (_path, count) => count <= 2 ? reply({ error: 'unavailable' }, 503) : null });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(app.profile.getByText('member@example.test', { exact: true })).toBeVisible({ timeout: 15_000 });
  const checks = app.requests.slice(app.requests.indexOf('POST /api/onesa/native-session') + 1, app.requests.indexOf('DELETE /api/session'));
  expect([...checks].sort()).toEqual([...purchaseReads, `GET /api/orders/${orderId}/status`].flatMap(read => [read, read, read]).sort());
  expect(app.exchanges).toEqual([withClaim('android'), withoutClaim('android')]);
  expect(app.opened).toHaveLength(1); await expect(app.alreadyExists).toHaveCount(0);
});

for (const [refused, status] of [['refused', 403], ['limited', 429]] as const) test(`a purchase check the service has ${refused} is not repeated, and the customer is asked`, async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { existing: true, checked: path => path === '/api/orders' ? reply({ error: 'request_failed' }, status) : null });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(app.alreadyExists.getByRole('status')).toHaveText(cannotMove);
  expect(app.requests.slice(app.requests.indexOf('POST /api/onesa/native-session')).filter(request => request === 'GET /api/orders')).toHaveLength(1);
  expect(app.requests).not.toContain('DELETE /api/session'); expect(app.session).toBe('guest');
});

test('on a dead line the customer is asked after eight seconds', async ({ page, configuredBaseURL }) => {
  let started = 0;
  const app = await guestApp(page, configuredBaseURL, { existing: true, checked: path => {
    if (path !== '/api/usage') return null;
    started ||= Date.now(); return new Promise<never>(() => {});
  } });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(app.alreadyExists.getByRole('status')).toHaveText(cannotMove, { timeout: 15_000 });
  // Long enough for a slow connection, and before a single request would give up on its own.
  expect(Date.now() - started).toBeGreaterThan(7_500);
  expect(app.requests.slice(app.requests.indexOf('POST /api/onesa/native-session')).filter(request => request === 'GET /api/usage')).toHaveLength(1);
  expect(app.requests).not.toContain('DELETE /api/session'); expect(app.session).toBe('guest');
});

test('something bought while the purchase check is still running is never given up', async ({ page, configuredBaseURL }) => {
  let answer!: () => void;
  const slow = new Promise<void>(resolve => { answer = resolve; });
  // A slow line: the balance was read before the purchase, and arrives after it.
  const app = await guestApp(page, configuredBaseURL, { existing: true, checked: (path, count) =>
    path === '/api/usage' && count === 1 ? slow.then(() => reply(usageSnapshot('0', { allowanceBytes: '0' }))) : null });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect.poll(() => app.requests.slice(app.requests.indexOf('POST /api/onesa/native-session')).includes('GET /api/usage')).toBe(true);
  await redeemVoucher(page, app.navigation);
  answer();
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  await page.waitForTimeout(1_000);
  expect(app.requests).not.toContain('DELETE /api/session');
  expect(app.session).toBe('guest');
});

test('a voucher the service has not answered yet is never given up', async ({ page, configuredBaseURL }) => {
  let answer!: () => void;
  const app = await guestApp(page, configuredBaseURL, { existing: true, redeeming: new Promise<void>(resolve => { answer = resolve; }) });
  await startRedeeming(page, app.navigation);
  await expect.poll(() => app.requests).toContain('POST /api/vouchers/redeem');
  await app.account.click();
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  // The balance is still empty, so only the open request says that something was bought.
  await expect(app.alreadyExists).toBeVisible();
  expect(app.requests).not.toContain('DELETE /api/session');
  answer();
  await app.backToPurchase.click();
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  expect(app.session).toBe('guest');
});

test('a guest who goes back to the purchase lands where it can be used', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { existing: true, networkAccess: true, holds: { usage: () => usageSnapshot('0', { queuedBytes: '5000000000' }) } });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await app.backToPurchase.click();
  await expect(page.getByRole('heading', { name: 'Connect to Wi-Fi', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Hotspot connection', exact: true })).toBeVisible();
  expect(app.session).toBe('guest');
});

for (const platform of ['ios', 'android'] as const) test(`${platform} says that it is signing in until the account is open`, async ({ page, configuredBaseURL }, testInfo) => {
  let answer!: () => void;
  const slow = new Promise<void>(resolve => { answer = resolve; });
  const app = await guestApp(page, configuredBaseURL, { platform, existing: true, checked: (path, count) =>
    path === '/api/usage' && count === 1 ? slow.then(() => reply(usageSnapshot('0', { allowanceBytes: '0' }))) : null });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  const screen = page.getByRole('region', { name: 'Create your PasoFi account', exact: true }), working = screen.getByText('Signing you in…', { exact: true });
  await expect(working).toBeVisible();
  // Nothing on this screen can start a second sign-in meanwhile.
  await expect(screen.getByRole('button', { name: 'Sign up', exact: true })).toBeDisabled();
  await expect(screen.getByText(/in your browser/)).toHaveCount(0);
  await testInfo.attach('signing-in', { body: await page.screenshot(), contentType: 'image/png' });
  answer();
  await expect(app.profile.getByText('Signed in', { exact: true })).toBeVisible();
  await expect(page.getByText('Signing you in…')).toHaveCount(0);
  expect(app.opened).toHaveLength(1);
});

test('Android Back and every navigation button leave the existing-account screen with the purchase', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { existing: true, holds: { usage: () => usageSnapshot('0') } });
  const ask = async () => {
    await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
    await expect(app.alreadyExists).toBeVisible();
    await expect(app.account).toHaveAttribute('aria-current', 'page');
  };
  const account = app.entry;
  await ask();
  // Back returns to Account, and only the next Back leaves it.
  await page.evaluate(() => (window as any).__pressBack());
  await expect(account).toBeVisible(); await expect(app.alreadyExists).toHaveCount(0); await expect(app.entry).toBeVisible();
  await page.evaluate(() => (window as any).__pressBack());
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
  const main = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Account', exact: true });
  await main.click(); await expect(account).toBeVisible(); await expect(app.alreadyExists).toHaveCount(0);
  for (const [button, heading] of [['Account', 'Your account'], ['History', 'Your activity'], ['Home', 'Your internet. Your everyday.'], ['Bundles', 'Find your fit.']] as const) {
    await ask();
    await app.navigation.getByRole('button', { name: button, exact: true }).click();
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(app.alreadyExists).toHaveCount(0); await expect(app.signInAnyway).toHaveCount(0);
    if (button === 'History') await app.account.click();
    else if (button !== 'Account') await main.click();
    await expect(account).toBeVisible(); await expect(app.alreadyExists).toHaveCount(0);
  }
  expect(app.exchanges).toEqual(Array(5).fill(withClaim('android')));
  expect(app.requests).not.toContain('DELETE /api/session');
  expect(app.session).toBe('guest');
});

test('the My PasoFi button above the existing-account screen opens Account', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { existing: true, holds: { usage: () => usageSnapshot('0') } });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(app.alreadyExists).toBeVisible();
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await expect(app.entry).toBeVisible();
  await expect(app.alreadyExists).toHaveCount(0);
  expect(app.session).toBe('guest');
});

test('the app link for a sign-in code, a finished registration or a checkout puts the existing-account screen away', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { existing: true, holds: { usage: () => usageSnapshot('0') }, answers: ['returned', 'returned', 'returned', new Promise<void>(() => {})] });
  const ask = async () => { await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click(); await expect(app.alreadyExists).toBeVisible(); };
  const gone = async () => { await expect(app.alreadyExists).toHaveCount(0); await expect(app.signInAnyway).toHaveCount(0); await expect(page.getByText(cannotMove, { exact: true })).toHaveCount(0); };
  await ask();
  await page.evaluate(() => (window as any).__returnToHandoff());
  await expect(page.getByRole('heading', { name: 'Enter a sign-in code', exact: true })).toBeVisible(); await gone();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(app.entry).toBeVisible(); await gone();
  await ask();
  await page.evaluate(() => { location.hash = '#checkout'; });
  await expect(page.getByRole('heading', { name: 'Checkout', exact: true })).toBeVisible(); await gone();
  await app.account.click(); await ask();
  await page.evaluate(() => {
    localStorage.setItem('pasofi.native.registration', JSON.stringify({ tab: 'history', expires: Date.now() + 60_000 }));
    (window as any).__deliverIdentityReturn('com.onesa.pasofi.identity://login/registered');
  });
  // The new account is signed in to at once; that sign-in page is still open here.
  await expect.poll(() => app.opened.length).toBe(4);
  await expect(page.getByRole('region', { name: 'Sign in', exact: true }).getByRole('button', { name: 'Opening sign-in…', exact: true })).toBeVisible(); await gone();
  expect(app.requests).not.toContain('DELETE /api/session'); expect(app.session).toBe('guest');
});

test('a finished registration takes over an open sign-up screen and goes on to sign-in', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { platform: 'ios', answers: ['cancelled', new Promise<void>(() => {})] });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Create your PasoFi account', exact: true }).getByText('Sign-up cancelled.', { exact: true })).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem('pasofi.native.registration', JSON.stringify({ tab: 'history', expires: Date.now() + 60_000 }));
    (window as any).__deliverIdentityReturn('com.onesa.pasofi.identity://login/registered');
  });
  await expect(page.getByRole('region', { name: 'Sign in', exact: true }).getByRole('button', { name: 'Opening sign-in…', exact: true })).toBeVisible();
  // The button changes just before the sign-in page is asked for.
  await expect.poll(() => app.opened.length).toBe(2); expect(app.opened[1].get('screen_hint')).toBeNull();
});

for (const platform of ['ios', 'android'] as const) {
  test(`${platform} "Sign in anyway" opens the existing account without the guest bundle`, async ({ page, configuredBaseURL }) => {
    const app = await guestApp(page, configuredBaseURL, { platform, existing: true, holds: { usage: () => usageSnapshot('0') } });
    await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
    await app.signInAnyway.click();
    await expect(app.profile.getByText('Signed in', { exact: true })).toBeVisible();
    await expect(app.profile.getByText('member@example.test', { exact: true })).toBeVisible();
    await expect(app.alreadyExists).toHaveCount(0);
    // The customer signs in once more, straight on the sign-in page, and only then is the guest given up.
    expect(app.opened).toHaveLength(2);
    expect(app.opened[1].get('state')).not.toBe(app.opened[0].get('state'));
    expect(app.exchanges).toEqual([withClaim(platform), withClaim(platform), withoutClaim(platform)]);
    expect(app.requests.filter(request => request === 'DELETE /api/session')).toHaveLength(1);
    expect(await page.evaluate(() => sessionStorage.getItem('pasofi.leaveGuest'))).toBeNull();
  });
}

test('"Sign in anyway" counts only for that sign-in, not for a later one after cancelling', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { platform: 'ios', existing: true, holds: { usage: () => usageSnapshot('0') }, answers: ['returned', 'cancelled', 'returned'] });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await app.signInAnyway.click();
  await expect(page.getByRole('status').filter({ hasText: 'Sign-in cancelled.' })).toBeVisible();
  expect(app.session).toBe('guest');
  await app.account.click();
  await expect(app.entry).toBeVisible();
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(app.alreadyExists).toBeVisible();
  await expect(app.signInAnyway).toBeVisible();
  expect(app.opened).toHaveLength(3);
  expect(app.exchanges).toEqual([withClaim('ios'), withClaim('ios')]);
  expect(app.requests).not.toContain('DELETE /api/session');
  expect(app.session).toBe('guest');
});

test('"Sign in anyway" stays a choice when the service cannot be reached', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { existing: true, holds: { usage: () => usageSnapshot('0') } });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await expect(app.alreadyExists).toBeVisible();
  app.sessionUnreadable = true; await app.signInAnyway.click();
  await expect(app.alreadyExists.getByRole('status')).toHaveText('Sign-in is unavailable right now. Please try again.');
  await expect(app.backToPurchase).toBeVisible();
  expect(app.opened).toHaveLength(1); expect(app.session).toBe('guest');
  app.sessionUnreadable = false; await app.signInAnyway.click();
  await expect(app.profile.getByText('member@example.test', { exact: true })).toBeVisible();
  expect(app.opened).toHaveLength(2);
});

test('"Sign in anyway" does not cover something bought while the sign-in page was still open', async ({ page, configuredBaseURL }) => {
  let finish!: () => void;
  const app = await guestApp(page, configuredBaseURL, { existing: true, holds: { usage: () => usageSnapshot('4000000000') }, answers: ['returned', new Promise<void>(resolve => { finish = resolve; })] });
  await app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  await app.signInAnyway.click();
  await expect.poll(() => app.opened.length).toBe(2);
  // The customer goes back to the app instead and redeems another voucher.
  await redeemVoucher(page, app.navigation);
  finish();
  await expect(app.alreadyExists.getByRole('status')).toHaveText(cannotMove);
  expect(app.requests).not.toContain('DELETE /api/session');
  expect(app.session).toBe('guest');
});

async function startRedeeming(page: Page, navigation: Locator) {
  await navigation.getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await (await voucherField(page)).fill('ABCDEFGH23456789');
  await page.getByRole('button', { name: /^Redeem/ }).last().click();
}
async function redeemVoucher(page: Page, navigation: Locator) {
  await startRedeeming(page, navigation);
  await expect(page.getByText('Voucher redeemed.', { exact: false })).toBeVisible();
}
for (const platform of ['ios', 'android'] as const) test(`${platform} the reminder after a purchase opens the sign-up page at once and keeps the bundle`, async ({ page, configuredBaseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const app = await guestApp(page, configuredBaseURL, { platform });
  await redeemVoucher(page, app.navigation);
  // Directly under the balance it is about, as this service offers no connection to tap first.
  const reminder = page.locator('[data-testid="live-usage"] + aside');
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  const sentence = page.getByText('Sign up now, so this bundle also works at the hotspot when your free minutes are over.', { exact: true });
  await expect(reminder.locator(sentence)).toBeVisible();
  await expect(sentence).toHaveCount(1);
  expect(await reminder.getByRole('button').allTextContents()).toEqual(['Sign up']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await reminder.getByRole('button', { name: 'Sign up', exact: true }).click();
  await expect.poll(() => app.opened.length).toBe(1);
  expect(app.opened[0].get('screen_hint')).toBe('signup');
  expect(app.opened[0].get('connection')).toBe('pasofi-customers');
  // The new account takes the bundle over, and the customer is back at their balance.
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect.poll(() => app.session).toBe('member');
  await expect(sentence).toHaveCount(0);
  expect(app.exchanges).toEqual([withClaim(platform)]);
  expect(app.requests).not.toContain('DELETE /api/session');
});

for (const platform of ['ios', 'android'] as const) {
  test(`${platform} tells a new customer to confirm the email first, and then opens sign-in`, async ({ page, configuredBaseURL }) => {
    const app = await guestApp(page, configuredBaseURL, { platform, answers: ['unconfirmed', 'returned'] });
    const button = app.entry.getByRole('button', { name: 'Sign up or sign in', exact: true });
    await button.click();
    await expect(page.getByText('Your account is ready. Confirm your email first: open the link in the email we sent you, then sign in here. Look in your spam folder too.', { exact: true })).toBeVisible();
    expect(app.opened[0].get('screen_hint')).toBe('signup');
    expect(app.exchanges).toEqual([]);
    const waiting = page.getByRole('region', { name: 'Sign in', exact: true });
    await waiting.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect.poll(() => app.opened.length).toBe(2);
    expect(app.opened[1].get('screen_hint')).toBeNull();
    await expect(app.profile.getByText('Signed in', { exact: true })).toBeVisible();
  });
}

test('a firm press on a button never selects its label, while codes and fields stay selectable', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL);
  const selectable = (locator: Locator) => locator.evaluate(node => getComputedStyle(node).getPropertyValue('-webkit-user-select') || getComputedStyle(node).userSelect);
  for (const button of await page.getByRole('button').all()) expect(await selectable(button), await button.innerText()).toBe('none');
  expect(await selectable(app.entry.getByText('If you bought something in this app, sign up to keep it.', { exact: true }))).not.toBe('none');
  await app.navigation.getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).first().click();
  expect(await selectable(page.getByRole('button', { name: 'Scan voucher', exact: true }))).toBe('none');
  expect(await selectable(await voucherField(page))).not.toBe('none');
});

test('a cancelled sign-up says so, and the bundle is still there', async ({ page, configuredBaseURL }) => {
  const app = await guestApp(page, configuredBaseURL, { platform: 'ios', answers: ['cancelled', 'cancelled', 'returned'] });
  await redeemVoucher(page, app.navigation);
  await page.getByRole('complementary').getByRole('button', { name: 'Sign up', exact: true }).click();
  const signUp = page.getByRole('region', { name: 'Create your PasoFi account', exact: true });
  await expect(signUp.getByRole('status')).toHaveText('Sign-up cancelled.');
  // Changing to an account they already have is a sign-in, and says so when cancelled.
  await signUp.getByRole('button', { name: 'Sign in', exact: true }).click();
  const signIn = page.getByRole('region', { name: 'Sign in', exact: true });
  await expect(signIn.getByRole('status')).toHaveCount(0);
  await signIn.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(signIn.getByRole('status')).toHaveText('Sign-in cancelled.');
  expect(app.opened.map(page => page.get('screen_hint'))).toEqual(['signup', null]);
  expect(app.exchanges).toEqual([]); expect(app.session).toBe('guest');
  await signIn.getByRole('button', { name: 'Close sign-in', exact: true }).click();
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
});

test('on iPhone the messages behind the browser speak of signing up while an account is created', async ({ page, configuredBaseURL }) => {
  const modes: unknown[] = [];
  await mockAppleSignIn(page, async (_url, mode) => {
    modes.push(mode);
    if (modes.length === 1) return { cancelled: true };
    if (modes.length === 2) return { opened: true };
    throw Error('Synthetic native browser failure');
  }, true, 'pasofi-customers');
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: 'Sign up or sign in', exact: true }).click();
  const signUp = page.getByRole('region', { name: 'Create your PasoFi account', exact: true }), status = signUp.getByRole('status');
  await expect(status).toHaveText('Sign-up cancelled.');
  await signUp.getByRole('button', { name: 'Try in your browser', exact: true }).click();
  await expect(status).toHaveText('Complete sign-up in your browser to return to this screen.');
  await signUp.getByRole('button', { name: 'Sign up', exact: true }).click();
  await expect(status).toHaveText('The sign-up page could not be opened.');
  await expect(signUp.getByRole('link', { name: 'Open PasoFi on the web', exact: true })).toHaveAttribute('href', 'https://pasofi.mobile.onesa.eu/#account');
  await expect(signUp.getByRole('button', { name: 'Sign up', exact: true })).toBeEnabled();
  expect(modes).toEqual([undefined, 'system', undefined]);
  // The same screen turned into a sign-in speaks of signing in again.
  await signUp.getByRole('button', { name: 'Sign in', exact: true }).click();
  const signIn = page.getByRole('region', { name: 'Sign in', exact: true });
  await expect(signIn.getByRole('status')).toHaveCount(0);
  await signIn.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(signIn.getByRole('status')).toHaveText('The sign-in page could not be opened.');
});

for (const [choice, button, title, waiting] of [
  ['signing up', 'Sign up or sign in', 'Create your PasoFi account', 'Complete sign-up in your browser to return to this screen.'],
  ['signing in', 'Forgot password?', 'Sign in', 'Complete sign-in in your browser to return to this screen.'],
] as const) test(`on Android, ${choice} says what to complete while the browser is open`, async ({ page, configuredBaseURL }) => {
  const opened: URL[] = [];
  await mockAppleSignIn(page, undefined, false, 'pasofi-customers', { platform: 'android', openDirections: async url => { opened.push(new URL(url)); } });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: button, exact: true }).click();
  const screen = page.getByRole('region', { name: title, exact: true }), status = screen.getByRole('status');
  await expect(status).toHaveText(waiting);
  expect(opened.map(url => url.searchParams.get('screen_hint'))).toEqual([choice === 'signing up' ? 'signup' : null]);
  // The page is closed before the customer has finished. The attempt itself stays: an email may still complete it.
  const attempt = () => page.evaluate(key => sessionStorage.getItem(key), flowKey), before = await attempt(); expect(before).not.toBeNull();
  await page.evaluate(() => (window as any).__closeBrowser());
  await expect(status).toHaveText(`Not finished. Tap ${choice === 'signing up' ? 'Sign up' : 'Sign in'} to try again.`);
  expect(await attempt()).toBe(before);
  // Going straight to the other choice leaves no late sentence about the first one behind.
  const panel = page.locator('section[aria-labelledby="onesa-app-heading"]'), pick = (name: string) => panel.getByRole('button', { name, exact: true }).click();
  await page.evaluate(() => (window as any).__closeBrowser()); await pick(choice === 'signing up' ? 'Sign in' : 'Sign up');
  await page.waitForTimeout(2_300); await expect(panel.getByRole('status')).toHaveCount(0); await pick(choice === 'signing up' ? 'Sign up' : 'Sign in');
  await screen.getByRole('button', { name: choice === 'signing up' ? 'Sign up' : 'Sign in', exact: true }).first().click();
  await expect(status).toHaveText(waiting); expect(opened).toHaveLength(2);
  await screen.getByRole('button', { name: /^Close/ }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__browserListenerCount())).toBe(0);
});

test('Forgot password? opens the sign-in page at once for a signed-out customer', async ({ page, configuredBaseURL }) => {
  const opened: URL[] = [];
  const calls = await mockAppleSignIn(page, async url => { opened.push(new URL(url)); return { cancelled: true }; });
  await page.goto(configuredBaseURL);
  await page.getByRole('button', { name: 'My PasoFi', exact: true }).click();
  await page.getByRole('button', { name: 'Forgot password?', exact: true }).click();
  await expect.poll(() => opened.length).toBe(1);
  expect(opened[0].origin + opened[0].pathname).toBe('https://id.pasofi.test/authorize');
  expect(opened[0].searchParams.get('prompt')).toBe('login');
  expect(opened[0].searchParams.get('screen_hint')).toBeNull();
  const signIn = page.getByRole('region', { name: 'Sign in', exact: true });
  await expect(signIn.getByRole('status')).toHaveText('Sign-in cancelled.');
  await expect(signIn.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  expect(calls.filter(call => callPath(call) === '/api/onesa/native-session')).toHaveLength(0);
});

for (const [platform, wallet] of [['ios', 'Apple Pay'], ['android', 'Google Pay']] as const) {
  test(`${platform} offers ${wallet} beside Card only when the service takes it in the app`, async ({ page, configuredBaseURL }) => {
    let ready = false;
    const requests: NativeRequest[] = [];
    await nativeBridge(page, request => {
      requests.push(request);
      if (request.path.startsWith('/api/payments/methods?')) return reply({ enabled: true, methods: [offeredCard], cardWallets: { web: true, appleApp: ready, googleApp: ready } });
      return headerJourneyReply(request);
    }, { platform });
    for (const expected of [['Card'], ['Card', wallet]]) {
      ready = expected.length > 1;
      await page.goto(configuredBaseURL);
      await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
      await page.getByRole('button', { name: 'Online payment', exact: true }).click();
      const payment = page.getByRole('group', { name: 'Payment method', exact: true });
      await expect(payment.getByRole('radio', { name: 'Card', exact: true })).toBeChecked();
      expect(await payment.locator('label').allTextContents()).toEqual(expected);
    }
    await page.getByRole('group', { name: 'Payment method', exact: true }).getByText(wallet, { exact: true }).click();
    await expect(page.getByRole('radio', { name: wallet, exact: true })).toBeChecked();
    await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeEnabled();
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });
}

test.describe('a used-up bundle', () => {
  const ended = (over: Record<string, unknown> = {}) => ({ id: usageEntitlementId, reason: 'data', allowance_type: 'metered', byte_limit: '5000000000', validity_seconds: 604800, endedAt: new Date().toISOString(), nextReady: false, ...over });
  type End = { running: boolean; ended: ReturnType<typeof ended> | null };
  /** What the service answers can change during a test, also to a refusal; `asked` counts how often it was asked. */
  async function customer(page: Page, baseURL: string, end: End | number, { platform = 'ios' as 'ios' | 'android', known = true } = {}) {
    const state = { end: typeof end === 'number' ? { running: true, ended: null } as End : end, refused: typeof end === 'number' ? end : 0, asked: 0 }, now = new Date().toISOString(), later = new Date(Date.now() + 86400_000).toISOString();
    // The balance and the pop-up come from one ledger, so they agree.
    const balance = () => state.end.running ? { ...usageSnapshot('0'), connectivity: 'recent_accounting', session: { grantId: '33333333-3333-4333-8333-333333333333', entitlementId: usageEntitlementId, siteId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', nasId: null, state: 'active', connected: true, issuedAt: now, deadline: later, lastAccountingAt: now, reservedBytes: '0', chargedBytes: '0', reservationOutstandingBytes: '0', disconnectRequested: false, accountingAnomaly: false, accountingStale: false } }
      : state.end.ended?.nextReady ? usageSnapshot('0', { queuedBytes: '5000000000' }) : usageSnapshot('5000000000');
    if (known) await page.addInitScript(() => localStorage.setItem('pasofi.accountKnown', '1'));
    await nativeBridge(page, request => {
      const path = request.path.split('?')[0].replace('/api/v2/', '/api/');
      if (path === '/api/ended-bundle') { state.asked++; return state.refused ? reply({ error: 'refused' }, state.refused) : reply({ customerId, ...state.end }); }
      if (path === '/api/capabilities') return reply({ ...capabilities, networkAccess: true });
      if (path === '/api/bundles') return reply({ products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
      if (path === '/api/session') return reply({ customerId, guest: false });
      if (path === '/api/sites') return reply({ sites: [], purchaseContext: purchaseContext([]) });
      if (path === '/api/usage') return reply(request.path.includes('view=activity') ? accountActivity(customerId) : balance());
      if (path === '/api/access') return reply({ customerId, entitlements: [], hasMore: false, nextOffset: null });
      if (path === '/api/orders') return reply({ customerId, orders: [] });
      if (path === '/api/network/sites') return reply({ accessPoints: [] });
      if (path === '/api/network/session') return reply({ customerId, session: null, purchaseContext: purchaseContext([]) });
      if (path === '/api/vouchers/redeem') return reply({ entitlementId: '99999999-9999-4999-8999-999999999999', replayed: false });
      return reply({ error: 'unexpected_request' }, 404);
    }, { platform, authenticate: async () => ({ opened: true }) });
    await page.goto(baseURL);
    return state;
  }
  const popUp = (page: Page) => page.getByRole('dialog', { name: 'Your bundle is used up' });
  const settled = async (page: Page, state: { asked: number }, times = 1) => { await expect.poll(() => state.asked).toBeGreaterThanOrEqual(times); await page.waitForTimeout(150); };

  for (const platform of ['ios', 'android'] as const) test(`${platform} is told once, with the way back online`, async ({ page, configuredBaseURL }, info) => {
    const state = await customer(page, configuredBaseURL, { running: false, ended: ended() }, { platform });
    await expect(popUp(page)).toContainText('You have used all the data of 5 GB · 7 days.');
    await expect(popUp(page).getByRole('heading')).toBeFocused();
    for (const [width, height] of [[320, 568], [390, 844], [768, 1024]]) {
      await page.setViewportSize({ width, height });
      const box = (await popUp(page).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width); expect(box.y).toBeGreaterThanOrEqual(0); expect(box.y + box.height).toBeLessThanOrEqual(height);
      await page.screenshot({ path: info.outputPath(`used-up-${platform}-${width}x${height}.png`) });
    }
    await popUp(page).getByRole('button', { name: 'Buy another bundle' }).click();
    await expect(popUp(page)).toBeHidden();
    await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles' })).toHaveAttribute('aria-current', 'page');
    await page.reload(); await settled(page, state, 2); await expect(popUp(page)).toBeHidden();
  });

  test('Android Back closes only the pop-up', async ({ page, configuredBaseURL }) => {
    await page.clock.install();
    const state = await customer(page, configuredBaseURL, { running: true, ended: null }, { platform: 'android' });
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles' }).click(); await settled(page, state);
    state.end = { running: false, ended: ended() };
    await page.clock.runFor(31_000); await expect(popUp(page)).toBeVisible();
    await page.evaluate(() => (window as any).__pressBack());
    await expect(popUp(page)).toBeHidden();
    await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles' })).toHaveAttribute('aria-current', 'page');
  });

  test('its voucher and Connect buttons open those screens, which it never covers', async ({ page, configuredBaseURL }) => {
    const state = await customer(page, configuredBaseURL, { running: false, ended: ended({ reason: 'time', allowance_type: 'time_only', byte_limit: null, validity_seconds: 86400 }) });
    await expect(popUp(page)).toContainText('The time is over for Unlimited data · 1 day.');
    await popUp(page).getByRole('button', { name: 'Redeem voucher' }).click();
    await expect(page.getByRole('heading', { name: 'Redeem a voucher' })).toBeVisible(); await expect(popUp(page)).toBeHidden();
    state.end = { running: false, ended: ended({ id: orderId, nextReady: true }) };
    await page.reload(); await expect(popUp(page)).toContainText('Your next bundle is ready.');
    await popUp(page).getByRole('button', { name: 'Connect to Wi-Fi' }).click();
    await expect(page.getByRole('heading', { name: /Connect to Wi-Fi|Hotspot connection/ }).first()).toBeVisible(); await expect(popUp(page)).toBeHidden();
  });

  test('an end held back while the customer connects is not told once the next bundle runs', async ({ page, configuredBaseURL }) => {
    const state = await customer(page, configuredBaseURL, { running: true, ended: null }); await settled(page, state);
    state.end = { running: false, ended: ended({ nextReady: true }) }; const before = state.asked;
    await page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click(); await settled(page, state, before + 1); await expect(popUp(page)).toBeHidden();
    state.end = { running: true, ended: null };
    await page.getByRole('button', { name: 'Check connection' }).click(); await expect(page.locator('.connection-state')).toHaveText('Your bundle is in use');
    await page.getByRole('button', { name: 'PasoFi home' }).click(); await expect(page.locator('.connection-state')).toHaveCount(0); await expect(popUp(page)).toBeHidden();
  });

  for (const platform of ['ios', 'android'] as const) test(`${platform} on the Connect screen is told of a bundle that ran out there, though the next one is ready`, async ({ page, configuredBaseURL }) => {
    await page.clock.install();
    const state = await customer(page, configuredBaseURL, { running: true, ended: null }, { platform }); await settled(page, state);
    await page.getByRole('main').getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
    await expect(page.locator('.connection-state')).toHaveText('Your bundle is in use'); await expect(popUp(page)).toBeHidden();
    state.end = { running: false, ended: ended({ nextReady: true }) };
    await page.clock.runFor(31_000); await expect(popUp(page)).toContainText('Your next bundle is ready.');
    await popUp(page).getByRole('button', { name: 'Connect to Wi-Fi' }).click();
    await expect(popUp(page)).toBeHidden(); await expect(page.locator('.connection-state')).not.toHaveText('Your bundle is in use');
  });

  test('looking at vouchers changes nothing; a guest who redeems one is not told about the last bundle', async ({ page, configuredBaseURL }) => {
    const state = await customer(page, configuredBaseURL, { running: true, ended: null }); await settled(page, state);
    const redeem = page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true }), home = page.getByRole('button', { name: 'PasoFi home' });
    await redeem.click(); await expect(page.getByRole('heading', { name: 'Redeem a voucher' })).toBeVisible();
    state.end = { running: false, ended: ended({ nextReady: true }) }; await home.click(); await expect(popUp(page)).toContainText('Your next bundle is ready.');
    await page.reload(); await expect(popUp(page)).toBeVisible();
    // Redeemed: the customer knows, on this and every later visit, also when the service gave no answer at first.
    state.refused = 503; await page.reload(); await redeem.click();
    let before = state.asked; await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR'); await redeem.click();
    await expect(page.getByText('Voucher redeemed.', { exact: false })).toBeVisible(); await settled(page, state, before + 1);
    state.refused = 0;
    for (const _ of [1, 2]) { before = state.asked; await page.reload(); await settled(page, state, before + 1); await expect(popUp(page)).toBeHidden(); }
    // The end of the redeemed bundle is news again.
    state.end = { running: false, ended: ended({ id: orderId, nextReady: true }) };
    await page.reload(); await expect(popUp(page)).toBeVisible();
  });

  test('a voucher redeemed while a bundle runs is for later: the end of the running one is still told', async ({ page, configuredBaseURL }) => {
    const state = await customer(page, configuredBaseURL, { running: true, ended: null }); await settled(page, state);
    // The balance shows the running bundle, and the app is closed before the check has an answer.
    const redeem = page.getByRole('main').getByRole('button', { name: 'Redeem voucher', exact: true });
    await redeem.click(); state.refused = 503; await (await voucherField(page)).fill('ABCD-EFGH-JKLM-NPQR'); await redeem.click();
    await expect(page.getByText('Voucher redeemed.', { exact: false })).toBeVisible(); await expect(page.locator('.connection-state')).toHaveText('Your bundle is in use');
    await page.goto('about:blank'); state.refused = 0; state.end = { running: false, ended: ended({ nextReady: true }) };
    await page.goto(configuredBaseURL); await expect(popUp(page)).toContainText('Your next bundle is ready.');
  });

  /** Enlarges every text, as a phone set to large text does, and names what is then cut or lies over its neighbour. */
  const spoiltAt = (page: Page, scale: number) => popUp(page).evaluate((dialog, scale) => {
    const parts = [dialog, ...dialog.querySelectorAll<HTMLElement>('*')], sizes = parts.map(part => parseFloat(getComputedStyle(part).fontSize));
    parts.forEach((part, index) => { part.style.fontSize = `${sizes[index] * scale}px`; });
    const blocks = [...dialog.children] as HTMLElement[], boxes = blocks.map(block => block.getBoundingClientRect());
    return [...[dialog, ...blocks].filter(block => block.scrollWidth > block.clientWidth), ...blocks.filter((block, index) => block.scrollHeight > block.clientHeight || index > 0 && boxes[index].top < boxes[index - 1].bottom)].map(block => block.textContent);
  }, scale);
  for (const [width, height, scale] of [[360, 640, 1.5], [360, 640, 2], [320, 568, 2]]) test(`text at ${scale * 100} percent on a ${width} pixel wide phone is neither cut nor covered`, async ({ page, configuredBaseURL }, info) => {
    await customer(page, configuredBaseURL, { running: false, ended: ended({ reason: 'time', allowance_type: 'time_only', byte_limit: null, validity_seconds: 1800 }) });
    await page.setViewportSize({ width, height });
    await expect(popUp(page)).toContainText('The time is over for Unlimited data · 30 minutes.');
    expect(await spoiltAt(page, scale)).toEqual([]);
    await page.screenshot({ path: info.outputPath(`used-up-${width}-${scale}.png`) });
    const box = (await popUp(page).boundingBox())!; expect(box.y).toBeGreaterThanOrEqual(0); expect(box.y + box.height).toBeLessThanOrEqual(height);
    const close = popUp(page).getByRole('button', { name: 'Close' }); await close.scrollIntoViewIfNeeded(); await expect(close).toBeInViewport({ ratio: 1 });
  });

  test('a phone without a customer is never asked about, and a refusal stays silent', async ({ page, browser, configuredBaseURL }) => {
    const visitor = await customer(page, configuredBaseURL, { running: false, ended: ended() }, { known: false });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible(); await page.waitForTimeout(400); expect(visitor.asked).toBe(0);
    for (const status of [401, 404, 503]) {
      const other = await browser.newPage(), state = await customer(other, configuredBaseURL, status);
      await settled(other, state); await expect(popUp(other)).toBeHidden(); await expect(other.getByRole('heading', { level: 1 })).toBeVisible(); await other.close();
    }
  });
});
