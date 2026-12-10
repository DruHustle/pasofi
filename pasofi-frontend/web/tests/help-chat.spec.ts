import { test, expect, type Locator, type Page, type Route } from '@playwright/test';
import { characterCount, helpChatAnswer, helpChatHistory, limitQuestion, type HelpTurn } from '../src/help-chat';

type ChatReply = { status?: number; body: unknown; headers?: Record<string, string> };
type Posted = { message: string; history: { role: string; content: string }[] };
const answer = (text = 'A voucher adds the published bundle to your account.') => ({ version: 1, mode: 'ai', answer: text,
  sources: [{ id: 'voucher-redemption', question: 'How do I use a voucher?' }] });

async function fixture(page: Page, options: { available?: boolean; post?: (body: Posted) => ChatReply | Promise<ChatReply>; holdAvailability?: Promise<void> } = {}) {
  const state = { available: options.available !== false, availabilityFails: false, availabilityReads: 0, posts: [] as Posted[], requests: [] as { path: string; method: string; cookie?: string }[] };
  const fulfill = (route: Route, body: unknown, status = 200, headers?: Record<string, string>) => route.fulfill({ status, json: body, headers });
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname, headers = await request.allHeaders();
    state.requests.push({ path, method: request.method(), cookie: headers.cookie });
    if (path === '/api/help/chat/availability') {
      state.availabilityReads++; await options.holdAvailability;
      if (state.availabilityFails) return fulfill(route, { error: 'service_unavailable' }, 503);
      return fulfill(route, { version: 1, available: state.available });
    }
    if (path === '/api/help/chat' && request.method() === 'POST') {
      const body = request.postDataJSON() as Posted; state.posts.push(body);
      const result = options.post ? await options.post(body) : { body: answer() };
      return fulfill(route, result.body, result.status, result.headers);
    }
    if (request.method() !== 'GET') return fulfill(route, { error: 'unexpected_mutation' }, 405);
    if (path === '/api/capabilities') return fulfill(route, { demo: false, paymentMode: 'disabled', paymentCheckout: false, staffSales: false, networkAccess: false, vouchers: false, receiptPairing: false });
    if (path === '/api/bundles') return fulfill(route, { products: [], candidate: false });
    if (path === '/api/help') return fulfill(route, { articles: [{ question: 'Reviewed FAQ', answer: 'Reviewed local guidance remains available.' }] });
    if (path === '/api/onesa/availability') return fulfill(route, { origin: new URL(request.url()).origin });
    return fulfill(route, { error: 'not_authenticated' }, 401);
  });
  return state;
}

// Capture a real viewport in two useful positions. A tall element screenshot
// expands its clipping region and can composite fixed navigation over content
// that was not actually behind it in the original viewport.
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

