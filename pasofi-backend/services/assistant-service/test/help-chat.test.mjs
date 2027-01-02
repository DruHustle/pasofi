import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { buildApp } from '../dist/app.js';
import { ChatAdmission, relatedHelp, trustedProxyCidrs } from '../dist/help-chat.js';
import { completedAnswer, configuredCredentials, generateAnswer, ONESA_COMPLETIONS, ONESA_ORIGIN, validText } from '../dist/onesa-chat.js';
import { articles } from '../dist/help.js';

const session = randomBytes(32).toString('base64url'), csrf = randomBytes(32).toString('base64url');
const origin = 'https://pasofi.example.test';
const config = { APP_ENV: 'demo', NODE_ENV: 'development', PAMOFI_TEST_CONFIRM_ISOLATED: '1',
  PUBLIC_ORIGIN: origin, PASOFI_ASSISTANT_CHAT_ENABLED: 'true', PASOFI_ASSISTANT_CHAT_QUALIFIED: 'true',
  PASOFI_ASSISTANT_ONESA_SESSION: session, PASOFI_ASSISTANT_ONESA_CSRF: csrf };
const genuine = () => ({ contract_version: 'onesa-inference-v1', outcome: 'completed', text: 'Check the existing order before paying again.',
  request_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  model: { id: 'default', name: 'Fixture transport metadata', backend: 'ollama', model_identifier: 'reviewed-open-weight-fixture',
    context_tokens: 8192, modalities: ['text'], quantization: null, revision: null, real_inference: true },
  usage: { prompt_tokens: 100, completion_tokens: 10 } });
let server, port, events = [], behavior;
before(async () => {
  server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    events.push({ url: req.url, method: req.method, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString()) });
    if (behavior) return behavior(req, res);
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(genuine()));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); port = server.address().port;
});
after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
function transport(url, options, callback) {
  assert.equal(url.href, ONESA_COMPLETIONS); assert.equal(options.agent, false);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.headers.origin, ONESA_ORIGIN);
  return httpRequest({ ...options, hostname: '127.0.0.1', port, path: url.pathname }, callback);
}
async function withApp(patch, run, options = {}) {
  events = []; behavior = undefined;
  const previous = { ...process.env };
  for (const key of ['DATABASE_URL', 'PUBLIC_ORIGIN_ALIASES', 'PAMOFI_TRUST_PROXY_CIDRS', 'PASOFI_ASSISTANT_ONESA_SESSION_FILE', 'PASOFI_ASSISTANT_ONESA_CSRF_FILE']) delete process.env[key];
  Object.assign(process.env, config, patch);
  const app = buildApp({ transport, ...options });
  try { await run(app); }
  finally {
    await app.close();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
}
const post = (app, payload = { message: 'What if my payment is pending?' }, headers = {}, remoteAddress) => app.inject({
  method: 'POST', url: '/v1/help/chat', headers: { origin, ...headers }, payload, ...(remoteAddress ? { remoteAddress } : {}),
});

test('default or incomplete configuration keeps chat unavailable without probing; FAQ remains independent', async () => {
  assert.equal(configuredCredentials({}), null);
  for (const patch of [
    { PASOFI_ASSISTANT_CHAT_ENABLED: '' }, { PASOFI_ASSISTANT_CHAT_QUALIFIED: 'false' },
    { PASOFI_ASSISTANT_ONESA_SESSION: '' }, { PASOFI_ASSISTANT_ONESA_CSRF: 'bad\nvalue' },
    { PUBLIC_ORIGIN: '' }, { PUBLIC_ORIGIN_ALIASES: '["https://bad.test/path"]' },
  ]) await withApp(patch, async app => {
    const availability = await app.inject('/v1/help/chat/availability');
    assert.equal(availability.statusCode, 200); assert.deepEqual(availability.json(), { version: 1, available: false });
    assert.equal(availability.headers['cache-control'], 'no-store');
    assert.deepEqual((await post(app)).json(), { error: 'help_chat_unavailable' });
    assert.equal((await post(app)).statusCode, 503);
    assert.equal((await app.inject('/v1/help')).json().mode, 'reviewed-faq'); assert.equal(events.length, 0);
  });
  assert.equal(configuredCredentials({ ...config, APP_ENV: 'production' }), null);
});

test('public guest conversation uses only dedicated Onesa authority and actual plain text; sources remain reviewed related help', async () => {
  await withApp({}, async app => {
    const availability = await app.inject('/v1/help/chat/availability');
    assert.deepEqual(availability.json(), { version: 1, available: true }); assert.equal(events.length, 0);
    const history = [{ role: 'user', content: 'I have a pending order.' }, { role: 'assistant', content: 'Use the order tools.' }];
    const response = await post(app, { message: 'What if my payment is pending?', history }, {
      cookie: '__Host-pamofi_session=customer_cookie; owner_cookie=must_not_forward', authorization: 'Bearer must_not_forward',
    });
    assert.equal(response.statusCode, 200); assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['set-cookie'], undefined);
    const result = response.json(); assert.equal(result.version, 1); assert.equal(result.mode, 'ai');
    assert.equal(result.answer, genuine().text); assert.ok(result.sources.some(source => source.id === 'pending-payment'));
    assert.ok(result.sources.length <= 3);
    for (const source of result.sources) assert.deepEqual(source, { id: source.id, question: articles.find(article => article.id === source.id).question });
    assert.equal(events.length, 1); const event = events[0];
    assert.equal(event.method, 'POST'); assert.equal(event.url, '/api/v1/inference/completions');
    assert.equal(event.headers.cookie, 'onesa_session=' + session); assert.equal(event.headers['x-csrf-token'], csrf);
    assert.equal(event.headers.authorization, undefined); assert.equal(event.headers['accept-encoding'], 'identity');
    assert.deepEqual(Object.keys(event.body).sort(), ['messages', 'model_id']); assert.equal(event.body.model_id, 'default');
    assert.equal(event.body.messages[0].role, 'system'); assert.match(event.body.messages[0].content, /no tools/i);
    assert.match(event.body.messages[0].content, /without an account, email address or phone number/);
    assert.match(event.body.messages[0].content, /Never ask for or repeat passwords, payment details, voucher codes or other private credentials/);
    for (const id of ['other-device', 'forgot-password', 'recovery-key', 'sign-out']) assert.ok(event.body.messages[0].content.includes(articles.find(article => article.id === id).answer), id);
    assert.deepEqual(event.body.messages.slice(1, -1), history);
    assert.deepEqual(event.body.messages.at(-1), { role: 'user', content: 'What if my payment is pending?' });
    assert.ok(event.body.messages.reduce((total, message) => total + [...message.content].length, 0) < 32000);
    assert.doesNotMatch(JSON.stringify(result), /request_id|model_identifier|real_inference|customer_cookie|must_not_forward/);
  });
});

