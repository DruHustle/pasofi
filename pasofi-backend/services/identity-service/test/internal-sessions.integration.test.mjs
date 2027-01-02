import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import pg from 'pg';
import { buildApp } from '../dist/app.js';
const url = process.env.PAMOFI_TEST_DATABASE_URL, origin = 'http://localhost:5173', issuer = 'https://issuer.example.test/';
const secret = 'DEMO_ONLY_insecure_local_service_secret_123456789';
const hash = token => createHash('sha256').update(token).digest();
// The name that prepaid-access gives to the browser window with this cookie.
const windowKey = cookie => createHmac('sha256', Buffer.from(hkdfSync('sha256', secret, '', 'pasofi-windows', 32))).update(hash(cookie.split('=')[1])).digest('hex');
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
    async open(customerId, cookie, scope = 'identity:open-guest', subject, more) {
      return app.inject({ method: 'POST', url: '/internal/v1/guest-sessions', payload: { customerId, ...more }, headers: { authorization: `Bearer ${await token(scope, subject)}`, ...(cookie ? { cookie } : {}) } });
    },
    /** One more window of this guest, opened with its voucher code. */
    async opened(customerId) { const answer = await f.open(customerId, (await f.guest()).cookie); assert.equal(answer.statusCode, 200, answer.body); return pair(answer.json().setCookie); },
    async endOthers(cookie, scope = 'identity:end-others', subject) {
      const answer = await app.inject({ method: 'POST', url: '/internal/v1/guest-sessions/end-others', headers: { authorization: `Bearer ${await token(scope, subject)}`, ...(cookie ? { cookie } : {}) } });
      return answer.statusCode === 200 ? answer.json() : [answer.statusCode, answer.json().error];
    },
    async standing(id, scope = 'identity:standing', query = '') {
      const answer = await app.inject({ url: `/internal/v1/customers/${id}/standing${query}`, headers: { authorization: `Bearer ${await token(scope)}` } });
      return answer.statusCode === 200 ? answer.json() : answer.statusCode;
    },
    window: (id, cookie) => f.standing(id, undefined, '?window=' + windowKey(cookie)),
    signOut: async cookie => assert.equal((await app.inject({ method: 'DELETE', url: '/v1/session', headers: { origin, cookie } })).statusCode, 204),
    who: async cookie => { const answer = await app.inject({ url: '/v1/session', headers: { cookie } }); return answer.statusCode === 200 ? answer.json() : answer.statusCode; },
    rows: async id => (await pool.query('SELECT opened_by_voucher,revoked_at IS NOT NULL AS ended FROM customer_sessions WHERE customer_id=$1 ORDER BY created_at', [id])).rows,
    async cleanup() {
      for (const table of ['customer_account_closures', 'customer_recovery', 'customer_onesa_identities', 'customer_onesa_sessions', 'customer_handoffs', 'customer_sessions']) await pool.query(`DELETE FROM ${table} WHERE customer_id=ANY($1::uuid[])`, [customers]);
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

test('a guest who pays ends the other windows that a voucher opened, and nothing else', { skip: !url }, async () => {
  const f = await setup();
  try {
    const owner = await f.guest(), other = await f.guest(), elsewhere = await f.opened(other.id);
    const first = await f.opened(owner.id), second = await f.opened(owner.id), paying = await f.opened(owner.id);
    assert.deepEqual(await f.endOthers(paying), { ended: 2 });
    assert.deepEqual([await f.who(first), await f.who(second)], [401, 401]);
    for (const [cookie, id] of [[paying, owner.id], [owner.cookie, owner.id], [elsewhere, other.id]]) assert.deepEqual(await f.who(cookie), { customerId: id, guest: true });
    assert.deepEqual(await f.endOthers(paying), { ended: 0 }, 'asked again');
    // The window in which the code was first redeemed pays in the same way.
    assert.deepEqual(await f.endOthers(owner.cookie), { ended: 1 });
    assert.equal(await f.who(paying), 401);
    for (const cookie of [undefined, 'pamofi_demo_session=short', `pamofi_demo_session=${fresh()}`, paying]) assert.deepEqual(await f.endOthers(cookie), [401, 'not_authenticated']);
  } finally { await f.cleanup(); }
});

test('of two windows that pay at once one goes on, and a code entered just then opens before or after', { skip: !url }, async () => {
  const f = await setup();
  try {
    for (let round = 0; round < 5; round++) {
      const owner = await f.guest(), windows = [await f.opened(owner.id), await f.opened(owner.id)], late = await f.guest();
      const [one, two, opening] = await Promise.all([...windows.map(cookie => f.endOthers(cookie)), f.open(owner.id, late.cookie)]);
      assert.equal(opening.statusCode, 200);
      const went = [one, two].filter(answer => !Array.isArray(answer));
      assert.equal(went.length, 1, JSON.stringify([one, two]));
      const live = await Promise.all([...windows, pair(opening.json().setCookie)].map(cookie => f.who(cookie)));
      assert.equal(live.slice(0, 2).filter(answer => answer !== 401).length, 1, 'the window that goes on keeps its own session');
      assert.equal(live[2] === 401 ? 2 : 1, went[0].ended);
    }
  } finally { await f.cleanup(); }
});

test('a window that moves to another browser while the guest pays ends too', { skip: !url }, async () => {
  const f = await setup(), hold = await f.pool.connect(), pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const waiting = async count => { for (const end = Date.now() + 5000; (await f.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n < count;) { assert.ok(Date.now() < end, 'nobody waits'); await pause(20); } };
  const move = handoffCode => f.app.inject({ method: 'POST', url: '/v1/handoff/redeem', headers: { origin }, payload: { handoffCode } });
  try {
    const owner = await f.guest();
    for (const first of ['moving', 'paying']) {
      const window = await f.opened(owner.id);
      const { handoffCode } = (await f.app.inject({ method: 'POST', url: '/v1/handoff', headers: { origin, cookie: window }, payload: {} })).json();
      // Stretches the moment: moving waits for the code's row, paying for the row of the window.
      await hold.query('BEGIN');
      await hold.query(first === 'moving' ? 'SELECT 1 FROM customer_handoffs WHERE customer_id=$1 FOR UPDATE' : 'SELECT 1 FROM customer_sessions WHERE customer_id=$1 AND opened_by_voucher FOR UPDATE', [owner.id]);
      const start = { moving: () => move(handoffCode), paying: () => f.endOthers(owner.cookie) };
      const one = start[first](); await waiting(1);
      const two = start[first === 'moving' ? 'paying' : 'moving'](); await waiting(2);
      await hold.query('COMMIT');
      const [moved, ended] = first === 'moving' ? [await one, await two] : [await two, await one];
      assert.deepEqual([moved.statusCode, ended], first === 'moving' ? [200, { ended: 2 }] : [401, { ended: 1 }], first);
      assert.equal(await f.who(window), 401);
      if (moved.statusCode === 200) assert.equal(await f.who(pair(moved.headers['set-cookie'])), 401, 'the window after the handoff');
      assert.deepEqual(await f.who(owner.cookie), { customerId: owner.id, guest: true });
    }
  } finally { await hold.query('ROLLBACK').catch(() => undefined); hold.release(); await f.cleanup(); }
});

test('everything that ends, opens or moves the windows of one guest at once comes to an end', { skip: !url }, async () => {
  const f = await setup();
  try {
    for (let round = 0; round < 4; round++) {
      const owner = await f.guest(), windows = [await f.opened(owner.id), await f.opened(owner.id)], codes = [];
      for (const cookie of [owner.cookie, ...windows]) codes.push((await f.app.inject({ method: 'POST', url: '/v1/handoff', headers: { origin, cookie }, payload: {} })).json().handoffCode);
      const late = [await f.guest(), await f.guest()];
      let timer;
      const answers = await Promise.race([new Promise((_, reject) => { timer = setTimeout(() => reject(Error('still waiting')), 20_000); }), Promise.all([
        ...codes.flatMap(handoffCode => [0, 1].map(() => f.app.inject({ method: 'POST', url: '/v1/handoff/redeem', headers: { origin }, payload: { handoffCode } }))),
        ...[owner.cookie, owner.cookie, ...windows].map(async cookie => ({ statusCode: (await f.endOthers(cookie))[0] ?? 200 })),
        ...late.map(guest => f.open(owner.id, guest.cookie)),
        ...windows.map(cookie => f.app.inject({ method: 'POST', url: '/v1/handoff', headers: { origin, cookie }, payload: {} })),
        f.app.inject({ method: 'DELETE', url: '/v1/session', headers: { origin, cookie: windows[0] } }),
      ])]).finally(() => clearTimeout(timer));
      // 503 would be a broken deadlock.
      for (const answer of answers) assert.ok([200, 201, 204, 401].includes(answer.statusCode), String(answer.statusCode));
      // The guest's own window is always there, and the next payment still ends whatever was opened last.
      await f.endOthers(owner.cookie);
      assert.deepEqual(new Set((await f.rows(owner.id)).filter(row => !row.ended).map(row => row.opened_by_voucher)), new Set([false]));
    }
  } finally { await f.cleanup(); }
});

test('a signed-in customer who pays ends nothing', { skip: !url }, async () => {
  const f = await setup();
  try {
    const account = await f.guest(), window = await f.opened(account.id), key = fresh();
    await f.link(account.id);
    await f.pool.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at,recovered) VALUES($1,$2,now()+interval '1 day',true)", [hash(key), account.id]);
    for (const cookie of [await f.member(account.id), `pamofi_demo_session=${key}`]) for (const time of ['first', 'again']) assert.deepEqual(await f.endOthers(cookie), { ended: 0 }, time);
    // A guest window whose guest has an account since is no guest any more, and a sign-in that ran out is none.
    for (const cookie of [account.cookie, window, await f.member(account.id, "now()-interval '1 day'")]) assert.deepEqual(await f.endOthers(cookie), [401, 'not_authenticated']);
    assert.deepEqual((await f.rows(account.id)).map(row => row.ended), [false, false, false]);
  } finally { await f.cleanup(); }
});

test('a window opened with a voucher gets no recovery key, and stays one in the next browser', { skip: !url }, async () => {
  const f = await setup();
  try {
    const owner = await f.guest(), window = await f.opened(owner.id);
    const post = (url, cookie, payload) => f.app.inject({ method: 'POST', url, headers: { origin, ...(cookie ? { cookie } : {}) }, ...(payload ? { payload } : {}) });
    const refused = async cookie => { for (const answer of [await post('/v1/recovery/setup', cookie), await post('/v1/recovery/rotate', cookie, { expectedVersion: 1 })]) assert.deepEqual([answer.statusCode, answer.json()], [409, { error: 'opened_by_voucher' }]); };
    await refused(window);
    const made = await post('/v1/recovery/setup', owner.cookie);
    assert.equal(made.statusCode, 201, 'the first window still makes one');
    await refused(window);
    const { handoffCode } = (await post('/v1/handoff', window, {})).json(), moved = await post('/v1/handoff/redeem', undefined, { handoffCode });
    assert.equal(moved.json().customerId, owner.id);
    await refused(pair(moved.headers['set-cookie']));
    assert.deepEqual(await f.endOthers(owner.cookie), { ended: 2 });
    assert.equal((await post('/v1/recovery/rotate', owner.cookie, { expectedVersion: 1 })).statusCode, 200);
    // Whoever has the key is the guest, in any window.
    const restored = await post('/v1/recovery', undefined, (await post('/v1/recovery/rotate', owner.cookie, { expectedVersion: 2 })).json());
    assert.equal(restored.statusCode, 200);
    assert.deepEqual(await f.endOthers(owner.cookie), { ended: 0 });
  } finally { await f.cleanup(); }
});

test('one guest opens twenty times a day, also when many ask at once', { skip: !url }, async () => {
  const f = await setup();
  try {
    const owner = await f.guest(), windows = await Promise.all(Array.from({ length: 23 }, () => f.guest()));
    const answers = await Promise.all(windows.map(window => f.open(owner.id, window.cookie)));
    assert.equal(answers.filter(answer => answer.statusCode === 200).length, 20);
    const refused = answers.flatMap((answer, index) => answer.statusCode === 200 ? [] : [[answer, windows[index]]]);
    for (const [answer, window] of refused) {
      assert.deepEqual([answer.statusCode, answer.json()], [409, { error: 'too_many' }]);
      assert.deepEqual(await f.who(window.cookie), { customerId: window.id, guest: true }, 'a refused window keeps its guest');
    }
    // A repeated request is no new opening, and the next day there are twenty more.
    assert.equal((await f.open(owner.id, windows[answers.findIndex(answer => answer.statusCode === 200)].cookie)).statusCode, 200);
    await f.pool.query("UPDATE customer_sessions SET created_at=now()-interval '25 hours' WHERE customer_id=$1", [owner.id]);
    assert.equal((await f.open(owner.id, refused[0][1].cookie)).statusCode, 200);
  } finally { await f.cleanup(); }
});

test('a bundle for several phones opens as many times more a day', { skip: !url }, async () => {
  const f = await setup();
  try {
    const owner = await f.guest(), window = await f.guest(), ask = more => f.open(owner.id, window.cookie, undefined, undefined, more);
    const before = count => f.pool.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at,opened_by_voucher) SELECT sha256(gen_random_uuid()::text::bytea),$1,now()+interval '1 day',true FROM generate_series(1,$2)", [owner.id, count]);
    await before(20);
    for (const more of [undefined, { phones: 1 }]) assert.deepEqual((await ask(more)).json(), { error: 'too_many' });
    await before(39);
    assert.deepEqual((await ask({ phones: 2 })).json(), { error: 'too_many' });
    assert.equal((await ask({ phones: 3 })).statusCode, 200, 'the sixtieth');
    const next = await f.guest();
    assert.deepEqual((await f.open(owner.id, next.cookie, undefined, undefined, { phones: 3 })).json(), { error: 'too_many' });
    assert.equal((await f.open(owner.id, next.cookie, undefined, undefined, { phones: 5 })).statusCode, 200);
    const last = await f.guest();
    for (const phones of [0, 6, 2.5, -1, 'many', [2, 3]]) assert.equal((await f.open(owner.id, last.cookie, undefined, undefined, { phones })).statusCode, 400, String(phones));
    assert.equal((await f.open(owner.id, last.cookie, undefined, undefined, { phone: 2 })).statusCode, 400);
    assert.deepEqual(await f.who(last.cookie), { customerId: last.id, guest: true });
  } finally { await f.cleanup(); }
});

