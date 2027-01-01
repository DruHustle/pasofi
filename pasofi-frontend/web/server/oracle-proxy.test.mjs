import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer as httpServer, request as httpRequest } from 'node:http';
import { createServer as httpsServer, request as httpsRequest } from 'node:https';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createProxyHandler, canonicalClientIp, publicRoute } from './oracle-proxy.mjs';

const env = {
  VERCEL: '1', NODEJS_HELPERS: '0', PAMOFI_PUBLIC_ORIGIN: 'https://web.pamofi.test',
  PAMOFI_ORACLE_API_ORIGIN: 'https://oracle.pamofi.test', PAMOFI_VERCEL_PROXY_TOKEN: randomBytes(32).toString('hex'),
};
const id = '17c4d8af-3950-44e1-84a0-f8b4d38c0862';
let directory, oracle, port, cert, events = [], behavior;

function listen(server) {
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
}
async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
function transport(url, options, callback) {
  assert.equal(url.origin, env.PAMOFI_ORACLE_API_ORIGIN);
  assert.equal(options.rejectUnauthorized, true);
  return httpsRequest(url, { ...options, hostname: '127.0.0.1', port, servername: 'oracle.pamofi.test', ca: cert }, callback);
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pamofi-vercel-proxy-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'key.pem'),
    '-out', join(directory, 'cert.pem'), '-days', '1', '-subj', '/CN=oracle.pamofi.test', '-addext', 'subjectAltName=DNS:oracle.pamofi.test'], { stdio: 'ignore' });
  cert = await readFile(join(directory, 'cert.pem'));
  oracle = httpsServer({ cert, key: await readFile(join(directory, 'key.pem')) }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const event = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
    events.push(event);
    if (behavior) return behavior(req, res, event);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  port = await listen(oracle);
});
after(async () => { await close(oracle); if (directory) await rm(directory, { recursive: true, force: true }); });

async function withProxy(options, run) {
  events = []; behavior = undefined;
  const server = httpServer(createProxyHandler({ env, request: transport, ...options }));
  const proxyPort = await listen(server);
  const call = (path, { method = 'GET', headers = {}, body, chunks, closeEarly = false } = {}) => new Promise((resolve, reject) => {
    const outgoing = { host: 'web.pamofi.test', 'x-vercel-forwarded-for': '192.0.2.10', ...headers };
    if (body !== undefined && outgoing['content-length'] === undefined) outgoing['content-length'] = Buffer.byteLength(body);
    const request = httpRequest({ hostname: '127.0.0.1', port: proxyPort, path, method, headers: outgoing }, response => {
      const parts = [];
      response.on('data', chunk => parts.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts).toString(), bytes: Buffer.concat(parts) }));
    });
    request.on('error', reject);
    if (chunks) { for (const chunk of chunks) request.write(chunk); }
    if (closeEarly) request.destroy(); else request.end(body);
  });
  try { await run(call); } finally { await close(server); }
}
function privateResponse(result) {
  assert.match(result.headers['cache-control'], /no-store/);
  assert.equal(result.headers['cdn-cache-control'], 'no-store');
  assert.equal(result.headers['vercel-cdn-cache-control'], 'no-store');
  assert.equal(result.headers['access-control-allow-origin'], undefined);
  assert(!result.body.includes(env.PAMOFI_VERCEL_PROXY_TOKEN));
}

test('AI Help exposes only its two exact guest routes and strips account/staff cookies for browser and native callers', async () => {
  await withProxy({ env: { ...env, PAMOFI_NATIVE_CUSTOMER_ENABLED: 'true', PAMOFI_NATIVE_CUSTOMER_QUALIFIED: 'true' } }, async call => {
    for (const native of [false, true]) for (const [path, method] of [['/api/help/chat/availability', 'GET'], ['/api/help/chat', 'POST']]) {
      const body = method === 'POST' ? JSON.stringify({ message: '😀'.repeat(1000), history: [{ role: 'assistant', content: '😀'.repeat(5000) }] }) : undefined;
      const response = await call(path, { method, body, headers: { origin: env.PAMOFI_PUBLIC_ORIGIN,
        ...(native ? { 'x-pasofi-native-customer': '1' } : {}), ...(body ? { 'content-type': 'application/json' } : {}),
        cookie: '__Host-pamofi_session=customer; __Host-pamofi_staff_session=staff; onesa_session=owner_must_not_forward',
        authorization: 'Bearer must_not_forward' } });
      assert.equal(response.status, 200); privateResponse(response);
      assert.equal(events.at(-1).headers.cookie, undefined); assert.equal(events.at(-1).headers.authorization, undefined);
      assert.equal(events.at(-1).url, path); if (body) assert.equal(events.at(-1).body, body);
    }
    const before = events.length;
    for (const [path, method, status] of [
      ['/api/help/chat', 'GET', 405], ['/api/help/chat/availability', 'POST', 405],
      ['/api/help/chat/tools', 'POST', 404], ['/api/help/chat/availability?token=private', 'GET', 400],
      ['/api/help/chat?model_id=other', 'POST', 400],
    ]) assert.equal((await call(path, { method, headers: { origin: env.PAMOFI_PUBLIC_ORIGIN } })).status, status);
    assert.equal(events.length, before);
    behavior = (_request, response) => { response.setHeader('content-type', 'application/json');
      response.setHeader('set-cookie', '__Host-pamofi_session=should_not_be_accepted; Path=/; HttpOnly; Secure; SameSite=Lax'); response.end('{}'); };
    const invalid = await call('/api/help/chat', { method: 'POST', headers: { origin: env.PAMOFI_PUBLIC_ORIGIN } });
    assert.equal(invalid.status, 502); assert.equal(invalid.headers['set-cookie'], undefined);
  });
});

