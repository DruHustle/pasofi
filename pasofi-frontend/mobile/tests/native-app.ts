import { test as base, expect, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';

// The installed app with a made-up service behind it, for the specs that need one.
// Only the Capacitor boundary is synthetic. Like the native transport, it stops
// other requests while the session changes.
export const apiOrigin = 'https://api.pamofi.test';
export const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff', attemptId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
export const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Synthetic location' };
export type Sent = { path: string; method: string; data?: string; idempotencyKey?: string };
/** `opens`: the answer of a voucher code that brought another guest back. */
export type Reply = { status: number; data: unknown; opens?: boolean };
export const reply = (data: unknown, status = 200): Reply => ({ status, data });
export const capabilities = { demo: false, paymentMode: 'production', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true,
  staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: true, nativeCustomerApiVersion: 1 };
export const products = [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }, { id: 'plus', price_minor: 300, currency: 'USD', byte_limit: '9000000000', validity_seconds: 604800 }];
export const card = { enabled: true, methods: [{ code: 'STRIPE_CARD', name: 'Card', currency: 'USD', minMinor: 100, maxMinor: 50000 }] };
export const inFuture = (ms: number) => new Date(Date.now() + ms).toISOString();
export const order = { id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800, status: 'awaiting_payment', purchase_mode: 'checkout', created_at: inFuture(-60_000), quote_expires_at: inFuture(900_000) };
export const statusOf = (attempts: { state: string; failureCode?: string | null }[], more: Record<string, unknown> = {}) =>
  ({ order, attempts: attempts.map(attempt => ({ id: attemptId, provider: 'STRIPE_CARD', ...attempt })), entitlementId: null, entitlementRevokedAt: null, fulfillmentState: 'unconfirmed', safeToRequote: false, simulation: false, ...more });

export const test = base.extend<{}, { appURL: string }>({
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

export function account({ path, method }: Sent): Reply {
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
export type Options = { platform?: 'ios' | 'android'; launchUrl?: string; routerSheet?: boolean; nearby?: boolean | 'silent' | 'broken'; hotspot?: string };
export async function nativeApp(page: Page, respond: (request: Sent) => Reply | null | Promise<Reply | null> = () => null, { platform = 'android', launchUrl, routerSheet = false, nearby, hotspot }: Options = {}) {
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