test('standing says what became of one window', { skip: !url }, async () => {
  const f = await setup();
  try {
    const guest = await f.guest(), other = await f.guest(), first = await f.opened(guest.id), second = await f.opened(guest.id);
    for (const cookie of [guest.cookie, first, second]) assert.deepEqual(await f.window(guest.id, cookie), { open: true, window: 'open' });
    // A cookie that is renewed for another thirty days stays the same window.
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/session', headers: { origin, cookie: first } })).statusCode, 200);
    assert.deepEqual(await f.window(guest.id, first), { open: true, window: 'open' });
    // The owner pays: the windows that a code opened end, with the time.
    await f.endOthers(guest.cookie);
    const ended = (await f.pool.query('SELECT revoked_at FROM customer_sessions WHERE token_hash=$1', [hash(first.split('=')[1])])).rows[0].revoked_at;
    assert.deepEqual(await f.window(guest.id, first), { open: true, window: 'ended', endedAt: ended.toISOString() });
    assert.deepEqual(await f.window(guest.id, guest.cookie), { open: true, window: 'open' });
    // The window in which the bundle was bought is not told apart from an open one. The last one leaves nobody signed in.
    await f.signOut(guest.cookie);
    assert.deepEqual(await f.window(guest.id, guest.cookie), { open: false, window: 'open' });
    // An expired one has not been ended by anybody, and after 31 days nothing is known any more.
    await f.pool.query("UPDATE customer_sessions SET revoked_at=NULL,expires_at=now()-interval '30 days' WHERE customer_id=$1", [guest.id]);
    assert.deepEqual(await f.window(guest.id, second), { open: false, window: 'open' });
    await f.pool.query("UPDATE customer_sessions SET expires_at=now()-interval '32 days' WHERE customer_id=$1", [guest.id]);
    assert.deepEqual(await f.window(guest.id, second), { open: false });
    // Somebody else's window, one that nobody has, and anything that is no key add nothing.
    const key = windowKey(other.cookie);
    for (const query of ['?window=' + key, '?window=' + randomBytes(32).toString('hex')]) assert.deepEqual(await f.standing(guest.id, undefined, query), { open: false });
    for (const query of ['?window=', '?window=' + key.toUpperCase(), '?window=' + key + '0', `?window=${key}&window=${key}`, '?windows=' + key,
      '?window=' + hash(other.cookie.split('=')[1]).toString('hex')]) assert.deepEqual(await f.standing(other.id, undefined, query), { open: true }, query);
    assert.deepEqual(await f.standing(randomUUID(), undefined, '?window=' + key), { open: false });
  } finally { await f.cleanup(); }
});

