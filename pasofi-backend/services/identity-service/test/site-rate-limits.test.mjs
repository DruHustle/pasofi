import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../dist/app.js';

// Every phone at a hotspot site shares the router's public address. These
// cases send all requests from one address and check that limits follow the
// client's own session, retry key or submitted code instead.
const url = process.env.PAMOFI_TEST_DATABASE_URL, origin = 'http://localhost:5173', site = '198.51.100.40';
const opaque = () => randomBytes(32).toString('base64url');
const settings = ['DATABASE_URL', 'APP_ENV', 'NODE_ENV', 'PUBLIC_ORIGIN', 'PUBLIC_ORIGIN_ALIASES', 'SESSION_CREATION_SECRET', 'PAMOFI_TRUST_PROXY_CIDRS', 'DATABASE_POOL_MAX'];
async function withApp(database, run) {
  const saved = Object.fromEntries(settings.map(key => [key, process.env[key]]));
  for (const key of settings) delete process.env[key];
  Object.assign(process.env, { APP_ENV: 'demo', NODE_ENV: 'development', PUBLIC_ORIGIN: origin,
    SESSION_CREATION_SECRET: 'DEMO_ONLY_insecure_local_session_creation_secret_123456789', ...(database ? { DATABASE_URL: database } : {}) });
  const app = buildApp();
  try { await run(app); }
  finally {
    await app.close();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
const send = (app, method, url, { address = site, cookie, key, payload } = {}) => app.inject({ method, url, remoteAddress: address,
  headers: { origin, ...(cookie ? { cookie } : {}), ...(key ? { 'idempotency-key': key } : {}) }, ...(payload === undefined ? {} : { payload }) });
async function repeat(count, request, expected) {
  for (let i = 0; i < count; i++) assert.equal((await request(i)).statusCode, expected, `request ${i + 1}`);
}
function limited(response) {
  assert.equal(response.statusCode, 429);
  assert.ok(Number(response.headers['retry-after']) > 0);
  assert.equal(response.headers['x-ratelimit-remaining'], '0');
  assert.equal(response.json().statusCode, 429);
}

// Without a database every route answers 503 after its limiter has counted.
test('new visitors behind one address each get their own guest-session budget', async () => {
  await withApp(null, async app => {
    const first = opaque(), second = opaque();
    await repeat(20, () => send(app, 'POST', '/v1/session', { key: first }), 503);
    limited(await send(app, 'POST', '/v1/session', { key: first }));
    assert.equal((await send(app, 'POST', '/v1/session', { key: second })).statusCode, 503);
    // Requests without any key share the address's budget, apart from keyed visitors.
    await repeat(20, () => send(app, 'POST', '/v1/session'), 503);
    limited(await send(app, 'POST', '/v1/session'));
    assert.equal((await send(app, 'POST', '/v1/session', { key: opaque() })).statusCode, 503);
    // An existing session cookie counts as that customer, not as a new key.
    const cookie = `pamofi_demo_session=${opaque()}`;
    await repeat(20, () => send(app, 'POST', '/v1/session', { cookie, key: opaque() }), 503);
    limited(await send(app, 'POST', '/v1/session', { cookie, key: opaque() }));
  });
});

test('rotating retry keys still meets the per-address guest-session ceiling', async () => {
  await withApp(null, async app => {
    // 20 + 280 = 300 requests reach the handler; the 10 rejected ones do not count.
    const looping = opaque();
    await repeat(20, () => send(app, 'POST', '/v1/session', { key: looping }), 503);
    for (let i = 0; i < 10; i++) limited(await send(app, 'POST', '/v1/session', { key: looping }));
    await repeat(280, () => send(app, 'POST', '/v1/session', { key: opaque() }), 503);
    limited(await send(app, 'POST', '/v1/session', { key: opaque() }));
    assert.equal((await send(app, 'POST', '/v1/session', { key: opaque(), address: '198.51.100.41' })).statusCode, 503);
  });
});

test('customer and staff session routes count each session, not the shared address', async () => {
  await withApp(null, async app => {
    const [one, two] = [opaque(), opaque()].map(token => `pamofi_demo_session=${token}`);
    await repeat(20, () => send(app, 'DELETE', '/v1/session', { cookie: one }), 503);
    limited(await send(app, 'DELETE', '/v1/session', { cookie: one }));
    assert.equal((await send(app, 'DELETE', '/v1/session', { cookie: two })).statusCode, 503);
    await repeat(10, () => send(app, 'POST', '/v1/handoff', { cookie: one, payload: {} }), 503);
    limited(await send(app, 'POST', '/v1/handoff', { cookie: one, payload: {} }));
    assert.equal((await send(app, 'POST', '/v1/handoff', { cookie: two, payload: {} })).statusCode, 503);
    // Unauthenticated requests exhaust only their own shared bucket.
    await repeat(20, () => send(app, 'DELETE', '/v1/staff/session'), 503);
    limited(await send(app, 'DELETE', '/v1/staff/session'));
    const agent = `pamofi_demo_staff_session=${opaque()}`;
    await repeat(20, () => send(app, 'DELETE', '/v1/staff/session', { cookie: agent }), 503);
    limited(await send(app, 'DELETE', '/v1/staff/session', { cookie: agent }));
    assert.equal((await send(app, 'DELETE', '/v1/staff/session', { cookie: `pamofi_demo_staff_session=${opaque()}` })).statusCode, 503);
  });
});

test('rotating session cookies still meets the per-address ceiling', async () => {
  await withApp(null, async app => {
    await repeat(600, () => send(app, 'DELETE', '/v1/session', { cookie: `pamofi_demo_session=${opaque()}` }), 503);
    limited(await send(app, 'DELETE', '/v1/session', { cookie: `pamofi_demo_session=${opaque()}` }));
    assert.equal((await send(app, 'DELETE', '/v1/session', { cookie: `pamofi_demo_session=${opaque()}`, address: '198.51.100.41' })).statusCode, 503);
  });
});

test('recovery and handoff attempts count per submitted credential with a per-address ceiling', async () => {
  await withApp(null, async app => {
    const reference = () => randomBytes(10).toString('base64url');
    const recover = (accountReference, address) => send(app, 'POST', '/v1/recovery', { address, payload: { accountReference, recoveryKey: opaque() } });
    const target = reference();
    await repeat(8, () => recover(target), 503);
    limited(await recover(target));
    // The same account is limited from any address; other accounts are not.
    limited(await recover(target, '203.0.113.9'));
    assert.equal((await recover(reference())).statusCode, 503);
    // One address trying many references meets the 120 ceiling.
    await repeat(120, () => recover(reference(), '203.0.113.10'), 503);
    limited(await recover(reference(), '203.0.113.10'));

    const redeem = (handoffCode, address) => send(app, 'POST', '/v1/handoff/redeem', { address, payload: { handoffCode } });
    const code = opaque();
    await repeat(10, () => redeem(code), 503);
    limited(await redeem(code));
    assert.equal((await redeem(opaque())).statusCode, 503);
    await repeat(300, () => redeem(opaque(), '203.0.113.11'), 503);
    limited(await redeem(opaque(), '203.0.113.11'));
  });
});

test('twenty-five new visitors at one site all receive guest sessions', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url }), ids = [];
  try {
    await withApp(url, async app => {
      const keys = Array.from({ length: 25 }, opaque);
      for (const key of keys) {
        const created = await send(app, 'POST', '/v1/session', { key });
        assert.equal(created.statusCode, 201, created.body);
        ids.push(created.json().customerId);
      }
      // One visitor retrying its own request is limited; its neighbours are not.
      await repeat(19, () => send(app, 'POST', '/v1/session', { key: keys[0] }), 200);
      limited(await send(app, 'POST', '/v1/session', { key: keys[0] }));
      const neighbour = await send(app, 'POST', '/v1/session', { key: keys[1] });
      assert.equal(neighbour.statusCode, 200);
      assert.equal(neighbour.json().customerId, ids[1]);
    });
  } finally {
    if (ids.length) {
      await pool.query('DELETE FROM customer_sessions WHERE customer_id=ANY($1::uuid[])', [ids]);
      await pool.query('DELETE FROM customers WHERE id=ANY($1::uuid[])', [ids]);
    }
    await pool.end();
  }
});
