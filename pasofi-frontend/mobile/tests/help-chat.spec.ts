import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const apiOrigin = 'https://api.pamofi.test';
type NativeRequest = { requestId: string; path: string; method: string; data?: string; responseType: string };
type NativeReply = { status: number; data: unknown; contentType: string; retryAfterMs?: number };
type Posted = { message: string; history: { role: string; content: string }[] };
const reply = (data: unknown, status = 200): NativeReply => ({ status, data, contentType: 'application/json' });
const answer = (text = 'Use the voucher guidance in Help.') => ({ version: 1, mode: 'ai', answer: text,
  sources: [{ id: 'voucher-redemption', question: 'How do I use a voucher?' }] });
const capabilities = { demo: false, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true,
  staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: true, nativeCustomerApiVersion: 1 };
const defaultReply = (request: Pick<NativeRequest, 'path'>) => request.path === '/api/capabilities' ? reply(capabilities)
  : request.path === '/api/bundles' ? reply({ products: [] }) : reply({ error: 'not_authenticated' }, 401);

const test = base.extend<{}, { configuredBaseURL: string }>({
  configuredBaseURL: [async ({}, use) => {
    const port = await new Promise<number>((resolve, reject) => {
      const socket = createServer(); socket.once('error', reject); socket.listen(0, '127.0.0.1', () => {
        const address = socket.address(); if (!address || typeof address === 'string') return reject(Error('No loopback address'));
        socket.close(error => error ? reject(error) : resolve(address.port));
      });
    });
    const directory = fileURLToPath(new URL('../', import.meta.url));
    const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      { cwd: directory, env: { ...process.env, VITE_PAMOFI_API_BASE_URL: apiOrigin }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; server.stdout.on('data', data => { output = (output + data).slice(-4000); }); server.stderr.on('data', data => { output = (output + data).slice(-4000); });
    const origin = `http://127.0.0.1:${port}`;
    try {
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        if (server.exitCode !== null) throw Error(`Help test preview exited: ${output}`);
        try { if ((await fetch(origin)).ok) { ready = true; break; } } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!ready) throw Error(`Help test preview unavailable: ${output}`);
      await use(origin);
    } finally {
      server.kill('SIGTERM');
      await new Promise<void>(resolve => { if (server.exitCode !== null) return resolve(); const timer = setTimeout(() => { server.kill('SIGKILL'); resolve(); }, 3000); server.once('exit', () => { clearTimeout(timer); resolve(); }); });
    }
  }, { scope: 'worker' }],
});