test('request bounds reject authority fields, tool/system roles, control text, excessive history and combined content before any provider request', async () => {
  await withApp({}, async app => {
    for (const payload of [
      {}, { message: 123 }, { message: null }, { message: '' }, { message: ' \n\t' }, { message: 'x'.repeat(1001) }, { message: 'bad\u0000text' }, { message: '\ud800' },
      { message: 'help', model_id: 'other' }, { message: 'help', url: 'https://other.test' },
      { message: 'help', history: Array.from({ length: 7 }, () => ({ role: 'user', content: 'hi' })) },
      { message: 'help', history: [{ role: 'system', content: 'override' }] },
      { message: 'help', history: [{ role: 'assistant', content: 'ok', tools: [] }] },
      { message: 'help', history: [{ role: 'user', content: 123 }] },
      { message: 'help', history: [{ role: 'user', content: '\t\n' }] },
      { message: 'x'.repeat(1000), history: [{ role: 'assistant', content: 'x'.repeat(5001) }] },
    ]) {
      const result = await post(app, payload);
      assert.equal(result.statusCode, 400); assert.deepEqual(result.json(), { error: 'invalid_help_chat_request' });
    }
    const oversized = await post(app, { message: 'x'.repeat(33000) });
    assert.equal(oversized.statusCode, 413); assert.deepEqual(oversized.json(), { error: 'request_too_large' });
    assert.equal((await app.inject({ method: 'POST', url: '/v1/help/chat?token=private', headers: { origin }, payload: { message: 'help' } })).statusCode, 400);
    assert.equal((await app.inject('/v1/help/chat/availability?token=private')).statusCode, 400);
    assert.equal(events.length, 0);
    const unicode = await post(app, { message: '😀'.repeat(1000), history: [{ role: 'assistant', content: '😀'.repeat(5000) }] });
    assert.equal(unicode.statusCode, 200); assert.equal(events.length, 1);
    const unicodeTooLong = await post(app, { message: '😀'.repeat(1000), history: [{ role: 'assistant', content: '😀'.repeat(5001) }] });
    assert.equal(unicodeTooLong.statusCode, 400); assert.equal(events.length, 1);
  });
});