for (const width of [320, 1280]) test('guest AI conversation keeps plain text, bounded history and no session cookies at ' + width + 'px', async ({ page, baseURL }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  await page.context().addCookies([{ name: 'pasofi_test_session', value: 'synthetic-cookie', url: baseURL! }]);
  const literal = 'Use a voucher. <b>Plain text</b> https://example.test/not-a-link';
  const state = await fixture(page, { post: () => ({ body: answer(literal) }) });
  await page.goto('/#help');
  const chat = page.getByRole('region', { name: 'Ask PasoFi', exact: true });
  const input = chat.getByRole('textbox', { name: 'Your PasoFi question', exact: true });
  await expect(input).toBeEnabled();
  await expect(chat).toContainText('Messages are sent to Onesa AI.');
  await viewportEvidence(page, chat.locator('.help-chat-header'), [chat.getByRole('heading', { name: 'Ask PasoFi', exact: true }), chat.locator('.help-chat-intro'), chat.locator('.help-chat-privacy')], testInfo.outputPath('ai-help-intro-' + width + '.png'));
  await chat.getByRole('button', { name: 'How do I use a voucher?', exact: true }).click();
  await expect(input).toBeFocused(); await expect(input).toHaveValue('How do I use a voucher?');
  expect(state.posts).toHaveLength(0);
  for (let index = 0; index < 4; index++) {
    await input.fill('Question about PasoFi ' + index);
    await chat.getByRole('button', { name: 'Send question', exact: true }).click();
    await expect(chat.locator('.help-chat-message-assistant')).toHaveCount(index + 1);
    expect(state.posts[index]).toEqual({ message: 'Question about PasoFi ' + index,
      history: Array.from({ length: index }, (_, prior) => [{ role: 'user', content: 'Question about PasoFi ' + prior }, { role: 'assistant', content: literal }]).flat() });
  }
  await expect(chat.getByRole('log')).toContainText(literal);
  await expect(chat.getByRole('log').locator('b,a,script')).toHaveCount(0);
  await expect(chat.getByText('Related help', { exact: true })).toHaveCount(4);
  await expect(chat.getByRole('link', { name: 'Chat on WhatsApp', exact: true })).toHaveAttribute('href', 'https://wa.me/263715092221');
  await expect(chat.getByRole('link', { name: 'Chat on WhatsApp', exact: true })).toHaveText('Chat on WhatsApp');
  await expect(chat.locator('.help-chat-contact')).not.toContainText(/\+?263[\s-]*715[\s-]*092[\s-]*221/);
  await expect(page.getByText('Reviewed FAQ', { exact: true })).toBeVisible();
  expect(state.requests.filter(request => request.path.startsWith('/api/help/chat')).every(request => !request.cookie)).toBe(true);
  expect(state.requests.find(request => request.path === '/api/capabilities')?.cookie).toContain('pasofi_test_session=synthetic-cookie');
  expect(state.requests.filter(request => request.method !== 'GET').map(request => request.path)).toEqual(Array(4).fill('/api/help/chat'));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  for (const control of [input, chat.getByRole('button', { name: 'Send question', exact: true })]) {
    const box = await control.boundingBox(); expect(box!.height).toBeGreaterThanOrEqual(44);
  }
  await input.focus(); await expect(input).toBeFocused();
  const latestAnswer = chat.locator('.help-chat-message-assistant').last();
  await viewportEvidence(page, latestAnswer, [latestAnswer, input, chat.getByRole('button', { name: 'Send question', exact: true }), chat.getByRole('link', { name: 'Chat on WhatsApp', exact: true })], testInfo.outputPath('ai-help-conversation-' + width + '.png'));
  await expect(input).toBeFocused();
});

test('Help without AI chat shows only the WhatsApp contact card', async ({ page }) => {
  const state = await fixture(page, { available: false });
  await page.goto('/#help');
  const card = page.getByRole('region', { name: 'Need a hand?', exact: true });
  await expect(card.getByText('Message PasoFi on WhatsApp for help with bundles, vouchers or your account.', { exact: true })).toBeVisible();
  await expect(card.getByRole('link', { name: 'Chat on WhatsApp', exact: true })).toHaveAttribute('href', 'https://wa.me/263715092221');
  await expect.poll(() => state.availabilityReads).toBeGreaterThan(0);
  await expect(page.getByRole('region', { name: 'Ask PasoFi', exact: true })).toHaveCount(0);
  await expect(card).not.toContainText(/\bAI\b|assistant/i);
  await expect(card.getByRole('textbox')).toHaveCount(0);
  await expect(card.getByRole('button')).toHaveCount(0);
  await expect(page.getByText('Reviewed FAQ', { exact: true })).toBeVisible();
  expect(state.posts).toHaveLength(0);
});

test('the contact card shows while the first check runs, then AI chat replaces it', async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const state = await fixture(page, { holdAvailability: held });
  await page.goto('/#help');
  await expect.poll(() => state.availabilityReads).toBeGreaterThan(0);
  await expect(page.getByRole('region', { name: 'Need a hand?', exact: true })).toBeVisible();
  await expect(page.getByText('Checking AI chat availability…')).toHaveCount(0);
  release();
  const chat = page.getByRole('region', { name: 'Ask PasoFi', exact: true });
  await expect(chat.getByRole('textbox')).toBeEnabled();
  await expect(page.getByRole('region', { name: 'Need a hand?', exact: true })).toHaveCount(0);
});