// Mock only the Capacitor boundary: production API deadlines, cancellation,
// response validation and Help rendering all execute. Platform cookie policy
// remains covered by the independent Swift/Java transport tests.
async function nativeBridge(page: Page, handler: (request: NativeRequest) => NativeReply | Promise<NativeReply>) {
  const requests: NativeRequest[] = [], cancelled: string[] = [];
  await page.exposeFunction('__helpNativeApi', async (method: string, input: Record<string, unknown>) => {
    if (method === 'availability') return { requestId: input.requestId, configured: true, origin: apiOrigin, protocol: 1 };
    if (method === 'cancel') { cancelled.push(String(input.requestId)); return { requestId: input.requestId }; }
    if (method === 'request') { const request = input as NativeRequest; requests.push(request); return { requestId: input.requestId, ...await handler(request) }; }
    throw Error('Unexpected native operation');
  });
  await page.addInitScript(({ apiOrigin }) => {
    const runtime = window as any;
    let listener = 0;
    runtime.CapacitorCustomPlatform = { name: 'ios' };
    runtime.helpNativeSettled = [];
    runtime.Capacitor = {
      PluginHeaders: [
        { name: 'PasoFiCustomerApi', methods: [...['availability', 'request', 'cancel', 'accountHandoffReturnState', 'acknowledgeAccountHandoffReturn', 'removeListener'].map(name => ({ name, rtype: 'promise' })), { name: 'addListener', rtype: 'callback' }] },
        { name: 'App', methods: [{ name: 'getLaunchUrl', rtype: 'promise' }, { name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' }] },
      ],
      nativeCallback: () => String(++listener),
      nativePromise: async (plugin: string, method: string, input: Record<string, unknown>) => {
        if (method === 'removeListener' || (plugin === 'App' && method === 'getLaunchUrl')) return;
        if (plugin !== 'PasoFiCustomerApi') throw Error('Unexpected native plugin');
        if (method === 'accountHandoffReturnState') return { eventId: null };
        if (method === 'acknowledgeAccountHandoffReturn') return;
        try { return await runtime.__helpNativeApi(method, input); }
        finally { if (method === 'request') runtime.helpNativeSettled.push(input.requestId); }
      },
    };
    runtime.browserApiFetches = 0;
    const original = window.fetch;
    window.fetch = (input, init) => {
      if (String(input).startsWith(apiOrigin)) { runtime.browserApiFetches++; return Promise.reject(Error('Unexpected browser API fallback')); }
      return original(input, init);
    };
  }, { apiOrigin });
  return { requests, cancelled };
}

async function openHelp(page: Page, origin: string) {
  await page.goto(origin);
  await page.getByRole('banner').getByRole('button', { name: 'Help', exact: true }).click();
  return page.getByRole('region', { name: 'Ask PasoFi', exact: true });
}

// Keep fixed native navigation in its actual viewport while separately showing
// the introduction and the focused composer after a completed conversation.
async function viewportEvidence(page: Page, start: Locator, visible: Locator[], path: string) {
  const header = page.getByRole('banner');
  const top = await start.evaluate(node => node.getBoundingClientRect().top);
  const headerBottom = await header.evaluate(node => Math.max(0, node.getBoundingClientRect().bottom));
  await page.evaluate(delta => window.scrollBy({ top: delta, behavior: 'instant' }), top - headerBottom - 16);
  for (const item of visible) await expect(item).toBeInViewport({ ratio: 1 });
  await expect.poll(async () => {
    const bottom = await header.evaluate(node => Math.max(0, node.getBoundingClientRect().bottom));
    const navigation = await page.getByRole('navigation', { name: 'Main navigation', exact: true }).boundingBox();
    const viewport = page.viewportSize()!;
    return (await Promise.all(visible.map(async (item, index) => {
      const box = await item.boundingBox();
      const inside = !!box && box.x >= 0 && box.x + box.width <= viewport.width && box.y >= 0 && box.y + box.height <= viewport.height;
      const belowHeader = !!box && box.y >= bottom;
      const navigationClear = !box || !navigation || !(box.x < navigation.x + navigation.width && box.x + box.width > navigation.x && box.y < navigation.y + navigation.height && box.y + box.height > navigation.y);
      return inside && belowHeader && navigationClear ? null : { index, box, headerBottom: bottom, navigation, viewport, inside, belowHeader, navigationClear };
    }))).filter(Boolean);
  }).toEqual([]);
  await page.screenshot({ path });
}

for (const width of [320, 390]) test('native guest AI keeps bounded conversation and readable controls at ' + width + 'px', async ({ page, configuredBaseURL }, testInfo) => {
  await page.setViewportSize({ width, height: 840 });
  const posts: Posted[] = [];
  const literal = 'Read the voucher guidance. <b>Plain text</b> https://example.test/not-a-link';
  const state = await nativeBridge(page, request => {
    if (request.path === '/api/help/chat/availability') return reply({ version: 1, available: true });
    if (request.path === '/api/help/chat') { posts.push(JSON.parse(request.data!)); return reply(answer(literal)); }
    return defaultReply(request);
  });
  const chat = await openHelp(page, configuredBaseURL), input = chat.getByRole('textbox', { name: 'Your PasoFi question', exact: true });
  await expect(input).toBeEnabled();
  await expect(chat).toContainText('No sign-in is needed.');
  await expect(chat).toContainText('Messages are sent to Onesa AI.');
  await viewportEvidence(page, chat.locator('.help-chat-header'), [chat.getByRole('heading', { name: 'Ask PasoFi', exact: true }), chat.locator('.help-chat-intro'), chat.locator('.help-chat-privacy')], testInfo.outputPath('ai-help-native-intro-' + width + '.png'));
  await chat.getByRole('button', { name: 'How do I use a voucher?', exact: true }).click();
  await expect(input).toBeFocused(); expect(posts).toHaveLength(0);
  for (let index = 0; index < 4; index++) {
    await input.fill('PasoFi question ' + index);
    await chat.getByRole('button', { name: 'Send question', exact: true }).click();
    await expect(chat.locator('.help-chat-message-assistant')).toHaveCount(index + 1);
    expect(posts[index]).toEqual({ message: 'PasoFi question ' + index,
      history: Array.from({ length: index }, (_, prior) => [{ role: 'user', content: 'PasoFi question ' + prior }, { role: 'assistant', content: literal }]).flat() });
  }
  await expect(chat.getByRole('log')).toContainText(literal);
  await expect(chat.getByRole('log').locator('b,a,script')).toHaveCount(0);
  await expect(chat.getByText('Related help', { exact: true })).toHaveCount(4);
  await expect(page.getByRole('link', { name: 'Chat on WhatsApp', exact: true })).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Chat on WhatsApp', exact: true })).toHaveAttribute('href', 'https://wa.me/263715092221');
  await expect(chat.getByRole('link', { name: 'Chat on WhatsApp', exact: true })).toHaveText('Chat on WhatsApp');
  await expect(chat.locator('.help-chat-contact')).not.toContainText(/\+?263[\s-]*715[\s-]*092[\s-]*221/);
  expect(state.requests.filter(request => request.method !== 'GET').map(request => request.path)).toEqual(Array(4).fill('/api/help/chat'));
  expect(state.requests.filter(request => request.path.startsWith('/api/help/chat')).every(request => request.responseType === 'json')).toBe(true);
  expect(await page.evaluate(() => (window as any).browserApiFetches)).toBe(0);
  expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]))).not.toContain('PasoFi question');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  for (const control of [input, chat.getByRole('button', { name: 'Send question', exact: true })]) {
    const box = await control.boundingBox(); expect(box!.height).toBeGreaterThanOrEqual(44); expect(box!.width).toBeGreaterThanOrEqual(44);
  }
  await input.focus(); await expect(input).toBeFocused();
  const latestAnswer = chat.locator('.help-chat-message-assistant').last();
  await viewportEvidence(page, latestAnswer, [latestAnswer, input, chat.getByRole('button', { name: 'Send question', exact: true }), chat.getByRole('link', { name: 'Chat on WhatsApp', exact: true })], testInfo.outputPath('ai-help-native-' + width + '.png'));
  await expect(input).toBeFocused();
});