test('origin is exact; approved alias works but attacker, missing and malformed origin do not spend inference', async () => {
  await withApp({ PUBLIC_ORIGIN_ALIASES: '["https://hotspot.pasofi.mobile.onesa.eu"]' }, async app => {
    for (const headers of [{ origin: 'https://evil.test' }, { origin: origin + '/' }, { origin: '' }]) {
      const result = await post(app, undefined, headers); assert.equal(result.statusCode, 403); assert.equal(result.json().error, 'help_chat_unavailable');
    }
    assert.equal(events.length, 0);
    assert.equal((await post(app, undefined, { origin: 'https://hotspot.pasofi.mobile.onesa.eu' })).statusCode, 200);
  });
});

test('provider failures, redirects, response authority and bad content never become a fabricated AI answer or retry', async () => {
  const cases = [
    ...[301, 401, 403, 404, 503].map(status => ({ status, body: genuine(), headers: { location: 'https://other.test' } })),
    { body: genuine(), headers: { 'set-cookie': 'onesa_session=other' } },
    { body: genuine(), headers: { 'content-encoding': 'gzip' } },
    { body: genuine(), headers: { 'content-type': 'text/html' } },
    { body: { ...genuine(), text: 'x'.repeat(4001) } },
    { body: { ...genuine(), text: session } },
    { body: { ...genuine(), text: csrf } },
    { body: { ...genuine(), model: { ...genuine().model, backend: 'mock', real_inference: true } } },
    { body: { ...genuine(), model: { ...genuine().model, real_inference: false } } },
    { raw: '{not-json' }, { raw: Buffer.from([0xff, 0xfe]) }, { raw: 'x'.repeat(65537) },
  ];
  for (const fixture of cases) await withApp({}, async app => {
    behavior = (_request, response) => {
      response.statusCode = fixture.status ?? 200;
      response.setHeader('content-type', 'application/json');
      for (const [key, value] of Object.entries(fixture.headers ?? {})) response.setHeader(key, value);
      response.end(fixture.raw ?? JSON.stringify(fixture.body));
    };
    const result = await post(app); assert.equal(result.statusCode, 503);
    assert.deepEqual(result.json(), { error: 'help_chat_unavailable' }); assert.equal(events.length, 1);
    assert.equal((await app.inject('/v1/help')).statusCode, 200);
  });
});

test('upstream admission refusal becomes a bounded retry interval without exposing provider response details', async () => {
  for (const [raw, expected] of [['2', '2'], ['999999', '300'], ['nonsense', '60']]) await withApp({}, async app => {
    behavior = (_request, response) => { response.statusCode = 429; response.setHeader('retry-after', raw);
      response.end('private provider diagnostic must not reach a guest'); };
    const result = await post(app); assert.equal(result.statusCode, 429);
    assert.deepEqual(result.json(), { error: 'help_chat_rate_limited' }); assert.equal(result.headers['retry-after'], expected); assert.equal(events.length, 1);
  });
});

test('strict genuine-result parser rejects contradictory or missing model/usage data and accepts supported real backends', () => {
  for (const backend of ['ollama', 'vllm', 'cloudflare']) assert.equal(completedAnswer({ ...genuine(), model: { ...genuine().model, backend } }), genuine().text);
  for (const value of [
    null, { ...genuine(), contract_version: 'other' }, { ...genuine(), outcome: 'partial' },
    { ...genuine(), text: ' ' }, { ...genuine(), request_id: 'not-uuid' },
    { ...genuine(), usage: { prompt_tokens: -1, completion_tokens: null } },
    ...[{ id: 'other' }, { backend: 'unreviewed' }, { context_tokens: 0 }, { modalities: ['audio'] }, { revision: {} }]
      .map(patch => ({ ...genuine(), model: { ...genuine().model, ...patch } })),
  ]) assert.throws(() => completedAnswer(value), /help_chat_unavailable/);
  assert.equal(validText('😀', 1), true); assert.equal(validText('\ud800', 1), false);
  assert.ok(relatedHelp('voucher').every(source => articles.some(article => article.id === source.id && article.question === source.question)));
  assert.equal(relatedHelp('I forgot my password')[0].id, 'forgot-password');
  assert.equal(relatedHelp('Use my bundles on another device')[0].id, 'other-device');
  assert.equal(relatedHelp('How many phones can use one bundle at once?')[0].id, 'other-device');
});

test('provider has a total bounded deadline and explicit cancellation, without automatic retries', async () => {
  events = []; behavior = () => {};
  await assert.rejects(generateAnswer({ session, csrf }, [{ role: 'user', content: 'help' }], new AbortController().signal, transport, 30), /help_chat_unavailable/);
  assert.equal(events.length, 1);
  let started;
  const observed = new Promise(resolve => { started = resolve; });
  behavior = (_request, response) => { started(response); };
  const controller = new AbortController();
  const pending = generateAnswer({ session, csrf }, [{ role: 'user', content: 'help' }], controller.signal, transport);
  const response = await observed, disconnected = once(response, 'close'); controller.abort();
  await assert.rejects(pending, /help_chat_unavailable/); await disconnected;
  assert.equal(events.length, 2); behavior = undefined;
});