test('only exact chat POST receives the longer deadline; timeout cancels without retry and rate metadata passes through', async () => {
  await withProxy({ timeoutMs: 200, chatTimeoutMs: 5000 }, async call => {
    behavior = (_request, response) => {
      const timer = setTimeout(() => { response.setHeader('content-type', 'application/json'); response.end('{"ok":true}'); }, 600);
      response.once('close', () => clearTimeout(timer));
    };
    const chat = await call('/api/help/chat', { method: 'POST', body: '{"message":"help"}', headers: { origin: env.PAMOFI_PUBLIC_ORIGIN, 'content-type': 'application/json' } });
    assert.equal(chat.status, 200);
    for (const path of ['/api/help', '/api/help/chat/availability', '/api/session']) {
      const ordinary = await call(path); assert.equal(ordinary.status, 504);
    }
    assert.equal(events.length, 4);
    behavior = (_request, response) => { response.statusCode = 429; response.setHeader('content-type', 'application/json');
      response.setHeader('retry-after', '60'); response.end('{"error":"help_chat_rate_limited"}'); };
    const limited = await call('/api/help/chat', { method: 'POST', headers: { origin: env.PAMOFI_PUBLIC_ORIGIN } });
    assert.equal(limited.status, 429); assert.equal(limited.headers['retry-after'], '60'); privateResponse(limited);
  });
  await withProxy({ chatTimeoutMs: 20 }, async call => {
    behavior = () => {};
    const result = await call('/api/help/chat', { method: 'POST', headers: { origin: env.PAMOFI_PUBLIC_ORIGIN } });
    assert.equal(result.status, 504); assert.equal(events.length, 1);
  });
});

test('actual HTTPS forwarding preserves public path, exact query, JSON bytes and idempotency while stripping spoofed trust headers', async () => {
  await withProxy({}, async call => {
    const body = '{ "name": "Private receipt", "amount": 123 }';
    const response = await call('/api/gateway?__pamofi_path=staff/sales&limit=2&opaque=a%2Bb+z&repeat=1&repeat=2', {
      method: 'POST', body, headers: { origin: env.PAMOFI_PUBLIC_ORIGIN, 'content-type': 'application/json', 'idempotency-key': id,
        cookie: '__Host-pamofi_staff_session=staff-cookie; __Host-pamofi_session=customer-cookie; _vercel_jwt=do-not-forward',
        authorization: 'Bearer do-not-forward', 'x-internal-secret': 'do-not-forward', 'x-pamofi-proxy-token': 'attacker',
        'x-pamofi-client-ip': '203.0.113.99', 'x-forwarded-for': '203.0.113.98', 'x-real-ip': '203.0.113.97', 'x-forwarded-host': 'evil.test' },
    });
    assert.equal(response.status, 200); privateResponse(response);
    assert.equal(events.length, 1);
    assert.equal(events[0].method, 'POST'); assert.equal(events[0].url, '/api/staff/sales?limit=2&opaque=a%2Bb+z&repeat=1&repeat=2');
    assert.equal(events[0].body, body); assert.equal(events[0].headers.origin, env.PAMOFI_PUBLIC_ORIGIN);
    assert.equal(events[0].headers.cookie, '__Host-pamofi_staff_session=staff-cookie; __Host-pamofi_session=customer-cookie');
    assert.equal(events[0].headers['idempotency-key'], id);
    assert.equal(events[0].headers['x-pamofi-proxy-token'], env.PAMOFI_VERCEL_PROXY_TOKEN);
    assert.equal(events[0].headers['x-pamofi-client-ip'], '192.0.2.10');
    for (const name of ['authorization', 'x-internal-secret', 'x-forwarded-for', 'x-real-ip', 'x-forwarded-host']) assert.equal(events[0].headers[name], undefined);
  });
});

test('only exact machine printing routes relay a printer credential without browser authority', async () => {
  const token = randomBytes(32).toString('hex');
  const authorization = `Bearer ${token}`;
  const claimPath = '/api/print-worker/claim';
  const resultPath = `/api/print-worker/jobs/${id}/result`;
  const headers = { authorization, 'content-type': 'application/json' };
  await withProxy({ env: { ...env, PASOFI_PUBLIC_ORIGIN_ALIASES: '["https://pasofi.example"]' } }, async call => {
    for (const [path, overrides, status] of [
      [claimPath, { authorization: 'Bearer invalid' }, 401],
      [claimPath, { origin: env.PAMOFI_PUBLIC_ORIGIN }, 400],
      [claimPath, { cookie: '__Host-pamofi_staff_session=staff' }, 400],
      [claimPath, { 'x-pasofi-native-customer': '1' }, 404],
      [claimPath, { host: 'pasofi.example' }, 404],
      [`${claimPath}?extra=1`, {}, 400],
      ['/api/print-worker/other', {}, 404],
      ['/api/staff/print-jobs', {}, 403],
    ]) {
      const rejected = await call(path, { method: 'POST', headers: { ...headers, ...overrides }, body: '{}' });
      assert.equal(rejected.status, status);
      privateResponse(rejected);
    }
    assert.equal((await call(claimPath, { headers })).status, 405);
    assert.equal(events.length, 0);
    for (const path of [claimPath, `/api/gateway?__pamofi_path=print-worker/jobs/${id}/result`]) {
      const response = await call(path, { method: 'POST', headers, body: '{}' });
      assert.equal(response.status, 200);
      privateResponse(response);
      assert.equal(events.at(-1).headers.authorization, authorization);
      assert.equal(events.at(-1).headers.origin, undefined);
      assert.equal(events.at(-1).headers.cookie, undefined);
    }
    assert.equal(events[0].url, claimPath);
    assert.equal(events[1].url, resultPath);
    const request = await call('/api/staff/print-jobs', { method: 'POST', headers: { ...headers, origin: env.PAMOFI_PUBLIC_ORIGIN }, body: '{}' });
    assert.equal(request.status, 200);
    assert.equal(events.at(-1).headers.authorization, undefined);
    behavior = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ diagnostic: token }));
    };
    const reflected = await call(claimPath, { method: 'POST', headers, body: '{}' });
    assert.equal(reflected.status, 502);
    assert.equal(reflected.body.includes(token), false);
  });
});