test('a failed AI check keeps reviewed Help and WhatsApp without generating a substitute answer', async ({ page }) => {
  const state = await fixture(page, { post: () => ({ status: 503, body: { error: 'help_chat_unavailable' } }) });
  state.availabilityFails = true;
  await page.goto('/#help');
  const chat = page.getByRole('region', { name: 'Ask PasoFi', exact: true });
  await expect(chat.getByText('AI chat is unavailable right now. You can still use the FAQs or contact PasoFi on WhatsApp.', { exact: true })).toBeVisible();
  await expect(chat.getByRole('textbox')).toHaveCount(0);
  await expect(chat.getByRole('link', { name: 'Chat on WhatsApp', exact: true })).toBeVisible();
  expect(state.posts).toHaveLength(0);
  state.availabilityFails = false;
  await chat.getByRole('button', { name: 'Check AI availability', exact: true }).click();
  await chat.getByRole('textbox').fill('How can I use a voucher?');
  await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await expect(chat.getByRole('alert')).toContainText('The AI assistant is unavailable right now.');
  await expect(chat.locator('.help-chat-message-assistant')).toHaveCount(0);
  await expect(chat.getByRole('button', { name: 'Retry question', exact: true })).toBeDisabled();
  expect(state.posts).toHaveLength(1);
});

test('rate limit survives clearing with a visible cooldown and no automatic retry', async ({ page }) => {
  await page.clock.install();
  let limited = true;
  const state = await fixture(page, { post: () => limited ? { status: 429, body: { error: 'help_chat_rate_limited' }, headers: { 'Retry-After': '2' } } : { body: answer() } });
  await page.goto('/#help');
  const chat = page.getByRole('region', { name: 'Ask PasoFi', exact: true });
  await chat.getByRole('textbox').fill('When does my bundle start?');
  await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await expect(chat.getByRole('alert')).toContainText('Too many questions');
  await expect(chat.getByRole('button', { name: 'Retry question', exact: true })).toBeDisabled();
  await chat.getByRole('button', { name: 'Clear chat', exact: true }).click();
  await expect(chat.getByRole('log')).toHaveCount(0);
  await chat.getByRole('textbox').fill('How do vouchers work?');
  await expect(chat.getByText(/Please wait before sending another question/)).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Send question', exact: true })).toBeDisabled();
  limited = false; await page.clock.fastForward(2100);
  await expect(chat.getByRole('button', { name: 'Send question', exact: true })).toBeEnabled();
  expect(state.posts).toHaveLength(1);
  await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await expect(chat.locator('.help-chat-message-assistant')).toHaveCount(1);
  expect(state.posts[1].history).toEqual([]);
});

test('explicit retry resends only the failed question and its completed history', async ({ page }) => {
  let attempts = 0;
  const state = await fixture(page, { post: () => ++attempts === 2
    ? { status: 502, body: { error: 'upstream_unavailable' } } : { body: answer() } });
  await page.goto('/#help');
  const chat = page.getByRole('region', { name: 'Ask PasoFi', exact: true });
  for (const question of ['How do I use a voucher?', 'When does my bundle start?']) {
    await chat.getByRole('textbox').fill(question);
    await chat.getByRole('button', { name: 'Send question', exact: true }).click();
    if (question.startsWith('How')) await expect(chat.locator('.help-chat-message-assistant')).toHaveCount(1);
  }
  await expect(chat.getByRole('alert')).toContainText('could not answer right now');
  expect(state.posts).toHaveLength(2);
  await chat.getByRole('button', { name: 'Retry question', exact: true }).click();
  await expect(chat.locator('.help-chat-message-assistant')).toHaveCount(2);
  await expect(chat.locator('.help-chat-message-user')).toHaveCount(2);
  expect(state.posts).toHaveLength(3);
  expect(state.posts[2]).toEqual(state.posts[1]);
  expect(state.posts[2].history).toEqual([{ role: 'user', content: 'How do I use a voucher?' }, { role: 'assistant', content: answer().answer }]);
});