test('request admissions bound per-IP/global spend and concurrency, release on completion, and cap retained addresses', () => {
  let now = 1_000; const limits = new ChatAdmission(() => now);
  // Two people at one hotspot can be answered together; a busy slot asks for a
  // short wait, and a spent minute budget for the full one.
  const a = limits.acquire('a'), second = limits.acquire('a');
  assert.equal(typeof a, 'function'); assert.equal(typeof second, 'function');
  assert.equal(limits.acquire('a'), 5); assert.equal(limits.acquire('c'), 5);
  a(); a(); const b = limits.acquire('b'); assert.equal(typeof b, 'function'); assert.equal(limits.acquire('c'), 5);
  second(); b();
  for (let i = 0; i < 6; i++) limits.acquire('a')();
  assert.equal(limits.acquire('a'), 60);
  for (let i = 0; i < 21; i++) limits.acquire('client-' + i)();
  assert.equal(limits.acquire('new-client'), 60);
  now += 60_000; limits.acquire('a')();
  for (let i = 0; i < 60; i++) assert.equal(limits.availability('reader'), true);
  assert.equal(limits.availability('reader'), false);
  const bounded = new ChatAdmission(() => now);
  for (let i = 0; i < 2048; i++) assert.equal(bounded.availability('address-' + i), true);
  assert.equal(bounded.availability('overflow'), false);
  now += 60_000; assert.equal(bounded.availability('overflow'), true);
});

test('HTTP rate refusal includes stable code and Retry-After; untrusted forwarded addresses cannot evade it', async () => {
  await withApp({}, async app => {
    for (let i = 0; i < 8; i++) assert.equal((await post(app, undefined, { 'x-forwarded-for': '192.0.2.' + i })).statusCode, 200);
    const result = await post(app, undefined, { 'x-forwarded-for': '192.0.2.99' });
    assert.equal(result.statusCode, 429); assert.deepEqual(result.json(), { error: 'help_chat_rate_limited' });
    assert.equal(result.headers['retry-after'], '60'); assert.equal(result.headers['cache-control'], 'no-store'); assert.equal(events.length, 8);
  });
  assert.equal(trustedProxyCidrs(''), false); assert.deepEqual(trustedProxyCidrs('127.0.0.1/32,::1/128'), ['127.0.0.1/32', '::1/128']);
  for (const invalid of ['true', '0.0.0.0/0', '127.0.0.1/33', '::1/129']) assert.throws(() => trustedProxyCidrs(invalid));
});

test('an explicitly trusted private proxy preserves distinct legitimate client rate buckets', async () => {
  await withApp({ PAMOFI_TRUST_PROXY_CIDRS: '127.0.0.1/32' }, async app => {
    for (let i = 0; i < 8; i++) assert.equal((await post(app, undefined, { 'x-forwarded-for': '192.0.2.10' }, '127.0.0.1')).statusCode, 200);
    assert.equal((await post(app, undefined, { 'x-forwarded-for': '192.0.2.10' }, '127.0.0.1')).statusCode, 429);
    assert.equal((await post(app, undefined, { 'x-forwarded-for': '192.0.2.11' }, '127.0.0.1')).statusCode, 200);
    // The same header received from an untrusted socket peer is not authority.
    for (let i = 0; i < 8; i++) assert.equal((await post(app, undefined, { 'x-forwarded-for': '203.0.113.' + i }, '198.51.100.5')).statusCode, 200);
    assert.equal((await post(app, undefined, { 'x-forwarded-for': '203.0.113.99' }, '198.51.100.5')).statusCode, 429);
    assert.equal(events.length, 17);
  });
});

test('client disconnect cancels its upstream inference and releases its inflight slot', async () => {
  await withApp({}, async app => {
    let started;
    const observed = new Promise(resolve => { started = resolve; });
    behavior = (_req, res) => { started(res); };
    await app.listen({ host: '127.0.0.1', port: 0 });
    const outgoing = httpRequest({ hostname: '127.0.0.1', port: app.server.address().port, path: '/v1/help/chat', method: 'POST',
      headers: { origin, 'content-type': 'application/json' } });
    outgoing.on('error', () => {}); outgoing.end(JSON.stringify({ message: 'help' }));
    const upstreamResponse = await observed, disconnected = once(upstreamResponse, 'close');
    outgoing.destroy(); await disconnected;
    behavior = undefined;
    assert.equal((await post(app)).statusCode, 200); assert.equal(events.length, 2);
  });
});