test('native receipt claims and results use only their exact cookie-free routes', async () => {
  const ticket = randomBytes(32).toString('base64url');
  const claimPath = '/api/native/receipt-print/claim';
  const resultPath = '/api/native/receipt-print/result';
  const headers = { 'content-type': 'application/json' };
  await withProxy({}, async call => {
    for (const [path, overrides, status] of [
      [claimPath, { origin: env.PAMOFI_PUBLIC_ORIGIN }, 400],
      [claimPath, { cookie: '__Host-pamofi_staff_session=staff' }, 400],
      [claimPath, { authorization: `Bearer ${ticket}` }, 400],
      [claimPath, { 'x-pasofi-native-customer': '1' }, 404],
      [`${claimPath}?ticket=${ticket}`, {}, 400],
      ['/api/native/receipt-print/unknown', {}, 404],
      [`/api/staff/print-jobs/${id}/native-handoff`, {}, 403],
    ]) {
      const rejected = await call(path, { method: 'POST', headers: { ...headers, ...overrides }, body: JSON.stringify({ ticket }) });
      assert.equal(rejected.status, status);
      privateResponse(rejected);
    }
    assert.equal((await call(claimPath, { headers })).status, 405);
    assert.equal(events.length, 0);
    for (const path of [claimPath, '/api/gateway?__pamofi_path=native/receipt-print/result']) {
      const response = await call(path, { method: 'POST', headers, body: JSON.stringify({ ticket }) });
      assert.equal(response.status, 200);
      privateResponse(response);
      assert.equal(events.at(-1).headers.authorization, undefined);
      assert.equal(events.at(-1).headers.origin, undefined);
      assert.equal(events.at(-1).headers.cookie, undefined);
    }
    assert.deepEqual(events.map(event => event.url), [claimPath, resultPath]);
    behavior = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.setHeader('set-cookie', '__Host-pamofi_staff_session=unexpected; Path=/; Secure; HttpOnly; SameSite=Lax');
      res.end('{}');
    };
    const unexpectedCookie = await call(claimPath, { method: 'POST', headers, body: JSON.stringify({ ticket }) });
    assert.equal(unexpectedCookie.status, 502);
    assert.equal(unexpectedCookie.headers['set-cookie'], undefined);
  });
});

test('customer/staff cookies, comma-containing expiry and clearing survive separately; API responses never become cacheable', async () => {
  await withProxy({}, async call => {
    const cookies = ['__Host-pamofi_session=customer; Path=/; HttpOnly; Secure; SameSite=Lax',
      '__Host-pasofi_onesa_customer_flow=flow; Path=/; HttpOnly; Secure; SameSite=Lax',
      '__Host-pamofi_staff_challenge=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax'];
    behavior = (_req, res) => {
      res.statusCode = 201; res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('set-cookie', cookies);
      res.setHeader('cache-control', 'public, max-age=3600'); res.setHeader('vercel-cdn-cache-control', 's-maxage=3600');
      res.setHeader('access-control-allow-origin', '*'); res.setHeader('x-pamofi-proxy-token', env.PAMOFI_VERCEL_PROXY_TOKEN); res.end('{"created":true}');
    };
    const response = await call('/api/session', { method: 'POST', headers: { origin: env.PAMOFI_PUBLIC_ORIGIN } });
    assert.equal(response.status, 201); assert.deepEqual(response.headers['set-cookie'], cookies);
    assert.equal(response.headers['x-pamofi-proxy-token'], undefined); privateResponse(response);
    behavior = (_req, res) => { res.statusCode = 204; res.setHeader('set-cookie', cookies.at(-1)); res.end(); };
    const cleared = await call('/api/staff/session', { method: 'DELETE', headers: { origin: env.PAMOFI_PUBLIC_ORIGIN } });
    assert.equal(cleared.status, 204); assert.equal(cleared.body, ''); assert.deepEqual(cleared.headers['set-cookie'], [cookies.at(-1)]); privateResponse(cleared);
  });
});

test('only canonical web session deletion forwards the Onesa logout preference', async () => {
  const alias = 'https://pasofi.example';
  const target = 'https://auth.onesa.eu/v2/logout?client_id=pasofi_fixture_client&returnTo=https%3A%2F%2Fweb.pamofi.test%2F';
  await withProxy({ env: { ...env, PASOFI_PUBLIC_ORIGIN_ALIASES: JSON.stringify([alias]),
    PAMOFI_NATIVE_CUSTOMER_ENABLED: 'true', PAMOFI_NATIVE_CUSTOMER_QUALIFIED: 'true' } }, async call => {
    behavior = (request, response) => {
      if (request.method === 'DELETE') {
        response.setHeader('set-cookie', '__Host-pamofi_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax');
        if (request.headers['x-pasofi-end-session'] !== 'onesa') {
          response.statusCode = 204;
          return response.end();
        }
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ endSessionUrl: target }));
    };
    for (const path of ['/api/session', '/api/gateway?__pamofi_path=staff/session']) {
      const response = await call(path, { method: 'DELETE', headers: {
        origin: env.PAMOFI_PUBLIC_ORIGIN, 'x-pasofi-end-session': 'onesa',
      } });
      assert.equal(response.status, 200);
      assert.deepEqual(JSON.parse(response.body), { endSessionUrl: target });
      assert.match(response.headers['set-cookie'][0], /^__Host-pamofi_session=;/);
      privateResponse(response);
      assert.equal(events.at(-1).headers['x-pasofi-end-session'], 'onesa');
    }
    const aliasResponse = await call('/api/session', { method: 'DELETE', headers: {
      host: 'pasofi.example', origin: alias, 'x-pasofi-end-session': 'onesa',
    } });
    assert.equal(aliasResponse.status, 204);
    assert.equal(events.at(-1).headers['x-pasofi-end-session'], undefined);
    const native = await call('/api/session', { method: 'DELETE', headers: {
      origin: env.PAMOFI_PUBLIC_ORIGIN, 'x-pasofi-end-session': 'onesa', 'x-pasofi-native-customer': '1',
    } });
    assert.equal(native.status, 204);
    assert.equal(events.at(-1).headers['x-pasofi-end-session'], undefined);
    assert.equal((await call('/api/session', { headers: { 'x-pasofi-end-session': 'onesa' } })).status, 200);
    assert.equal(events.at(-1).headers['x-pasofi-end-session'], undefined);
  });
});