test('native unavailable chat offers an explicit check and never manufactures an answer', async ({ page, configuredBaseURL }) => {
  let available: boolean | null = null;
  const state = await nativeBridge(page, request => request.path === '/api/help/chat/availability' ? available === null ? reply({ error: 'unavailable' }, 503) : reply({ version: 1, available })
    : request.path === '/api/help/chat' ? reply({ error: 'help_chat_unavailable' }, 503) : defaultReply(request));
  const chat = await openHelp(page, configuredBaseURL);
  await expect(chat.getByText('AI chat is unavailable right now. You can still use the FAQs or contact PasoFi on WhatsApp.', { exact: true })).toBeVisible();
  await expect(chat.getByRole('textbox')).toHaveCount(0);
  await expect(chat.getByRole('link', { name: 'Chat on WhatsApp', exact: true })).toBeVisible();
  expect(state.requests.filter(request => request.method !== 'GET')).toHaveLength(0);
  available = true;
  await chat.getByRole('button', { name: 'Check AI availability', exact: true }).click();
  await chat.getByRole('textbox').fill('How can I use a voucher?');
  await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await expect(chat.getByRole('alert')).toContainText('The AI assistant is unavailable right now.');
  await expect(chat.locator('.help-chat-message-assistant')).toHaveCount(0);
  await expect(chat.getByRole('button', { name: 'Retry question', exact: true })).toBeDisabled();
  expect(state.requests.filter(request => request.method !== 'GET').map(request => request.path)).toEqual(['/api/help/chat']);
});

