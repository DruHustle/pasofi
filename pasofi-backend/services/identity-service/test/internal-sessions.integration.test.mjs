import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import pg from 'pg';
import { buildApp } from '../dist/app.js';
const url = process.env.PAMOFI_TEST_DATABASE_URL, origin = 'http://localhost:5173', issuer = 'https://issuer.example.test/';
const secret = 'DEMO_ONLY_insecure_local_service_secret_123456789';
const hash = token => createHash('sha256').update(token).digest();
const fresh = () => randomBytes(32).toString('base64url');
const pair = response => response.split(';')[0];
const attributes = response => response.split(';').slice(1).join(';');

async function setup() {
  Object.assign(process.env, { DATABASE_URL: url, APP_ENV: 'demo', NODE_ENV: 'development', PUBLIC_ORIGIN: origin, INTERNAL_IDENTITY_SECRET: secret, SESSION_CREATION_SECRET: 'DEMO_ONLY_insecure_local_session_creation_secret_123456789' });
  const pool = new pg.Pool({ connectionString: url, max: 4 }), app = buildApp(), customers = [];
  const token = (scope, subject = 'prepaid-access') => new SignJWT({ scope }).setProtectedHeader({ alg: 'HS256' }).setIssuer(subject).setSubject(subject).setAudience('identity').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(secret));
  const f = {
    pool, app,
    async guest() {
      const created = await app.inject({ method: 'POST', url: '/v1/session', headers: { origin, 'idempotency-key': fresh() } });
      assert.equal(created.statusCode, 201);
      customers.push(created.json().customerId);
      return { id: created.json().customerId, header: created.headers['set-cookie'], cookie: pair(created.headers['set-cookie']) };
    },
    link: id => pool.query('INSERT INTO customer_onesa_identities(issuer,subject,customer_id) VALUES($1,$2,$3)', [issuer, randomUUID(), id]),
    async member(id, expires = "now()+interval '1 day'", renewalExpires) {
      const value = fresh(), renewal = renewalExpires ? randomUUID() : null;
      if (renewal) await pool.query(`INSERT INTO onesa_session_renewals(id,subject,provider_subject,client_id,access_ciphertext,refresh_ciphertext,access_expires_at,expires_at)
        VALUES($1,$2,'test','test','test','test',now(),${renewalExpires})`, [renewal, randomUUID()]);
      await pool.query(`INSERT INTO customer_onesa_sessions(token_hash,customer_id,access_ciphertext,expires_at,renewal_id) VALUES($1,$2,'test',${expires},$3)`, [hash(value), id, renewal]);
      return `pamofi_demo_session=${value}`;
    },
    async open(customerId, cookie, scope = 'identity:open-guest', subject) {
      return app.inject({ method: 'POST', url: '/internal/v1/guest-sessions', payload: { customerId }, headers: { authorization: `Bearer ${await token(scope, subject)}`, ...(cookie ? { cookie } : {}) } });
    },
    async standing(id, scope = 'identity:standing') {
      const answer = await app.inject({ url: `/internal/v1/customers/${id}/standing`, headers: { authorization: `Bearer ${await token(scope)}` } });
      return answer.statusCode === 200 ? answer.json() : answer.statusCode;
    },
    who: async cookie => { const answer = await app.inject({ url: '/v1/session', headers: { cookie } }); return answer.statusCode === 200 ? answer.json() : answer.statusCode; },
    rows: async id => (await pool.query('SELECT opened_by_voucher,revoked_at IS NOT NULL AS ended FROM customer_sessions WHERE customer_id=$1 ORDER BY created_at', [id])).rows,
    async cleanup() {
      for (const table of ['customer_account_closures', 'customer_onesa_identities', 'customer_onesa_sessions', 'customer_handoffs', 'customer_sessions']) await pool.query(`DELETE FROM ${table} WHERE customer_id=ANY($1::uuid[])`, [customers]);
      await pool.query("DELETE FROM onesa_session_renewals WHERE provider_subject='test'");
      await pool.query('DELETE FROM customers WHERE id=ANY($1::uuid[])', [customers]);
      await pool.end(); await app.close();
    },
  };
  return f;
}