test('invalid deployment configuration and non-Vercel runtime make no outbound call', async () => {
  for (const patch of [
    { VERCEL: undefined }, { NODEJS_HELPERS: undefined }, { PAMOFI_VERCEL_PROXY_TOKEN: '' }, { PAMOFI_VERCEL_PROXY_TOKEN: 'A'.repeat(64) },
    { PAMOFI_ORACLE_API_ORIGIN: 'http://oracle.pamofi.test' }, { PAMOFI_ORACLE_API_ORIGIN: 'https://oracle.pamofi.test/path' },
    { PAMOFI_ORACLE_API_ORIGIN: 'https://user:secret@oracle.pamofi.test' }, { PAMOFI_ORACLE_API_ORIGIN: env.PAMOFI_PUBLIC_ORIGIN },
    { PAMOFI_ORACLE_API_ORIGIN: 'https://127.0.0.1' }, { PAMOFI_PUBLIC_ORIGIN: undefined }, { PAMOFI_PUBLIC_ORIGIN: 'https://web.pamofi.test/' },
  ]) await withProxy({ env: { ...env, ...patch } }, async call => {
    const response = await call('/api/capabilities'); assert.equal(response.status, 503); privateResponse(response); assert.equal(events.length, 0);
  });
});

test('a configured migration hostname requires its own exact request origin', async () => {
  const alias = 'https://pasofi.example';
  await withProxy({ env: { ...env, PASOFI_PUBLIC_ORIGIN_ALIASES: JSON.stringify([alias]) } }, async call => {
    const accepted = await call('/api/session', { method: 'POST', headers: { host: 'pasofi.example', origin: alias } });
    assert.equal(accepted.status, 200);
    assert.equal(events.at(-1).headers.origin, alias);
    const before = events.length;
    for (const headers of [
      { host: 'pasofi.example', origin: env.PAMOFI_PUBLIC_ORIGIN },
      { host: 'web.pamofi.test', origin: alias },
      { host: 'attacker.example', origin: alias },
    ]) assert.equal((await call('/api/session', { method: 'POST', headers })).status, 403);
    assert.equal(events.length, before);
  });
  for (const aliases of ['["https://pasofi.example/"]', '["http://pasofi.example"]', '"https://pasofi.example"', '["https://oracle.pamofi.test"]']) {
    await withProxy({ env: { ...env, PASOFI_PUBLIC_ORIGIN_ALIASES: aliases } }, async call => {
      assert.equal((await call('/api/capabilities')).status, 503);
      assert.equal(events.length, 0);
    });
  }
});

test('wrong frontend host, foreign/missing mutation origin, invalid client identity and duplicate authority headers fail closed', async () => {
  await withProxy({}, async call => {
    for (const headers of [
      { host: 'preview.vercel.app' }, { host: 'web.pamofi.test:443' }, { origin: 'https://evil.test' },
      { 'x-vercel-forwarded-for': '' }, { 'x-vercel-forwarded-for': '192.0.2.1, 192.0.2.2' },
      { 'x-vercel-forwarded-for': '[2001:db8::1]:443' }, { 'x-vercel-forwarded-for': 'fe80::1%en0' },
      { 'x-vercel-forwarded-for': ['192.0.2.1', '192.0.2.2'] }, { cookie: '__Host-pamofi_session=a; __Host-pamofi_session=b' },
    ]) { const response = await call('/api/usage', { headers }); assert([400, 403].includes(response.status)); privateResponse(response); }
    const mutation = await call('/api/receipt-pairings', { method: 'POST' }); assert.equal(mutation.status, 403);
    for (const path of ['/api/session', '/api/session?__pamofi_path=session', '/api/gateway?__pamofi_path=session']) {
      const wrongHost = await call(path, { method: 'POST', headers: { host: 'oracle.pamofi.test', origin: env.PAMOFI_PUBLIC_ORIGIN } });
      const wrongOrigin = await call(path, { method: 'POST', headers: { origin: env.PAMOFI_ORACLE_API_ORIGIN } });
      const missingOrigin = await call(path, { method: 'POST' });
      for (const rejected of [wrongHost, wrongOrigin, missingOrigin]) { assert.equal(rejected.status, 403); privateResponse(rejected); }
    }
    assert.equal(events.length, 0);
  });
});