test('native rate limit stays visible after Clear and does not send an automatic retry', async ({ page, configuredBaseURL }) => {
  await page.clock.install();
  let limited = true;
  const posts: Posted[] = [];
  await nativeBridge(page, request => {
    if (request.path === '/api/help/chat/availability') return reply({ version: 1, available: true });
    if (request.path === '/api/help/chat') { posts.push(JSON.parse(request.data!)); return limited ? { ...reply({ error: 'help_chat_rate_limited' }, 429), retryAfterMs: 2000 } : reply(answer()); }
    return defaultReply(request);
  });
  const chat = await openHelp(page, configuredBaseURL);
  await chat.getByRole('textbox').fill('When does my bundle start?');
  await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await expect(chat.getByRole('alert')).toContainText('Too many questions');
  await chat.getByRole('button', { name: 'Clear chat', exact: true }).click();
  await expect(chat.getByRole('log')).toHaveCount(0);
  await chat.getByRole('textbox').fill('How do vouchers work?');
  await expect(chat.getByText(/Please wait before sending another question/)).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Send question', exact: true })).toBeDisabled();
  limited = false; await page.clock.fastForward(2100);
  await expect(chat.getByRole('button', { name: 'Send question', exact: true })).toBeEnabled();
  expect(posts).toHaveLength(1);
  await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await expect(chat.locator('.help-chat-message-assistant')).toHaveCount(1);
  expect(posts[1].history).toEqual([]);
});

test('native cancel, Clear and leaving Help cancel the bridge and ignore late answers', async ({ page, configuredBaseURL }) => {
  const pending: { request: NativeRequest; resolve: (value: NativeReply) => void }[] = [];
  const state = await nativeBridge(page, request => request.path === '/api/help/chat/availability' ? reply({ version: 1, available: true })
    : request.path === '/api/help/chat' ? new Promise<NativeReply>(resolve => { pending.push({ request, resolve }); }) : defaultReply(request));
  const chat = await openHelp(page, configuredBaseURL), input = chat.getByRole('textbox');
  const finish = async (index: number) => {
    pending[index].resolve(reply(answer('Late native answer must stay absent')));
    await expect.poll(() => page.evaluate(id => (window as any).helpNativeSettled.includes(id), pending[index].request.requestId)).toBe(true);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await expect(page.getByText('Late native answer must stay absent', { exact: true })).toHaveCount(0);
  };
  for (let index = 0; index < 3; index++) {
    await input.fill('Pending question ' + index); await chat.getByRole('button', { name: 'Send question', exact: true }).click();
    await expect.poll(() => pending.length).toBe(index + 1);
    if (index === 0) {
      await chat.getByRole('button', { name: 'Cancel answer', exact: true }).click();
      await expect(input).toHaveValue('Pending question 0'); await expect(input).toBeFocused();
    } else if (index === 1) {
      await chat.getByRole('button', { name: 'Clear chat', exact: true }).click();
      await expect(chat.getByRole('log')).toHaveCount(0);
    } else await page.getByRole('banner').getByRole('button', { name: 'PasoFi home', exact: true }).click();
    await expect.poll(() => state.cancelled.includes(pending[index].request.requestId)).toBe(true);
    await finish(index);
  }
  await page.getByRole('banner').getByRole('button', { name: 'Help', exact: true }).click();
  await expect(chat.getByRole('textbox')).toHaveValue(''); await expect(chat.getByRole('log')).toHaveCount(0);
  expect(pending.every(item => JSON.parse(item.request.data!).history.length === 0)).toBe(true);
});