test('a guest opens again in another browser, with the cookie every guest gets', { skip: !url }, async () => {
  const f = await setup();
  try {
    const owner = await f.guest(), window = await f.guest();
    const opened = await f.open(owner.id, window.cookie);
    assert.equal(opened.statusCode, 200, opened.body);
    assert.equal(opened.headers['cache-control'], 'no-store');
    assert.equal(opened.headers['set-cookie'], undefined, 'the cookie is for the browser, not for prepaid-access');
    const { setCookie, ...rest } = opened.json();
    assert.deepEqual(rest, {});
    assert.match(setCookie, /^pamofi_demo_session=[A-Za-z0-9_-]{43};/);
    assert.equal(attributes(setCookie), attributes(owner.header), 'the same attributes as POST /v1/session');
    assert.deepEqual(await f.who(pair(setCookie)), { customerId: owner.id, guest: true });
    const days = (await f.pool.query('SELECT extract(epoch FROM expires_at-now())::float/86400 AS days FROM customer_sessions WHERE token_hash=$1', [hash(pair(setCookie).split('=')[1])])).rows[0].days;
    assert.ok(days > 29.9 && days <= 30);
    // The window's own guest ends, and the owner's first window stays open.
    assert.equal(await f.who(window.cookie), 401);
    assert.deepEqual(await f.who(owner.cookie), { customerId: owner.id, guest: true });
    assert.deepEqual(await f.rows(window.id), [{ opened_by_voucher: false, ended: true }]);
    assert.deepEqual(await f.rows(owner.id), [{ opened_by_voucher: false, ended: false }, { opened_by_voucher: true, ended: false }]);
    // An opened window is an ordinary guest window: it renews with the same cookie.
    const renewed = await f.app.inject({ method: 'POST', url: '/v1/session', headers: { origin, cookie: pair(setCookie) } });
    assert.deepEqual([renewed.statusCode, renewed.json(), renewed.headers['set-cookie']], [200, { customerId: owner.id }, setCookie]);
  } finally { await f.cleanup(); }
});

test('a repeated request gets the same cookie and opens nothing else', { skip: !url }, async () => {
  const f = await setup();
  try {
    const owner = await f.guest(), window = await f.guest(), other = await f.guest();
    const together = await Promise.all(Array.from({ length: 4 }, () => f.open(owner.id, window.cookie)));
    assert.deepEqual(together.map(answer => answer.statusCode), [200, 200, 200, 200]);
    const again = await f.open(owner.id, window.cookie);
    assert.equal(new Set([...together, again].map(answer => answer.json().setCookie)).size, 1);
    assert.equal((await f.rows(owner.id)).length, 2);
    // The ended cookie opens only the guest it opened before.
    const elsewhere = await f.open(other.id, window.cookie);
    assert.deepEqual([elsewhere.statusCode, elsewhere.json()], [401, { error: 'not_authenticated' }]);
    // After signing out of the opened window it opens nothing at all.
    const cookie = pair(again.json().setCookie);
    assert.equal((await f.app.inject({ method: 'DELETE', url: '/v1/session', headers: { origin, cookie } })).statusCode, 204);
    assert.equal((await f.open(owner.id, window.cookie)).statusCode, 401);
    for (const cookie of [undefined, 'pamofi_demo_session=short', `pamofi_demo_session=${fresh()}`]) {
      const unknown = await f.open(owner.id, cookie);
      assert.deepEqual([unknown.statusCode, unknown.json()], [401, { error: 'not_authenticated' }]);
    }
    await f.pool.query("UPDATE customer_sessions SET expires_at=now()-interval '1 second' WHERE customer_id=$1", [other.id]);
    assert.equal((await f.open(owner.id, other.cookie)).statusCode, 401, 'an expired window opens nothing');
    assert.equal((await f.rows(owner.id)).length, 2);
  } finally { await f.cleanup(); }
});