test('route allowlist rejects internal endpoints, encoded traversal, ambiguous rewrite values and unsupported methods without contacting Oracle', async () => {
  await withProxy({}, async call => {
    for (const path of ['/api/internal/v1/session', '/internal/v1/session', '/v1/session', '/api/callbacks/ecocash', '/api/gateway',
      '/api/gateway?__pamofi_path=../v1/session', '/api/gateway?__pamofi_path=%2F%2Fevil.test', '/api/gateway?__pamofi_path=usage&__pamofi_path=session',
      '/api/gateway?__pamofi_path=usage&%5f%5fpamofi_path=session', '/api/gateway?%5F%5Fpamofi_path=usage&__pamofi_path=session',
      '/api/usage?__pamofi_path=usage&%5f%5fpamofi_path=usage', '/api/gateway?__pamofi_path=internal/v1/session',
      '/api/gateway?__pamofi_path=https%3A%2F%2Fevil.test%2Fapi%2Fusage', '/api/gateway?__pamofi_path=usage%3Ftarget%3Dinternal',
      '/api/gateway?__pamofi_path=%252e%252e/session', '/api/%2e%2e/session', '/api/usage?__pamofi_path=session',
      '/api/orders/bad-id/status', '/api/usage%3Fopaque=x', '/api/usage?bad=%q1', '/api//usage']) {
      const response = await call(path); assert([400, 404].includes(response.status), `${path}: ${response.status}`); privateResponse(response);
    }
    for (const method of ['POST', 'PUT', 'OPTIONS']) {
      const response = await call('/api/usage', { method, headers: { origin: env.PAMOFI_PUBLIC_ORIGIN } }); assert.equal(response.status, 405); privateResponse(response);
    }
    assert.equal(events.length, 0);
  });
});

test('anonymous session creation keeps an idempotency key with an empty body through either Vercel URL form', async () => {
  await withProxy({}, async call => {
    for (const path of ['/api/session', '/api/gateway?__pamofi_path=session']) {
      const response = await call(path, { method: 'POST', headers: { origin: env.PAMOFI_PUBLIC_ORIGIN, 'idempotency-key': id } });
      assert.equal(response.status, 200); privateResponse(response);
      assert.equal(events.at(-1).url, '/api/session'); assert.equal(events.at(-1).body, '');
      assert.equal(events.at(-1).headers['idempotency-key'], id); assert.equal(events.at(-1).headers['content-type'], undefined);
      assert.equal(events.at(-1).headers['content-length'], '0');
    }
  });
});

test('byte bounds and JSON-only bodies reject oversized declared and streamed requests before Oracle sees them', async () => {
  await withProxy({}, async call => {
    for (const options of [
      { body: 'x'.repeat(32769), headers: { 'content-type': 'application/json' } },
      { chunks: ['x'.repeat(18000), 'x'.repeat(18000)], headers: { 'content-type': 'application/json' } },
      { body: '{}', headers: { 'content-type': 'text/plain' } },
      { body: '{}', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } },
      { body: '{}', headers: {} },
    ]) {
      const response = await call('/api/session', { ...options, method: 'POST', headers: { origin: env.PAMOFI_PUBLIC_ORIGIN, ...options.headers } });
      assert([413, 415].includes(response.status), String(response.status)); privateResponse(response);
    }
    const readBody = await call('/api/usage', { body: '{}', headers: { 'content-type': 'application/json' } }); assert.equal(readBody.status, 400);
    assert.equal(events.length, 0);
  });
});

test('redirect, malformed upstream cookie, large response, non-JSON and accidental secret echo produce sanitized failures without retry', async () => {
  await withProxy({}, async call => {
    const failures = [
      (_req, res) => { res.writeHead(302, { location: 'https://elsewhere.test', 'content-type': 'application/json' }); res.end('{}'); },
      (_req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': '__Host-pamofi_session=x; Path=/; SameSite=None' }); res.end('{}'); },
      (_req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': '__Host-pamofi_session=x; Path=/; HttpOnly; Secure; SameSite=Lax; Domain=web.pamofi.test' }); res.end('{}'); },
      (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('x'.repeat(1048577)); },
      (_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>upstream error</p>'); },
      (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ secret: env.PAMOFI_VERCEL_PROXY_TOKEN })); },
      (_req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'retry-after': env.PAMOFI_VERCEL_PROXY_TOKEN }); res.end('{}'); },
      (_req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `__Host-pamofi_session=${env.PAMOFI_VERCEL_PROXY_TOKEN}; Path=/; HttpOnly; Secure; SameSite=Lax` }); res.end('{}'); },
    ];
    for (const failure of failures) { behavior = failure; const beforeCount = events.length; const response = await call('/api/session'); assert.equal(response.status, 502); assert.equal(events.length, beforeCount + 1); assert.equal(response.body, '{"error":"upstream_unavailable"}'); privateResponse(response); }
  });
});

test('deadline cancels a stalled Oracle request once; service errors preserve status and Retry-After', async () => {
  await withProxy({ timeoutMs: 150 }, async call => {
    behavior = () => {};
    const response = await call('/api/usage'); assert.equal(response.status, 504); assert.equal(events.length, 1); privateResponse(response);
    behavior = (_req, res) => { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '20' }); res.end('{"error":"rate_limited"}'); };
    const limited = await call('/api/usage'); assert.equal(limited.status, 429); assert.equal(limited.headers['retry-after'], '20'); privateResponse(limited);
  });
});

test('strict TLS rejects an untrusted certificate and the wrong verified hostname', async () => {
  for (const trusted of [false, true]) await withProxy({ request: (url, options, callback) => httpsRequest(url, {
    ...options, hostname: '127.0.0.1', port, servername: trusted ? 'wrong.pamofi.test' : 'oracle.pamofi.test', ...(trusted ? { ca: cert } : {}),
  }, callback) }, async call => { const response = await call('/api/usage'); assert.equal(response.status, 502); privateResponse(response); assert.equal(events.length, 0); });
});

test('canonical IPv4/IPv6 identities stay distinct and a mapped address agrees with gateway IPv4 normalization', async () => {
  assert.equal(canonicalClientIp('2001:0DB8:0000:0000:0000:0000:0000:0001'), '2001:db8::1');
  assert.equal(canonicalClientIp('::ffff:192.0.2.15'), '192.0.2.15');
  assert.equal(canonicalClientIp('::FFFF:c000:20f'), '192.0.2.15');
  await withProxy({}, async call => {
    for (const ip of ['192.0.2.15', '2001:0db8::2']) assert.equal((await call('/api/usage', { headers: { 'x-vercel-forwarded-for': ip } })).status, 200);
    assert.deepEqual(events.map(item => item.headers['x-pamofi-client-ip']), ['192.0.2.15', '2001:db8::2']);
  });
});