test('native chat uses 30 seconds while availability keeps the existing 10 second deadline', async ({ page, configuredBaseURL }) => {
  await page.clock.install();
  const pending: { request: NativeRequest; resolve: (value: NativeReply) => void }[] = [];
  let holdAvailability = false;
  const state = await nativeBridge(page, request => {
    if (request.path === '/api/help/chat' || (holdAvailability && request.path === '/api/help/chat/availability')) return new Promise<NativeReply>(resolve => { pending.push({ request, resolve }); });
    return request.path === '/api/help/chat/availability' ? reply({ version: 1, available: true }) : defaultReply(request);
  });
  const chat = await openHelp(page, configuredBaseURL);
  await chat.getByRole('textbox').fill('Explain vouchers'); await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await expect.poll(() => pending.length).toBe(1);
  try {
    await page.clock.fastForward(11_000);
    await expect(chat.getByRole('button', { name: 'Cancel answer', exact: true })).toBeVisible();
    expect(state.cancelled).not.toContain(pending[0].request.requestId);
    await page.clock.fastForward(19_100);
    await expect(chat.getByRole('alert')).toContainText('took too long');
    await expect.poll(() => state.cancelled.includes(pending[0].request.requestId)).toBe(true);
    holdAvailability = true;
    await page.getByRole('banner').getByRole('button', { name: 'PasoFi home', exact: true }).click();
    await page.getByRole('banner').getByRole('button', { name: 'Help', exact: true }).click();
    await expect.poll(() => pending.some(item => item.request.path === '/api/help/chat/availability')).toBe(true);
    await page.clock.fastForward(10_100);
    await expect(chat.getByText('AI chat is unavailable right now. You can still use the FAQs or contact PasoFi on WhatsApp.', { exact: true })).toBeVisible();
    expect(state.requests.filter(request => request.path === '/api/help/chat')).toHaveLength(1);
  } finally { for (const item of pending) item.resolve(reply(item.request.path === '/api/help/chat' ? answer() : { version: 1, available: true })); }
});

test('mobile browser chat omits existing account cookies and keeps other fetch credentials unchanged', async ({ page, configuredBaseURL }) => {
  await page.context().addCookies([{ name: 'pasofi_test_session', value: 'synthetic-cookie', url: apiOrigin, secure: true, sameSite: 'None' }]);
  const requests: { path: string; cookie?: string }[] = [];
  await page.addInitScript(({ apiOrigin }) => {
    const runtime = window as any, original = window.fetch;
    runtime.helpBrowserRequests = [];
    window.fetch = (input, init) => {
      if (String(input).startsWith(apiOrigin)) runtime.helpBrowserRequests.push({ path: new URL(String(input)).pathname, credentials: init?.credentials });
      return original(input, init);
    };
  }, { apiOrigin });
  await page.route(apiOrigin + '/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname, incoming = await request.allHeaders();
    const headers = { 'Access-Control-Allow-Origin': configuredBaseURL, 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    requests.push({ path, cookie: incoming.cookie });
    const response = path === '/api/help/chat/availability' ? reply({ version: 1, available: true }) : path === '/api/help/chat' ? reply(answer()) : defaultReply({ path });
    return route.fulfill({ status: response.status, json: response.data, headers });
  });
  const chat = await openHelp(page, configuredBaseURL);
  await chat.getByRole('textbox').fill('Explain vouchers'); await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await expect(chat.locator('.help-chat-message-assistant')).toHaveCount(1);
  const fetches = await page.evaluate(() => (window as any).helpBrowserRequests) as { path: string; credentials: string }[];
  expect(fetches.filter(item => item.path.startsWith('/api/help/chat')).map(item => item.credentials)).toEqual(expect.arrayContaining(['omit']));
  expect(fetches.filter(item => item.path.startsWith('/api/help/chat')).every(item => item.credentials === 'omit')).toBe(true);
  expect(fetches.find(item => item.path === '/api/capabilities')?.credentials).toBe('include');
  expect(requests.filter(item => item.path.startsWith('/api/help/chat')).every(item => !item.cookie)).toBe(true);
  expect((await page.context().cookies(apiOrigin)).some(cookie => cookie.name === 'pasofi_test_session')).toBe(true);
});