test('standing says which window of a customer with a login was signed out', { skip: !url }, async () => {
  const f = await setup();
  try {
    const account = await f.guest(); await f.link(account.id);
    const day = "now()+interval '1 day'", kept = await f.member(account.id, day, day), plain = await f.member(account.id);
    const out = await f.member(account.id, day, day), reset = await f.member(account.id, day, "now()-interval '1 minute'"), past = `'${new Date(Date.now() - 3600_000).toISOString()}'`, over = await f.member(account.id, past, past);
    await f.pool.query('UPDATE customer_onesa_sessions SET revoked_at=now() WHERE token_hash=$1', [hash(out.split('=')[1])]);
    for (const cookie of [kept, plain]) assert.deepEqual(await f.window(account.id, cookie), { open: true, window: 'open' });
    assert.deepEqual(await f.window(account.id, out), { open: true, window: 'signed-out' });
    assert.deepEqual(await f.window(account.id, reset), { open: true, window: 'signed-out' }, 'its renewal ended early');
    assert.deepEqual(await f.window(account.id, over), { open: true, window: 'open' }, 'its time was simply over');
    const byKey = `pamofi_demo_session=${fresh()}`;
    await f.pool.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at,recovered) VALUES($1,$2,now()+interval '1 day',true)", [hash(byKey.split('=')[1]), account.id]);
    assert.deepEqual(await f.window(account.id, byKey), { open: true, window: 'open' });
    await f.pool.query('UPDATE customer_sessions SET revoked_at=now() WHERE customer_id=$1', [account.id]);
    assert.deepEqual(await f.window(account.id, byKey), { open: true, window: 'signed-out' });
    assert.deepEqual(await f.window(account.id, account.cookie), { open: true, window: 'open' }, 'the guest window from before the login');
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
    for (const scope of ['identity:resolve', 'identity:standing', 'identity:end-others']) assert.equal((await f.open(owner.id, window.cookie, scope)).statusCode, 403);
    for (const scope of ['identity:resolve', 'identity:open-guest', 'identity:end-others']) assert.equal(await f.standing(owner.id, scope), 403);
    for (const scope of ['identity:resolve', 'identity:open-guest', 'identity:standing']) assert.deepEqual(await f.endOthers(owner.cookie, scope), [403, 'forbidden']);
    assert.equal((await f.endOthers(owner.cookie, 'identity:end-others', 'network'))[0], 401);
    assert.equal((await f.open(owner.id, window.cookie, 'identity:open-guest', 'network')).statusCode, 401);
    for (const request of [{ url: `/internal/v1/customers/${owner.id}/standing` }, { method: 'POST', url: '/internal/v1/guest-sessions', payload: { customerId: owner.id }, headers: { cookie: window.cookie } }, { method: 'POST', url: '/internal/v1/guest-sessions' }, { method: 'POST', url: '/internal/v1/guest-sessions/end-others', headers: { cookie: owner.cookie } }]) assert.equal((await f.app.inject(request)).statusCode, 401);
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