test('public web staff credentials stay closed when Oracle still serves legacy login', async () => {
  await withProxy({}, async call => {
    for (const suffix of ['register','login','mfa/setup','mfa/confirm','mfa/verify','password-reset/request','password-reset/confirm']) {
      const path = 'staff/' + suffix;
      for (const url of ['/api/' + path, '/api/gateway?__pamofi_path=' + encodeURIComponent(path) + '&path=' + encodeURIComponent(path)]) {
        const result = await call(url,{ method:'POST',headers:{origin:env.PAMOFI_PUBLIC_ORIGIN,'content-type':'application/json'},body:'{}' });
        assert.equal(result.status,403);
        assert.deepEqual(JSON.parse(result.body),{error:'portal_sign_in_required'});
        assert.equal(result.headers['set-cookie'],undefined);
        privateResponse(result);
      }
    }
    const reset = await call('/api/staff/password-reset/availability');
    assert.equal(reset.status,200);
    assert.deepEqual(JSON.parse(reset.body),{enabled:false});
    assert.equal(events.length,0,'No credential or recovery request should reach the older identity service');
    const portal = await call('/api/staff/onesa/start',{method:'POST',headers:{origin:env.PAMOFI_PUBLIC_ORIGIN,'content-type':'application/json'},body:'{}'});
    assert.equal(portal.status,200);
    assert.equal(events.length,1);
    assert.equal(events[0].url,'/api/staff/onesa/start');
  });
});