test('accounts never open this way, and a signed-in customer stays signed in', { skip: !url }, async () => {
  const f = await setup();
  try {
    const owner = await f.guest(), account = await f.guest(), closed = await f.guest(), window = await f.guest();
    await f.link(account.id);
    await f.pool.query('INSERT INTO customer_account_closures(customer_id,provider_subject,provider_deleted_at) VALUES($1,NULL,now())', [closed.id]);
    const signedIn = await f.member(account.id), lapsed = await f.member(account.id, "now()-interval '1 day'");
    for (const target of [account, closed]) {
      const answer = await f.open(target.id, window.cookie);
      assert.deepEqual([answer.statusCode, answer.json()], [409, { error: 'member_target' }]);
      assert.equal((await f.open(target.id)).json().error, 'member_target', 'also told without a browser');
    }
    // A sign-in, one that ran out, a session opened with an account's key, and a guest window whose guest has an account since.
    const recovered = fresh();
    await f.pool.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at,recovered) VALUES($1,$2,now()+interval '1 day',true)", [hash(recovered), account.id]);
    for (const cookie of [signedIn, lapsed, `pamofi_demo_session=${recovered}`, account.cookie]) {
      const answer = await f.open(owner.id, cookie);
      assert.deepEqual([answer.statusCode, answer.json()], [409, { error: 'member_session' }]);
    }
    assert.equal((await f.pool.query('SELECT 1 FROM customer_onesa_sessions WHERE customer_id=$1 AND revoked_at IS NULL', [account.id])).rowCount, 2);
    assert.deepEqual(await f.who(window.cookie), { customerId: window.id, guest: true });
    assert.equal((await f.rows(owner.id)).length, 1);
    // A guest who gets an account after the first answer does not open again with a repeated request.
    assert.equal((await f.open(owner.id, window.cookie)).statusCode, 200);
    await f.link(owner.id);
    assert.equal((await f.open(owner.id, window.cookie)).json().error, 'member_target');
  } finally { await f.cleanup(); }
});

test('one guest opens five times a day, also when many ask at once', { skip: !url }, async () => {
  const f = await setup();
  try {
    const owner = await f.guest(), windows = await Promise.all(Array.from({ length: 8 }, () => f.guest()));
    const answers = await Promise.all(windows.map(window => f.open(owner.id, window.cookie)));
    assert.equal(answers.filter(answer => answer.statusCode === 200).length, 5);
    const refused = answers.flatMap((answer, index) => answer.statusCode === 200 ? [] : [[answer, windows[index]]]);
    for (const [answer, window] of refused) {
      assert.deepEqual([answer.statusCode, answer.json()], [409, { error: 'too_many' }]);
      assert.deepEqual(await f.who(window.cookie), { customerId: window.id, guest: true }, 'a refused window keeps its guest');
    }
    // A repeated request is no new opening, and the next day there are five more.
    assert.equal((await f.open(owner.id, windows[answers.findIndex(answer => answer.statusCode === 200)].cookie)).statusCode, 200);
    await f.pool.query("UPDATE customer_sessions SET created_at=now()-interval '25 hours' WHERE customer_id=$1", [owner.id]);
    assert.equal((await f.open(owner.id, refused[0][1].cookie)).statusCode, 200);
  } finally { await f.cleanup(); }
});