test('cancel, clear and leaving Help ignore late answers from a non-cooperative transport', async ({ page }) => {
  await fixture(page);
  await page.addInitScript(() => {
    const runtime = window as any, original = window.fetch;
    runtime.pendingHelpAnswers = [];
    window.fetch = (input, init) => new URL(String(input), location.href).pathname === '/api/help/chat' && init?.method === 'POST'
      ? new Promise<Response>(resolve => { runtime.pendingHelpAnswers.push((answer: string) => resolve(new Response(JSON.stringify({ version: 1, mode: 'ai', answer }), { headers: { 'Content-Type': 'application/json' } }))); })
      : original(input, init);
  });
  await page.goto('/#help');
  const chat = page.getByRole('region', { name: 'Ask PasoFi', exact: true });
  const input = chat.getByRole('textbox');
  const finish = async () => {
    await page.evaluate(() => (window as any).pendingHelpAnswers.shift()('Late answer must stay absent'));
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await expect(page.getByText('Late answer must stay absent', { exact: true })).toHaveCount(0);
  };
  await input.fill('First question'); await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await chat.getByRole('button', { name: 'Cancel answer', exact: true }).click();
  await expect(input).toHaveValue('First question'); await expect(input).toBeFocused(); await finish();
  await input.fill('Second question'); await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await chat.getByRole('button', { name: 'Clear chat', exact: true }).click();
  await expect(chat.getByRole('log')).toHaveCount(0); await finish();
  await input.fill('Third question'); await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await page.getByRole('link', { name: 'Onesa PasoFi', exact: true }).click(); await finish();
  await page.getByRole('button', { name: 'Help', exact: true }).click();
  await expect(chat.getByRole('textbox')).toHaveValue(''); await expect(chat.getByRole('log')).toHaveCount(0);
});

test('chat keeps its own 30 second deadline without an automatic retry', async ({ page }) => {
  await page.clock.install();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const state = await fixture(page, { post: async () => { await held; return { body: answer() }; } });
  await page.goto('/#help');
  const chat = page.getByRole('region', { name: 'Ask PasoFi', exact: true });
  await chat.getByRole('textbox').fill('Explain vouchers');
  await chat.getByRole('button', { name: 'Send question', exact: true }).click();
  await expect.poll(() => state.posts.length).toBe(1);
  try {
    await page.clock.fastForward(11_000);
    await expect(chat.getByRole('button', { name: 'Cancel answer', exact: true })).toBeVisible();
    await page.clock.fastForward(19_100);
    await expect(chat.getByRole('alert')).toContainText('took too long');
    expect(state.posts).toHaveLength(1);
  } finally { release(); }
});

test('availability retains the existing 10 second read deadline', async ({ page }) => {
  await page.clock.install();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const state = await fixture(page, { holdAvailability: held });
  await page.goto('/#help');
  const chat = page.getByRole('region', { name: 'Ask PasoFi', exact: true });
  await expect.poll(() => state.availabilityReads).toBeGreaterThan(0);
  try {
    await page.clock.fastForward(10_100);
    await expect(chat.getByText('AI chat is unavailable right now. You can still use the FAQs or contact PasoFi on WhatsApp.', { exact: true })).toBeVisible();
    expect(state.posts).toHaveLength(0);
  } finally { release(); }
});

test('contract model keeps the most recent complete pairs inside message and Unicode request bounds', () => {
  const turns: HelpTurn[] = Array.from({ length: 5 }, (_, id) => ({ id, question: 'Question' + id, answer: 'Answer' + id, status: 'complete' }));
  turns.push({ id: 6, question: 'Unanswered', status: 'cancelled' });
  expect(helpChatHistory(turns, 'Next')).toEqual(turns.slice(2, 5).flatMap(turn => [{ role: 'user', content: turn.question }, { role: 'assistant', content: turn.answer }]));
  const longTurns: HelpTurn[] = [1, 2].map(id => ({ id, question: '😀'.repeat(1000), answer: 'あ'.repeat(4000), status: 'complete' }));
  const history = helpChatHistory(longTurns, '😀'.repeat(1000));
  expect(history).toHaveLength(2);
  expect(history.reduce((sum, item) => sum + characterCount(item.content), 1000)).toBe(6000);
  expect(characterCount(limitQuestion('😀'.repeat(1001)))).toBe(1000);
});

test('contract model rejects fake fallback modes and malformed related help without interpreting answer markup', () => {
  expect(helpChatAnswer(answer('<b>plain text</b>')).answer).toBe('<b>plain text</b>');
  expect(helpChatAnswer(answer('😀'.repeat(4000))).answer.length).toBe(8000);
  for (const value of [{ ...answer(), mode: 'faq' }, answer('x'.repeat(4001)), answer(' '), { ...answer(), sources: [{ id: 'javascript:unsafe', question: 'Bad source' }] }]) {
    expect(() => helpChatAnswer(value)).toThrow('invalid_help_chat_response');
  }
});