test('cash and digital sale workflows, recovery, staff and network routes are available through original and rewritten URL forms', async () => {
  const paths = [
    ['GET','/api/onesa/availability'], ['POST','/api/onesa/start'], ['POST','/api/onesa/complete'], ['POST','/api/onesa/verification-email'],
    ['GET', '/api/capabilities'], ['GET', '/api/ended-bundle'], ['GET', '/api/usage?entitlementIds=a%2Cb'], ['POST', '/api/session'], ['DELETE', '/api/session'],
    ['GET', '/api/staff/onesa/availability'], ['POST', '/api/staff/onesa/start'], ['POST', '/api/staff/onesa/complete'], ['POST', `/api/staff/users/${id}/decision`], ['POST', `/api/staff/users/${id}/recover-mfa`],
    ['GET', '/api/staff/administration'], ['POST', '/api/staff/administration'], ['POST', '/api/staff/passkey'], ['POST', '/api/staff/passkey/options'],
    ['POST', '/api/admin/inventory/allocations'], ['PATCH', `/api/admin/sites/${id}`], ['POST', '/api/staff/sales'], ['GET', `/api/staff/sales/${id}/receipt`],
    ['POST', '/api/agent-checkouts/preview'], ['GET', '/api/staff/agent-checkouts'], ['POST', '/api/staff/agent-checkouts'], ['GET', `/api/staff/agent-checkouts/${id}`],
    ['GET', '/api/customer/invoices'], ['GET', '/api/staff/invoices'], ['GET', `/api/customer/invoices/${id}`], ['GET', `/api/staff/invoices/${id}`],
    ['GET','/api/staff/cash-refunds'], ['POST','/api/staff/cash-refunds'], ['POST',`/api/staff/cash-refunds/${id}/payout`], ['POST',`/api/staff/cash-refunds/${id}/prepare-payout`], ['POST',`/api/admin/cash-refunds/${id}/decision`], ['GET','/api/staff/ecocash-payments'], ['POST',`/api/staff/ecocash-payments/${id}/confirm`], ['POST',`/api/staff/ecocash-payments/${id}/not-found`], ['POST',`/api/admin/ecocash-payments/${id}/reverse`], ['POST',`/api/orders/${id}/ecocash-code`], ['GET', '/api/staff/cash-shifts'], ['POST', '/api/staff/cash-shifts'], ['POST', `/api/staff/cash-shifts/${id}/close`], ['POST', '/api/staff/cash-references/lookup'], ['POST', `/api/receipt-pairings/${id}/cancel`], ['POST', '/api/receipt-pairings'], ['GET', `/api/receipt-pairings/${id}`], ['POST', '/api/vouchers/redeem'],
    ['POST', '/api/recovery/rotate'], ['POST', '/api/handoff/redeem'], ['POST', '/api/network/credentials'],
    ['POST', '/api/network/disconnect'], ['PATCH', '/api/admin/bundles/day-1'], ['POST', `/api/admin/network/reviews/${id}/resolve`],
    ['GET', '/api/admin/network/connections'],
    ['GET', '/api/admin/voucher-cards/batches'], ['POST', '/api/admin/voucher-cards/batches'], ['GET', `/api/admin/voucher-cards/batches/${id}/sheet`], ['POST', `/api/admin/voucher-cards/batches/${id}/void`], ['POST', '/api/staff/voucher-cards/lookup'],
    ['GET', '/api/v2/admin/voucher-cards/batches'], ['POST', `/api/v2/admin/voucher-cards/batches/${id}/void`], ['POST', '/api/v2/staff/voucher-cards/lookup'],
    ['POST', '/api/staff/sales/search'], ['POST', '/api/v2/staff/sales/search'], ['POST', '/api/staff/invoices/search'],
    ['POST', '/api/admin/inventory/returns'], ['POST', '/api/v2/admin/inventory/returns'], ['GET', '/api/admin/cash-day?date=2001-03-05'],
    ['GET', '/api/admin/routers'], ['GET', `/api/admin/routers/${id}`],
    ['GET', `/api/admin/routers/${id}/changes`], ['POST', `/api/admin/routers/${id}/changes`],
    ['GET', `/api/admin/routers/${id}/changes/${id}`], ['POST', `/api/admin/routers/${id}/changes/${id}/apply`],
    ['POST', `/api/admin/routers/${id}/changes/${id}/reconcile`], ['POST', `/api/admin/routers/${id}/changes/${id}/rollback`],
  ];
  await withProxy({}, async call => {
    for (const [method, path] of paths) {
      assert.equal(publicRoute(path, method).target, path);
      const response = await call(path, { method, headers: { origin: env.PAMOFI_PUBLIC_ORIGIN } }); assert.equal(response.status, 200, `${method} ${path}`);
    }
    for (const area of ['cash-shifts', 'cash-refunds']) {
      const query = `active=true&limit=1&before=${id}`;
      const target = `/api/staff/${area}?${query}`;
      for (const url of [target, `/api/gateway?__pamofi_path=staff/${area}&${query}`]) {
        assert.equal((await call(url)).status, 200);
        assert.equal(events.at(-1).url, target);
      }
    }
    const response = await call('/api/usage?__pamofi_path=usage&opaque=x%2Fy'); assert.equal(response.status, 200); assert.equal(events.at(-1).url, '/api/usage?opaque=x%2Fy');
    const head = await call('/api/capabilities', { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(head.body, ''); privateResponse(head);
  });
});

test('router management exposes only the explicit fleet contract', () => {
  for (const path of ['/api/admin/routers/commands', `/api/admin/routers/${id}/rest/system/reboot`, `/api/admin/routers/${id}/config`, `/api/internal/v1/router-fleet/routers`, `/api/admin/routers/${id}/changes/${id}/delete`]) {
    assert.throws(() => publicRoute(path, 'POST'), error => error.status === 404);
  }
  for (const [path, method] of [['/api/admin/routers', 'POST'], [`/api/admin/routers/${id}`, 'PATCH'], [`/api/admin/routers/${id}/changes/${id}/apply`, 'GET'], [`/api/admin/routers/${id}/changes/${id}`, 'DELETE']]) {
    assert.throws(() => publicRoute(path, method), error => error.status === 405);
  }
});

test('the staff device check passes as POST only, in each of the three route lists', () => {
  for (const path of ['/api/staff/passkey', '/api/staff/passkey/options']) for (const method of ['GET', 'PUT', 'DELETE']) assert.throws(() => publicRoute(path, method), error => error.status === 405);
  const others = ['/api/staff/passkeys', '/api/staff/passkey/', `/api/staff/passkey/${id}`, '/api/staff/passkey/options/all'];
  for (const path of others) assert.throws(() => publicRoute(path, 'POST'), error => error.status === 404);
  const identity = [/location ~ (\^\/api\/\(staff\/\S+passkey\S+) \{/.exec(readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8'))?.[1],
    /'(\^\/api\/staff\/[^']+passkey[^']+)'/.exec(readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8'))?.[1]];
  for (const pattern of identity) {
    assert.ok(pattern); const route = new RegExp(pattern.replaceAll('\\\\', '\\'));
    for (const path of ['/api/staff/passkey', '/api/staff/passkey/options', '/api/staff/session']) assert.match(path, route);
    for (const path of others) assert.doesNotMatch(path, route);
  }
});

test('sales location status exposes only the bounded PATCH route',()=>{
  for(const method of ['GET','POST','DELETE'])assert.throws(()=>publicRoute(`/api/admin/sites/${id}`,method),error=>error.status===405);
  for(const path of ['/api/admin/sites/all','/api/admin/sites/not-a-uuid',`/api/admin/sites/${id}/enable`])assert.throws(()=>publicRoute(path,'PATCH'),error=>error.status===404);
});

test('invoice-only PDF routes preserve exact bytes and attachment names without caching or leaking a bearer into the URL', async () => {
  await withProxy({}, async call => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 128, 255, 10]), Buffer.from('%%EOF')]);
    behavior = (_req, res) => { res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="PFI-000001.pdf"', 'cache-control': 'public' }); res.end(pdf); };
    for (const path of [`/api/customer/invoices/${id}/pdf`, `/api/gateway?__pamofi_path=staff%2Finvoices%2F${id}%2Fpdf`]) {
      const result = await call(path);
      assert.equal(result.status, 200); assert.deepEqual(result.bytes, pdf); privateResponse(result);
      assert.equal(result.headers['content-disposition'], 'attachment; filename="PFI-000001.pdf"');
      assert.match(result.headers['content-security-policy'], /sandbox/);
    }
    const token = 'a'.repeat(43);
    const result = await call('/api/invoice-downloads', { method: 'POST', body: JSON.stringify({ token }), headers: { origin: env.PAMOFI_PUBLIC_ORIGIN, 'content-type': 'application/json' } });
    assert.equal(result.status, 200); assert.deepEqual(result.bytes, pdf); privateResponse(result);
    assert.equal(events.at(-1).url, '/api/invoice-downloads');
    assert.equal(JSON.parse(events.at(-1).body).token, token);
    const head = await call(`/api/customer/invoices/${id}/pdf`, { method: 'HEAD' });
    assert.equal(head.status, 200); assert.equal(head.body, '');
    assert.equal((await call('/api/capabilities')).status, 502);
    assert.equal((await call('/api/invoice-downloads')).status, 405);
    behavior = (_req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); };
    const rejected = await call(`/api/staff/invoices/${id}/pdf`); assert.equal(rejected.status, 401); assert.equal(rejected.headers['content-disposition'], undefined);
  });
});

test('PDF routes reject disguised HTML, excessive bytes, unsafe filenames and PDF error responses', async () => {
  await withProxy({}, async call => {
    for (const [status, name, bytes] of [
      [200, 'PFI-1.pdf', Buffer.from('<html>fake PDF</html>')],
      [200, '../private.pdf', Buffer.from('%PDF-1.7\n%%EOF')],
      [200, 'PFI-1.pdf', Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(1048576)])],
      [500, 'PFI-1.pdf', Buffer.from('%PDF-1.7\n%%EOF')],
    ]) {
      behavior = (_req, res) => { res.writeHead(status, { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${name}"` }); res.end(bytes); };
      const result = await call(`/api/customer/invoices/${id}/pdf`);
      assert.equal(result.status, 502); privateResponse(result);
      assert.equal(result.headers['content-disposition'], undefined);
    }
  });
});

test('Vercel source captures are removed without altering application pagination or accepting conflicting routes', async () => {
  await withProxy({}, async call => {
    const cursor = '17c4d8af-3950-44e1-84a0-f8b4d38c0862';
    for (const url of [
      `/api/gateway?__pamofi_path=staff%2Fusers&path=staff%2Fusers&after=${cursor}`,
      `/api/staff/users?__pamofi_path=staff%2Fusers&path=staff%2Fusers&after=${cursor}`,
      `/api/staff/users?path=staff%2Fusers&after=${cursor}`,
    ]) {
      const response = await call(url);
      assert.equal(response.status, 200);
      assert.equal(events.at(-1).url, `/api/staff/users?after=${cursor}`);
    }
    for (const url of [
      '/api/gateway?__pamofi_path=staff%2Fusers&path=staff%2Faudit',
      '/api/staff/users?path=staff%2Fusers&path=staff%2Fusers',
      '/api/staff/users?path=staff%2Fusers&%70ath=staff%2Fusers',
      '/api/staff/users?path=..%2Fstaff%2Fusers',
    ]) {
      const before = events.length;
      const response = await call(url);
      assert.equal(response.status, 400, url);
      assert.equal(events.length, before);
      privateResponse(response);
    }
  });
});

test('v2 routes preserve exact customer/staff separation, native query bounds and original transport fences', async () => {
  await withProxy({ env: { ...env, PAMOFI_NATIVE_CUSTOMER_ENABLED: 'true', PAMOFI_NATIVE_CUSTOMER_QUALIFIED: 'true' } }, async call => {
    const headers = { origin: env.PAMOFI_PUBLIC_ORIGIN, 'x-pasofi-native-customer': '1', cookie: '__Host-pamofi_session=customer; __Host-pamofi_staff_session=do-not-forward' };
    for (const path of ['/api/v2/access?limit=100&offset=0', '/api/v2/usage?view=activity&offset=0',
      '/api/v2/orders?requestKey=abcdefghijklmnop', `/api/v2/orders/${id}/status`,
      `/api/v2/payments/methods?siteId=${id}&bundleId=unlimited-day-v1`, `/api/v2/receipt-pairings/${id}`]) {
      const response = await call(path, { headers });
      assert.equal(response.status, 200, path); privateResponse(response);
      assert.equal(events.at(-1).url, path); assert.equal(events.at(-1).headers.cookie, '__Host-pamofi_session=customer');
    }
    for (const path of ['/api/v2/agent-checkouts/preview', '/api/v2/orders', '/api/v2/receipt-pairings',
      `/api/v2/receipt-pairings/${id}/cancel`, '/api/v2/vouchers/redeem', '/api/v2/network/credentials', `/api/v2/orders/${id}/checkout`]) {
      const response = await call(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': id }, body: '{}' });
      assert.equal(response.status, 200, path); assert.equal(events.at(-1).url, path); privateResponse(response);
    }
    for (const [path, method, status] of [
      ['/api/v2/staff/inventory', 'GET', 404], ['/api/v2/staff/sales', 'POST', 404], ['/api/v2/admin/bundles', 'GET', 404],
      ['/api/v2/session', 'POST', 404], ['/api/v2/recovery', 'POST', 404], ['/api/v2/network/disconnect', 'POST', 404],
      [`/api/v2/orders/${id}/demo-confirm`, 'POST', 404], ['/api/v2/usage?view=activity&customerId=' + id, 'GET', 400],
      ['/api/v2/usage?entitlementIds=' + id + '&view=activity', 'GET', 400], ['/api/v2/access?limit=1&limit=2', 'GET', 400],
      ['/api/v2/orders?requestKey=abcdefghijklmnop', 'POST', 400], ['/api/v2/orders', 'DELETE', 405],
    ]) {
      const before = events.length;
      assert.equal((await call(path, { method, headers })).status, status, path);
      assert.equal(events.length, before, path + ' must not reach the upstream');
    }
    for (const [path, method] of [['/api/v2/staff/inventory', 'GET'], ['/api/v2/staff/sales', 'POST'],
      ['/api/v2/admin/bundles', 'POST'], ['/api/v2/admin/bundles/unlimited-day-v1', 'PATCH'],
      ['/api/v2/admin/inventory/allocations', 'POST'], [`/api/v2/orders/${id}/demo-confirm`, 'POST']]) {
      const response = await call(path, { method, headers: { origin: env.PAMOFI_PUBLIC_ORIGIN, cookie: '__Host-pamofi_staff_session=staff' } });
      assert.equal(response.status, 200, path); assert.equal(events.at(-1).headers.cookie, '__Host-pamofi_staff_session=staff');
    }
  });
});

test('unqualified native v2 catalogue remains public and strips account cookies without enabling private routes', async () => {
  await withProxy({}, async call => {
    const headers = { origin: env.PAMOFI_PUBLIC_ORIGIN, 'x-pasofi-native-customer': '1', cookie: '__Host-pamofi_session=do-not-forward' };
    assert.equal((await call('/api/v2/bundles', { headers })).status, 200);
    assert.equal(events.at(-1).headers.cookie, undefined);
    const before = events.length;
    assert.equal((await call('/api/v2/usage', { headers })).status, 503);
    assert.equal(events.length, before);
  });
});