test('standing says whether anybody is still signed in', { skip: !url }, async () => {
  const f = await setup();
  try {
    const guest = await f.guest(), account = await f.guest();
    assert.deepEqual(await f.standing(guest.id), { open: true });
    assert.deepEqual(await f.standing(randomUUID()), { open: false });
    assert.equal((await f.app.inject({ method: 'DELETE', url: '/v1/session', headers: { origin, cookie: guest.cookie } })).statusCode, 204);
    assert.deepEqual(await f.standing(guest.id), { open: false }, 'signed out');
    await f.pool.query("UPDATE customer_sessions SET revoked_at=NULL,expires_at=now()-interval '1 second' WHERE customer_id=$1", [guest.id]);
    assert.deepEqual(await f.standing(guest.id), { open: false }, 'expired');
    // The guest window of somebody who has an account since is no sign-in.
    await f.link(account.id);
    assert.deepEqual(await f.standing(account.id), { open: false });
    await f.member(account.id, "now()-interval '1 second'");
    await f.member(account.id, undefined, "now()-interval '1 second'");
    assert.deepEqual(await f.standing(account.id), { open: false }, 'a sign-in that is not renewed any more');
    await f.member(account.id, undefined, "now()+interval '1 day'");
    assert.deepEqual(await f.standing(account.id), { open: true });
    await f.pool.query('UPDATE customer_onesa_sessions SET revoked_at=now() WHERE customer_id=$1', [account.id]);
    await f.pool.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at,recovered) VALUES($1,$2,now()+interval '1 day',true)", [hash(fresh()), account.id]);
    assert.deepEqual(await f.standing(account.id), { open: true }, "opened with the account's own key");
    await f.pool.query('INSERT INTO customer_account_closures(customer_id,provider_subject,provider_deleted_at) VALUES($1,NULL,now())', [account.id]);
    assert.deepEqual(await f.standing(account.id), { open: false }, 'deleted');
  } finally { await f.cleanup(); }
});

test('only prepaid-access may ask, each question with its own scope', { skip: !url }, async () => {
  const f = await setup();
  try {
    const owner = await f.guest(), window = await f.guest();
    for (const scope of ['identity:resolve', 'identity:standing']) assert.equal((await f.open(owner.id, window.cookie, scope)).statusCode, 403);
    for (const scope of ['identity:resolve', 'identity:open-guest']) assert.equal(await f.standing(owner.id, scope), 403);
    assert.equal((await f.open(owner.id, window.cookie, 'identity:open-guest', 'network')).statusCode, 401);
    for (const request of [{ url: `/internal/v1/customers/${owner.id}/standing` }, { method: 'POST', url: '/internal/v1/guest-sessions', payload: { customerId: owner.id }, headers: { cookie: window.cookie } }, { method: 'POST', url: '/internal/v1/guest-sessions' }]) assert.equal((await f.app.inject(request)).statusCode, 401);
    assert.equal((await f.open('not-a-customer', window.cookie)).statusCode, 400);
    assert.equal((await f.rows(owner.id)).length, 1);
    delete process.env.SESSION_CREATION_SECRET;
    assert.equal((await f.open(owner.id, window.cookie)).statusCode, 503);
    assert.deepEqual(await f.who(window.cookie), { customerId: window.id, guest: true });
  } finally { await f.cleanup(); }
});

test('in production the opened window gets the cookie that only its own https address can read', { skip: !url }, async () => {
  const f = await setup(), live = 'https://wifi.example.test';
  Object.assign(process.env, { APP_ENV: 'production', NODE_ENV: 'production', PUBLIC_ORIGIN: live, INTERNAL_IDENTITY_SECRET: randomBytes(32).toString('hex'), SESSION_CREATION_SECRET: randomBytes(32).toString('hex') });
  const app = buildApp(), created = [];
  try {
    const guest = async () => { const answer = await app.inject({ method: 'POST', url: '/v1/session', headers: { origin: live, 'idempotency-key': fresh() } }); created.push(answer.json().customerId); return { id: answer.json().customerId, header: answer.headers['set-cookie'] }; };
    const owner = await guest(), window = await guest();
    const authorization = 'Bearer ' + await new SignJWT({ scope: 'identity:open-guest' }).setProtectedHeader({ alg: 'HS256' }).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('identity').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(process.env.INTERNAL_IDENTITY_SECRET));
    const opened = await app.inject({ method: 'POST', url: '/internal/v1/guest-sessions', payload: { customerId: owner.id }, headers: { authorization, cookie: pair(window.header) } });
    assert.equal(opened.statusCode, 200, opened.body);
    assert.match(opened.json().setCookie, /^__Host-pamofi_session=[A-Za-z0-9_-]{43}; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    assert.equal(attributes(opened.json().setCookie), attributes(owner.header));
  } finally {
    await f.pool.query('DELETE FROM customer_sessions WHERE customer_id=ANY($1::uuid[])', [created]); await f.pool.query('DELETE FROM customers WHERE id=ANY($1::uuid[])', [created]);
    await app.close(); await f.cleanup();
  }
});
