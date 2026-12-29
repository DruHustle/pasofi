import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomInt, randomUUID, sign as signBytes } from 'node:crypto';
import { test } from 'node:test';
import { SignJWT, decodeJwt, exportJWK } from 'jose';
import pg from 'pg';
import { buildApp } from '../dist/app.js';
import { authenticator, makerCertificate } from './fixtures/authenticator.mjs';

// Staff stay signed in and confirm protected steps with their device. The service runs with
// PAMOFI_TEST_DATABASE_URL, which may be the restricted production role; everything a test prepares or
// makes old goes through the owner's connection (infra/production/test-roles.mjs gives both).
const url = process.env.PAMOFI_TEST_DATABASE_URL, options = { skip: !url };
const issuer = 'https://auth.onesa.eu/', recordIssuer = 'https://portal.example.invalid/api/v1/identity';
const audience = 'https://api.pasofi.mobile.onesa.eu', origin = 'https://pasofi.example.invalid', clientId = 'pasofi_isolated_client';
const ns = 'https://onesa.eu/claims/', day = 86400, now = () => Math.floor(Date.now() / 1000);
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...await exportJWK(publicKey), alg: 'RS256', use: 'sig', kid: 'one' }] };
const hash = cookie => createHash('sha256').update(cookie.split('=')[1]).digest();

// Sign-ins are counted by address, so every request of these tests comes from its own.
const address = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

async function lab(t, environment = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, {
    APP_ENV: 'production', NODE_ENV: 'production', PUBLIC_ORIGIN: origin, DATABASE_URL: url, STAFF_MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    INTERNAL_IDENTITY_SECRET: randomBytes(32).toString('hex'), PASOFI_ONESA_MODE: 'managed', PASOFI_ONESA_ISSUER: issuer,
    PASOFI_ONESA_RECORD_ISSUER: recordIssuer, PASOFI_ONESA_CLIENT_ID: clientId, PASOFI_ONESA_CLIENT_SECRET: randomBytes(48).toString('hex'),
    PASOFI_ONESA_REDIRECT_URI: origin + '/onesa-callback.html', PASOFI_ONESA_AUDIENCE: audience, PASOFI_ONESA_PUBLIC_JWKS: JSON.stringify(jwks),
    PASOFI_ONESA_SESSION_RENEWAL: 'true', PASOFI_ONESA_CUSTOMER_SESSION_DAYS: '30', ...environment,
  });
  let app = buildApp();
  const internalSecret = process.env.INTERNAL_IDENTITY_SECRET;
  const fixture = new URL(process.env.PAMOFI_TEST_STAFF_FIXTURE_URL || url), service = new URL(url);
  assert.equal(fixture.host + fixture.pathname, service.host + service.pathname);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(fixture.hostname));
  const db = new pg.Pool({ connectionString: fixture.href, max: 1 });
  const people = [], refreshTokens = new Map();
  t.after(async () => {
    await app.close();
    await db.query('DELETE FROM staff_users WHERE id=ANY($1)', [people]);
    await db.end();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  // What Onesa answers: `refresh` is the outcome of a renewal, `onesa` that of the access requests.
  const world = { refresh: 'ok', claims: {}, onesa: { status: 200, calls: [] }, offline: true, keys: true };
  let person, query;
  const sign = (claims, target, subject) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'one' }).setIssuer(issuer).setAudience(target)
    .setSubject(subject).setJti(randomUUID()).setIssuedAt().setExpirationTime('300s').sign(privateKey);
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    if (String(target) === issuer + '.well-known/openid-configuration') return Response.json({ issuer, authorization_endpoint: issuer + 'authorize',
      token_endpoint: issuer + 'oauth/token', jwks_uri: issuer + 'keys', response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] });
    if (String(target) === issuer + 'keys') return world.keys ? Response.json(jwks) : Response.json({ error: 'unavailable' }, { status: 503 });
    if (String(target) === 'https://account.onesa.eu/internal/pasofi/staff-administration') {
      world.onesa.calls.push({ method: init.method, token: decodeJwt(init.headers.Authorization.slice(7)) });
      return Response.json(world.onesa.status === 200 ? { requests: [] } : { error: 'refused' }, { status: world.onesa.status });
    }
    assert.equal(String(target), issuer + 'oauth/token', 'nothing else is ever contacted');
    const form = new URLSearchParams(init.body);
    if (form.get('grant_type') === 'refresh_token') {
      if (world.refresh === 'silent') return new Promise((_, reject) => { const stop = setTimeout(() => reject(new Error('timeout')), 5000); init.signal?.addEventListener('abort', () => { clearTimeout(stop); reject(init.signal.reason); }); });
      if (world.refresh !== 'ok') return Response.json({ error: world.refresh }, { status: world.refresh === 'server_error' ? 500 : 403 });
      const known = refreshTokens.get(form.get('refresh_token'));
      if (!known) return Response.json({ error: 'invalid_grant' }, { status: 403 });
      refreshTokens.delete(form.get('refresh_token'));
      const next = randomUUID();
      refreshTokens.set(next, known);
      // Like the real rule, a renewal carries no time of a code.
      return Response.json({ token_type: 'Bearer', refresh_token: next, access_token: await sign({ ...known.claims, renewed: true, ...world.claims }, audience, known.subject),
        id_token: await sign({ auth_time: now() }, clientId, known.subject) });
    }
    const claims = { azp: clientId, [ns + 'user_id']: person.subject, [ns + 'products']: ['pasofi'], [ns + 'roles']: [person.role] }, refresh = world.offline ? randomUUID() : undefined;
    if (refresh) refreshTokens.set(refresh, { claims, subject: 'auth0|' + person.subject });
    return Response.json({ token_type: 'Bearer', refresh_token: refresh, access_token: await sign({ ...claims, [ns + 'mfa_time']: now(), ...world.claims }, audience, 'auth0|' + person.subject),
      id_token: await sign({ nonce: query.get('nonce'), auth_time: now() }, clientId, 'auth0|' + person.subject) });
  });
  const request = (method, path, payload, cookie, headers = { origin }) => app.inject({ method, url: '/v1/' + path, remoteAddress: address(),
    headers: { ...headers, ...(cookie ? { cookie } : {}) }, ...(payload ? { payload } : {}) });
  const cookieOf = (response, name) => { const found = response.cookies.find(cookie => cookie.name === '__Host-' + name); return found && `${found.name}=${found.value}`; };
  async function hire(role = 'agent') {
    const who = { id: randomUUID(), subject: randomUUID(), role };
    await db.query("INSERT INTO staff_users(id,email,display_name,password_hash,status,role,site_ids) VALUES($1,$2,'Test seller','disabled','approved',$3,$4)",
      [who.id, who.id + '@example.invalid', role, role === 'admin' ? [] : [randomUUID()]]);
    await db.query('INSERT INTO staff_onesa_bindings(issuer,subject,staff_id) VALUES($1,$2,$3)', [recordIssuer, who.subject, who.id]);
    people.push(who.id);
    return who;
  }
  async function enter(who, held) {
    person = who;
    const start = await request('POST', 'staff/onesa/start', {}, held);
    assert.equal(start.statusCode, 200, start.body);
    query = new URL(start.json().authorizationUrl).searchParams;
    return request('POST', 'staff/onesa/complete', { state: query.get('state'), code: 'synthetic' }, [held, cookieOf(start, 'pasofi_onesa_flow')].filter(Boolean).join('; '));
  }
  async function signIn(who, held) {
    const done = await enter(who, held);
    assert.equal(done.statusCode, 200, done.body);
    return cookieOf(done, 'pamofi_staff_session');
  }
  const renewal = async cookie => (await db.query(`SELECT r.*,extract(epoch FROM r.expires_at-now())::float8 AS remaining,extract(epoch FROM now()-r.staff_mfa_at)::float8 AS proof_age,
    extract(epoch FROM s.expires_at-now())::float8 AS session_remaining FROM staff_onesa_sessions s JOIN onesa_session_renewals r ON r.id=s.renewal_id WHERE s.token_hash=$1`, [hash(cookie)])).rows[0];
  const change = async (cookie, assignment) => assert.equal((await db.query(`UPDATE onesa_session_renewals SET ${assignment}
    WHERE id=(SELECT renewal_id FROM staff_onesa_sessions WHERE token_hash=$1)`, [hash(cookie)])).rowCount, 1);
  const expireAccess = cookie => change(cookie, "access_expires_at=now()-interval '1 second'");
  const age = (cookie, minutes) => change(cookie, `staff_mfa_at=now()-interval '${minutes} minutes'`);
  const rows = async (cookie, id) => [(await db.query('SELECT 1 FROM staff_onesa_sessions WHERE token_hash=$1', [hash(cookie)])).rowCount,
    (await db.query('SELECT 1 FROM onesa_session_renewals WHERE id=$1', [id])).rowCount];
  const ask = (cookie, payload = {}) => request('POST', 'staff/passkey/options', payload, cookie);
  const answer = (cookie, response, setUp) => request('POST', 'staff/passkey', setUp ? { setUp: true, response } : { response }, cookie);
  async function turnOn(cookie, device = authenticator(origin)) {
    const offered = await ask(cookie, { setUp: true });
    assert.equal(offered.statusCode, 200, offered.body);
    const stored = await answer(cookie, device.create(offered.json()), true);
    assert.equal(stored.statusCode, 204, stored.body);
    return device;
  }
  async function resolve(cookie) {
    const token = await new SignJWT({ scope: 'staff:resolve' }).setProtectedHeader({ alg: 'HS256' }).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('identity')
      .setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(internalSecret));
    return app.inject({ url: '/internal/v1/staff/session', headers: { cookie, authorization: 'Bearer ' + token } });
  }
  /** A release: the service starts anew and has nothing in memory. */
  const restart = async () => { await app.close(); app = buildApp(); };
  return { get app() { return app; }, db, restart, world, request, hire, enter, signIn, renewal, change, expireAccess, age, rows, ask, answer, turnOn, resolve };
}
const refused = (response, status, error, label) => {
  assert.equal(response.statusCode, status, `${label ?? ''} ${response.body}`);
  assert.deepEqual(response.json(), { error }, label);
};
const session = cookie => ['GET', 'staff/session', undefined, cookie];

test('staff stay signed in while they use PasoFi, and 90 days after', options, async t => {
  // The older setting is about customers: it neither shortens nor lengthens a staff sign-in.
  const { request, hire, enter, renewal, change, expireAccess, rows, resolve } = await lab(t, { PASOFI_ONESA_SESSION_DAYS: '7' });
  const done = await enter(await hire());
  const sent = done.cookies.find(item => item.name === '__Host-pamofi_staff_session'), cookie = `${sent.name}=${sent.value}`;
  assert.equal(sent.maxAge, 400 * day);
  let row = await renewal(cookie);
  assert.ok(row.remaining > 89.9 * day && row.remaining <= 90 * day);
  assert.ok(row.session_remaining > 3000 * day, 'only the renewal ends the sign-in');
  const same = await request(...session(cookie));
  assert.equal(same.statusCode, 200, same.body);
  assert.deepEqual(same.cookies, [], 'the cookie is not sent again without a renewal');

  await expireAccess(cookie);
  await change(cookie, "expires_at=now()+interval '1 hour'");
  const renewed = await request(...session(cookie));
  assert.equal(renewed.statusCode, 200, renewed.body);
  const [again] = renewed.cookies;
  assert.deepEqual([again.name, again.value, again.maxAge, again.path, again.httpOnly, again.secure, again.sameSite],
    [sent.name, sent.value, 400 * day, '/', true, true, 'Lax'], 'the same cookie, with the same attributes');
  row = await renewal(cookie);
  assert.ok(row.remaining > 89.9 * day && row.remaining <= 90 * day, 'a renewal moves the end');
  assert.deepEqual((await request(...session(cookie))).cookies, []);

  // Any use renews, also one through the sales service.
  await expireAccess(cookie);
  await change(cookie, "expires_at=now()+interval '1 hour'");
  assert.equal((await resolve(cookie)).statusCode, 200);
  assert.ok((await renewal(cookie)).remaining > 89.9 * day);

  await change(cookie, "expires_at=now()-interval '1 second'");
  refused(await request(...session(cookie)), 401, 'onesa_sign_in_rejected');
  assert.deepEqual(await rows(cookie, row.id), [0, 0], 'an ended sign-in leaves nothing behind');
});

test('a new sign-in clears what older ones left', options, async t => {
  const { db, hire, signIn, renewal, change } = await lab(t);
  const who = await hire(), [idle, lost, fresh, kept] = [await signIn(who), await signIn(who), await signIn(who), await signIn(who)];
  const id = async cookie => (await renewal(cookie)).id;
  const ids = { idle: await id(idle), lost: await id(lost), fresh: await id(fresh), kept: await id(kept) };
  // Idle for 90 days: the renewal goes first and the session row without one follows.
  await change(idle, "expires_at=now()-interval '11 minutes'");
  await db.query("UPDATE staff_onesa_sessions SET created_at=now()-interval '31 days' WHERE token_hash=ANY($1)", [[hash(idle), hash(kept)]]);
  // Credentials whose session is gone, one of them only just stored by a sign-in that is still running.
  await change(lost, "access_expires_at=now()-interval '25 hours'");
  await db.query('DELETE FROM staff_onesa_sessions WHERE token_hash=ANY($1)', [[hash(lost), hash(fresh)]]);
  await change(kept, "access_expires_at=now()-interval '25 hours'");
  await signIn(who);
  const left = async name => (await db.query('SELECT 1 FROM onesa_session_renewals WHERE id=$1', [ids[name]])).rowCount;
  assert.deepEqual([await left('idle'), await left('lost'), await left('fresh'), await left('kept')], [0, 0, 1, 1]);
  assert.deepEqual((await db.query('SELECT token_hash FROM staff_onesa_sessions WHERE token_hash=ANY($1)', [[hash(idle), hash(kept)]])).rows, [{ token_hash: hash(kept) }]);
  await db.query('DELETE FROM onesa_session_renewals WHERE id=$1', [ids.fresh]);
});

test('a block works at the next request, however long the sign-in lasts', options, async t => {
  const { db, request, hire, signIn, renewal, rows, ask, answer, turnOn, resolve } = await lab(t);
  const blocks = {
    'signed out on all devices': 'UPDATE staff_users SET version=version+1 WHERE id=$1',
    disabled: "UPDATE staff_users SET status='disabled' WHERE id=$1",
    'another role': "UPDATE staff_users SET role='support' WHERE id=$1",
    'binding removed': 'DELETE FROM staff_onesa_bindings WHERE staff_id=$1',
  };
  for (const [block, statement] of Object.entries(blocks)) {
    const who = await hire(), uses = {
      session: { run: cookie => request(...session(cookie)) },
      'sales service': { run: cookie => resolve(cookie) },
      'ask for a proof': { run: cookie => ask(cookie) },
      'send a valid proof': { prepare: async (cookie, device) => device.get((await ask(cookie)).json()), run: (cookie, proof) => answer(cookie, proof) },
    };
    for (const use of Object.values(uses)) {
      use.cookie = await signIn(who);
      const device = await turnOn(use.cookie);
      use.prepared = await use.prepare?.(use.cookie, device);
      use.renewal = (await renewal(use.cookie)).id;
    }
    await db.query(statement, [who.id]);
    for (const [name, use] of Object.entries(uses)) {
      refused(await use.run(use.cookie, use.prepared), 401, 'onesa_sign_in_rejected', `${block}: ${name}`);
      if (block !== 'binding removed') assert.deepEqual(await rows(use.cookie, use.renewal), [0, 0], `${block}: ${name}`);
    }
  }
});

test('a short refusal by Onesa signs nobody out, a real one does', options, async t => {
  const { world, request, hire, signIn, renewal, change, expireAccess, rows } = await lab(t);
  const who = await hire('admin'), cookie = await signIn(who), { id, refresh_ciphertext: kept } = await renewal(cookie);
  await expireAccess(cookie);
  world.refresh = 'access_denied';
  for (const path of ['staff/session', 'staff/users', 'staff/audit']) refused(await request('GET', path, undefined, cookie), 503, 'onesa_unavailable', path);
  const row = await renewal(cookie);
  assert.ok(row.remaining > 89.9 * day, 'the refusal alone ends nothing');
  assert.equal(row.refresh_ciphertext, kept, 'the credential is kept for the next try');
  await change(cookie, "refused_since=now()-interval '29 minutes'");
  const { refused_since: first } = await renewal(cookie);
  refused(await request(...session(cookie)), 503, 'onesa_unavailable');
  assert.deepEqual((await renewal(cookie)).refused_since, first, 'further refusals give no more time');
  // One request fell into a restart of Onesa, and the next one comes in the morning.
  await change(cookie, "refused_since=now()-interval '12 hours'");
  world.refresh = 'ok';
  assert.equal((await request(...session(cookie))).statusCode, 200);
  assert.equal((await renewal(cookie)).refused_since, null, 'a good renewal starts afresh');

  // An outage is no refusal: nothing changes.
  await expireAccess(cookie);
  world.refresh = 'server_error';
  refused(await request(...session(cookie)), 503, 'onesa_unavailable');
  assert.ok((await renewal(cookie)).remaining > 89.9 * day);

  world.refresh = 'access_denied';
  refused(await request(...session(cookie)), 503, 'onesa_unavailable');
  await change(cookie, "refused_since=refused_since-interval '31 minutes'");
  refused(await request(...session(cookie)), 401, 'onesa_sign_in_rejected', 'refused for longer than half an hour');
  assert.deepEqual(await rows(cookie, id), [0, 0]);

  world.refresh = 'ok';
  const second = await signIn(who), ended = (await renewal(second)).id;
  await expireAccess(second);
  world.refresh = 'invalid_grant';
  refused(await request(...session(second)), 401, 'onesa_sign_in_rejected', 'an ended credential ends the sign-in at once');
  assert.deepEqual(await rows(second, ended), [0, 0]);
});

test('a renewal right after a release needs only the answer to the renewal', options, async t => {
  const { world, restart, request, hire, signIn, expireAccess } = await lab(t);
  const cookie = await signIn(await hire());
  await restart(); world.keys = false;
  // Onesa has replaced the token by then, so an error here would lose the sign-in at the next request.
  for (const time of ['first', 'second']) {
    await expireAccess(cookie);
    const answer = await request(...session(cookie));
    assert.equal(answer.statusCode, 200, `${time} ${answer.body}`);
  }
});

test('a password change at Onesa ends the staff sign-ins from before it', options, async t => {
  const { world, request, hire, signIn, renewal, expireAccess, rows } = await lab(t);
  const who = await hire(), cookie = await signIn(who), { id } = await renewal(cookie);
  world.claims = { [ns + 'password_time']: now() - 60 };
  await expireAccess(cookie);
  assert.equal((await request(...session(cookie))).statusCode, 200, 'a change before the sign-in ends nothing');
  world.claims = { [ns + 'password_time']: now() + 1 };
  await expireAccess(cookie);
  refused(await request(...session(cookie)), 401, 'onesa_sign_in_rejected');
  assert.deepEqual(await rows(cookie, id), [0, 0]);
});

test('signing out and signing in again leave no earlier sign-in alive', options, async t => {
  const { request, hire, signIn, renewal, rows } = await lab(t);
  const who = await hire(), phone = await signIn(who), tablet = await signIn(who);
  const phoneId = (await renewal(phone)).id, tabletId = (await renewal(tablet)).id;
  assert.equal((await request('DELETE', 'staff/session', undefined, phone)).statusCode, 204);
  assert.deepEqual(await rows(phone, phoneId), [0, 0]);
  assert.deepEqual(await rows(tablet, tabletId), [1, 1], 'another device stays signed in');
  assert.equal((await request(...session(tablet))).statusCode, 200);
  const verified = await signIn(who, tablet);
  assert.notEqual(verified, tablet);
  assert.deepEqual(await rows(tablet, tabletId), [0, 0]);
  assert.equal((await request(...session(verified))).statusCode, 200);
  refused(await request(...session(tablet)), 401, 'onesa_sign_in_rejected');
});

test('signing out never waits for a provider that does not answer', options, async t => {
  const { db, world, request, hire, signIn, renewal, expireAccess } = await lab(t);
  const who = await hire(), cookie = await signIn(who), { id } = await renewal(cookie);
  await expireAccess(cookie);
  world.refresh = 'silent';
  // An open workspace asks for several things at once, and each of them wants the renewal.
  const reads = [1, 2, 3].map(() => request(...session(cookie)));
  await new Promise(resolve => setTimeout(resolve, 300));
  const started = Date.now(), out = await request('DELETE', 'staff/session', undefined, cookie);
  assert.equal(out.statusCode, 204, out.body);
  assert.ok(Date.now() - started < 1500, `signed out after ${Date.now() - started} ms`);
  assert.equal((await db.query('SELECT 1 FROM staff_onesa_sessions WHERE token_hash=$1', [hash(cookie)])).rowCount, 0);
  world.refresh = 'ok';
  for (const read of await Promise.all(reads)) assert.notEqual(read.statusCode, 200);
  refused(await request(...session(cookie)), 401, 'onesa_sign_in_rejected');
  // What was left behind opens nothing and goes with a later sign-in.
  await db.query("UPDATE onesa_session_renewals SET access_expires_at=now()-interval '2 days' WHERE id=$1", [id]);
  await signIn(who);
  assert.equal((await db.query('SELECT 1 FROM onesa_session_renewals WHERE id=$1', [id])).rowCount, 0);
});

test('password and code again keep the device check of the same person in the same browser', options, async t => {
  const { db, world, request, hire, signIn, renewal, change, age, ask, answer, turnOn } = await lab(t);
  const who = await hire(), cookie = await signIn(who), device = await turnOn(cookie);
  const again = await signIn(who, cookie);
  assert.equal((await request(...session(again))).json().offerPasskey, undefined, 'it is not offered a second time');
  await age(again, 6);
  assert.equal((await answer(again, device.get((await ask(again)).json()))).statusCode, 204);
  assert.ok((await renewal(again)).proof_age < 60);

  // Nothing is handed on to another person, to another browser, or from a sign-in that has ended.
  const colleague = await hire(), without = async (cookie, label) => assert.equal((await renewal(cookie)).passkey_id, null, label);
  await without(await signIn(colleague, again), 'another person');
  const own = await signIn(who); await turnOn(own);
  await without(await signIn(who), 'another browser');
  await change(own, "expires_at=now()-interval '1 second'");
  await without(await signIn(who, own), 'a sign-in that has ended');
  // Whoever knew the old password may have turned the check on, so a change of it ends the check as well.
  const older = await signIn(who), kept = await turnOn(older);
  const earlier = cookie => db.query("UPDATE staff_onesa_sessions SET created_at=now()-interval '1 hour' WHERE token_hash=$1", [hash(cookie)]);
  await earlier(older); world.claims = { [ns + 'password_time']: now() - 7200 };
  const same = await signIn(who, older);
  assert.equal((await renewal(same)).passkey_id, kept.id, 'the password is older than both sign-ins');
  await earlier(same); world.claims = { [ns + 'password_time']: now() - 60 };
  await without(await signIn(who, same), 'a password change in between');
  world.claims = {};

  const blocked = await signIn(who); await turnOn(blocked);
  await db.query('UPDATE staff_users SET version=version+1 WHERE id=$1', [who.id]);
  await without(await signIn(who, blocked), 'signed out by an administrator');
});

test('turning the device check off leaves only password and code', options, async t => {
  const { request, hire, signIn, renewal, ask, answer, turnOn } = await lab(t);
  const who = await hire('admin'), cookie = await signIn(who), device = await turnOn(cookie);
  const remove = held => request('POST', 'staff/passkey', { remove: true }, held);
  assert.equal((await answer(cookie, device.get((await ask(cookie)).json()))).statusCode, 204);
  assert.equal((await remove(cookie)).statusCode, 204);
  const row = await renewal(cookie);
  assert.equal(row.passkey_id, null);
  assert.ok(row.proof_age >= 300, 'a proof by the old key does not set up a new one');
  assert.equal((await request(...session(cookie))).json().offerPasskey, undefined);
  refused(await ask(cookie), 409, 'passkey_not_set_up');
  refused(await ask(cookie, { setUp: true }), 428, 'staff_code_required');
  assert.equal((await remove(cookie)).statusCode, 204, 'a second time changes nothing');
  const again = await signIn(who, cookie);
  assert.equal((await request(...session(again))).json().offerPasskey, true, 'it is offered again after password and code');
  await turnOn(again);
  assert.equal((await request('POST', 'staff/passkey', { remove: true }, again, { origin: 'https://evil.example' })).statusCode, 403);
  for (const payload of [{ remove: false }, { remove: true, response: {} }]) assert.equal((await request('POST', 'staff/passkey', payload, again)).statusCode, 400);
  assert.ok((await renewal(again)).passkey_id);
  refused(await remove(undefined), 401, 'not_authenticated');
});

test('one tap sets up the device check, right after password and code only', options, async t => {
  const { db, request, hire, signIn, renewal, age, ask, answer, turnOn } = await lab(t);
  const who = await hire(), cookie = await signIn(who), device = authenticator(origin);
  assert.equal((await request(...session(cookie))).json().offerPasskey, true);
  refused(await ask(cookie), 409, 'passkey_not_set_up');
  const offered = await ask(cookie, { setUp: true });
  assert.equal(offered.statusCode, 200, offered.body);
  assert.equal(offered.headers['cache-control'], 'no-store');
  const { challenge, user, ...shown } = offered.json();
  assert.equal(Buffer.from(challenge, 'base64url').length, 32);
  assert.deepEqual([user.name, user.displayName], ['Test seller', 'Test seller']);
  assert.ok(!Buffer.from(user.id, 'base64url').includes(who.id), 'the device learns no staff number');
  assert.deepEqual([shown.rp, shown.attestation, shown.excludeCredentials, shown.pubKeyCredParams.map(item => item.alg)],
    [{ name: 'PasoFi', id: 'pasofi.example.invalid' }, 'none', [], [-7, -257]]);
  assert.deepEqual(shown.authenticatorSelection, { authenticatorAttachment: 'platform', residentKey: 'discouraged', requireResidentKey: false, userVerification: 'required' });
  const stored = await answer(cookie, device.create(offered.json()), true);
  assert.equal(stored.statusCode, 204, stored.body);
  assert.equal((await renewal(cookie)).passkey_id, device.id);
  const after = await request(...session(cookie));
  assert.equal(after.json().offerPasskey, undefined);
  assert.ok(!after.body.includes(device.id));
  refused(await ask(cookie, { setUp: true }), 409, 'passkey_already_set_up');

  // Whoever holds a signed-in phone cannot add their own finger.
  const late = await signIn(who);
  await age(late, 5);
  assert.equal((await request(...session(late))).json().offerPasskey, undefined);
  refused(await ask(late, { setUp: true }), 428, 'staff_code_required');

  // Two tabs: the first key stays.
  const twice = await signIn(who), devices = [authenticator(origin), authenticator(origin)];
  const offers = [(await ask(twice, { setUp: true })).json(), (await ask(twice, { setUp: true })).json()];
  assert.equal((await answer(twice, devices[0].create(offers[0]), true)).statusCode, 204);
  refused(await answer(twice, devices[1].create(offers[1]), true), 400, 'passkey_not_accepted');
  assert.equal((await renewal(twice)).passkey_id, devices[0].id);

  // A device may sign for itself. One that shows its maker's certificates is refused without reading them.
  const self = (bytes, key) => ({ fmt: 'packed', attStmt: new Map([['alg', -7], ['sig', signBytes('sha256', bytes, key)]]) });
  const signed = await signIn(who), own = authenticator(origin);
  assert.equal((await answer(signed, own.create((await ask(signed, { setUp: true })).json(), { statement: self }), true)).statusCode, 204);
  for (const [name, change] of Object.entries({
    'another origin': { client: { origin: 'https://pasofi.example.invalid.evil.example' } }, 'another host': { rpId: 'evil.example' }, 'nobody checked': { unverified: true },
    'a proof instead': { client: { type: 'webauthn.get' } }, certificates: { statement: (bytes, key) => { const made = self(bytes, key); made.attStmt.set('x5c', [makerCertificate(key)]); return made; } },
    'another kind of statement': { statement: () => ({ fmt: 'android-safetynet', attStmt: new Map([['ver', '1'], ['response', randomBytes(64)]]) }) },
  })) {
    const attempt = await signIn(who), offer = (await ask(attempt, { setUp: true })).json(), wrong = authenticator(origin);
    refused(await answer(attempt, wrong.create(offer, change), true), 400, 'passkey_not_accepted', name);
    refused(await answer(attempt, wrong.create(offer), true), 400, 'passkey_not_accepted', name + ', then right with the same question');
    assert.equal((await renewal(attempt)).passkey_id, null, name);
    await turnOn(attempt, wrong);
  }
  // The database itself keeps staff keys off customer sign-ins and half keys out.
  for (const assignment of ['staff_mfa_at=NULL', 'passkey_key=NULL', 'passkey_id=NULL'])
    await assert.rejects(db.query(`UPDATE onesa_session_renewals SET ${assignment} WHERE passkey_id=$1`, [device.id]), { code: '23514' });
});

test('the device check stands for password and code', options, async t => {
  const { request, hire, signIn, renewal, change, expireAccess, age, ask, answer, turnOn, resolve } = await lab(t);
  const admin = await signIn(await hire('admin')), target = await hire(), device = await turnOn(admin);
  let version = 1;
  const write = () => request('POST', `staff/users/${target.id}/revoke-sessions`, { expectedVersion: version, reason: 'Phone was lost at the site' }, admin);
  await age(admin, 6);
  refused(await write(), 428, 'staff_mfa_required');
  const asked = await ask(admin);
  assert.equal(asked.statusCode, 200, asked.body);
  const { challenge, timeout, ...question } = asked.json();
  assert.deepEqual(question, { rpId: 'pasofi.example.invalid', userVerification: 'required', allowCredentials: [{ id: device.id, type: 'public-key', transports: ['internal'] }] });
  assert.ok(challenge && timeout);
  const proven = await answer(admin, device.get(asked.json()));
  assert.equal(proven.statusCode, 204, proven.body);
  assert.equal(proven.body, '');
  const written = await write();
  assert.equal(written.statusCode, 200, written.body);
  version++;
  assert.ok(Date.now() - Date.parse((await resolve(admin)).json().mfaVerifiedAt) < 60000, 'the sales service sees it at once');

  // One proof covers five minutes, and a renewal is none.
  await age(admin, 5);
  await expireAccess(admin);
  refused(await write(), 428, 'staff_mfa_required');
  assert.ok((await renewal(admin)).proof_age >= 300);
  assert.ok(Date.now() - Date.parse((await resolve(admin)).json().mfaVerifiedAt) >= 300000);

  // Every fault is noticed, changes nothing and uses the question up.
  const agent = await hire(), other = await signIn(agent), otherDevice = await turnOn(other);
  for (const [name, change] of Object.entries({
    'another origin': { client: { origin: 'https://evil.example' } }, 'another host': { rpId: 'evil.example' }, 'nobody checked': { unverified: true },
    'a changed signature': { signature: true }, 'a set-up instead': { client: { type: 'webauthn.create' } }, 'another key ID': { answer: { id: otherDevice.id, rawId: otherDevice.id } },
  })) {
    const attempt = await signIn(agent), key = await turnOn(attempt), options = (await ask(attempt)).json();
    await age(attempt, 6);
    refused(await answer(attempt, key.get(options, change)), 400, 'passkey_not_accepted', name);
    refused(await answer(attempt, key.get(options)), 400, 'passkey_not_accepted', name + ', then right with the same question');
    assert.ok((await renewal(attempt)).proof_age >= 360, name);
  }
  const cookie = await signIn(agent), own = await turnOn(cookie);
  await age(cookie, 6);
  refused(await answer(cookie, otherDevice.get((await ask(cookie)).json())), 400, 'passkey_not_accepted', 'the key of another sign-in');
  refused(await answer(cookie, own.get((await ask(other)).json())), 400, 'passkey_not_accepted', 'the question of another sign-in');
  for (const response of [{}, { response: {} }, { response: { clientDataJSON: 'e30' } }, { response: { clientDataJSON: 7 } }])
    refused(await answer(cookie, response), 400, 'passkey_not_accepted', JSON.stringify(response));

  // A question is for one purpose: one for a set-up proves nothing, and one for a proof sets up nothing.
  const bare = await signIn(agent), offer = (await ask(bare, { setUp: true })).json(), newcomer = authenticator(origin);
  refused(await answer(bare, newcomer.get({ ...offer, rpId: offer.rp.id })), 400, 'passkey_not_accepted');
  assert.equal((await answer(bare, newcomer.create(offer), true)).statusCode, 204, 'a question of the other purpose is left alone');
  refused(await answer(cookie, own.create({ ...(await ask(cookie)).json(), rp: { id: 'pasofi.example.invalid' } }), true), 400, 'passkey_not_accepted');

  const used = (await ask(cookie)).json(), proof = own.get(used);
  assert.equal((await answer(cookie, proof)).statusCode, 204);
  await age(cookie, 6);
  refused(await answer(cookie, proof), 400, 'passkey_not_accepted', 'an answer works once');
  await change(cookie, "expires_at=now()+interval '1 hour'");
  assert.equal((await answer(cookie, own.get((await ask(cookie)).json()))).statusCode, 204);
  assert.ok((await renewal(cookie)).remaining <= 3600, 'a proof does not lengthen the sign-in');
});

test('a question for the device ends after two minutes', options, async t => {
  const { db, hire, signIn, renewal, age, ask, answer, turnOn } = await lab(t);
  const cookie = await signIn(await hire()), device = await turnOn(cookie);
  await age(cookie, 6);
  const question = (await ask(cookie)).json();
  const pending = await db.query('SELECT extract(epoch FROM expires_at-now())::float8 AS remaining,state_hash FROM staff_onesa_flows WHERE browser_hash=$1', [hash(cookie)]);
  assert.equal(pending.rowCount, 1);
  assert.ok(pending.rows[0].remaining > 100 && pending.rows[0].remaining <= 120);
  assert.ok(!pending.rows[0].state_hash.equals(createHash('sha256').update(question.challenge).digest()), 'it cannot pass for the state of a sign-in');
  await db.query("UPDATE staff_onesa_flows SET expires_at=now()-interval '1 second' WHERE browser_hash=$1", [hash(cookie)]);
  refused(await answer(cookie, device.get(question)), 400, 'passkey_not_accepted');
  assert.ok((await renewal(cookie)).proof_age >= 360);
});

test('the device check is only for approved staff on the PasoFi website', options, async t => {
  const { request, world, hire, signIn, ask, answer, turnOn, app } = await lab(t, { PUBLIC_ORIGIN_ALIASES: '["https://alias.example.invalid"]' });
  const who = await hire(), cookie = await signIn(who), device = await turnOn(cookie), question = (await ask(cookie)).json();
  for (const headers of [{}, { origin: 'https://evil.example' }, { origin: 'https://alias.example.invalid' }])
    for (const [path, payload] of [['staff/passkey/options', {}], ['staff/passkey', { response: device.get(question) }]])
      refused(await request('POST', path, payload, cookie, headers), 403, 'origin_rejected', path + JSON.stringify(headers));
  refused(await ask(undefined), 401, 'not_authenticated');
  refused(await answer(undefined, device.get(question)), 401, 'not_authenticated');
  for (const path of ['staff/passkey', 'staff/passkey/options']) assert.equal((await request('GET', path, undefined, cookie)).statusCode, 404);
  for (const payload of [{ setUp: 'yes' }, { setUp: false }, { extra: true }]) assert.equal((await ask(cookie, payload)).statusCode, 400, JSON.stringify(payload));
  assert.equal((await request('POST', 'staff/passkey', {}, cookie)).statusCode, 400);
  // An administrator that nobody approved here yet is offered nothing.
  const pending = await signIn({ subject: randomUUID(), role: 'admin' });
  const waiting = (await request(...session(pending))).json();
  assert.deepEqual([waiting.status, waiting.offerPasskey], ['pending', undefined]);
  refused(await ask(pending, { setUp: true }), 403, 'staff_not_approved');
  await request('DELETE', 'staff/session', undefined, pending);
  // Without a renewal there is nothing to keep a key with.
  world.offline = false;
  const short = await signIn(who);
  assert.equal((await request(...session(short))).json().offerPasskey, undefined);
  refused(await ask(short, { setUp: true }), 404, 'not_found');
  const limited = [];
  for (let count = 0; count < 13; count++) limited.push((await app.inject({ method: 'POST', url: '/v1/staff/passkey', headers: { origin, cookie }, payload: { response: {} } })).statusCode);
  assert.deepEqual([limited.at(-2), limited.at(-1)], [429, 429], 'twelve a minute, counted together with those above');
});

test('without renewal the device check does not exist', options, async t => {
  const { request, hire, signIn } = await lab(t, { PASOFI_ONESA_SESSION_RENEWAL: 'false', PASOFI_ONESA_CUSTOMER_SESSION_DAYS: '' });
  const cookie = await signIn(await hire());
  assert.deepEqual((await request(...session(cookie))).json().offerPasskey, undefined);
  for (const [path, payload] of [['staff/passkey/options', {}], ['staff/passkey', { response: {} }]])
    assert.equal((await request('POST', path, payload, cookie)).statusCode, 404, path);
});

test('access requests are read with the renewed token and decided only with a recent code', options, async t => {
  const { db, world, request, hire, signIn, expireAccess, age, ask, answer, turnOn, rows, renewal } = await lab(t);
  const who = await hire('admin'), cookie = await signIn(who), device = await turnOn(cookie), { calls } = world.onesa;
  const read = () => request('GET', 'staff/administration', undefined, cookie);
  const invite = held => request('POST', 'staff/administration', { action: 'invite', email: 'new-seller@example.invalid' }, held ?? cookie);
  assert.deepEqual((await read()).json(), { requests: [] });
  assert.equal(calls.at(-1).token.renewed, undefined);
  await expireAccess(cookie);
  await age(cookie, 60);
  assert.deepEqual((await read()).json(), { requests: [] }, 'reading asks for no proof');
  assert.equal(calls.at(-1).token.renewed, true, 'the first token has long expired by then');

  // Right after the sign-in the code counts, whatever the device check says.
  assert.equal((await invite()).statusCode, 200);
  for (const status of [401, 428]) {
    world.onesa.status = status;
    refused(await read(), 428, 'staff_code_required', 'read ' + status);
    refused(await invite(), 428, 'staff_code_required', 'write ' + status);
  }
  for (const [status, code, error] of [[403, 403, 'admin_required'], [500, 503, 'staff_administration_unavailable']]) {
    world.onesa.status = status;
    refused(await read(), code, error);
  }
  world.onesa.status = 200;
  // Later it needs a new code: the device check does not help and Onesa is not even asked.
  await db.query("UPDATE staff_onesa_sessions SET created_at=now()-interval '5 minutes' WHERE token_hash=$1", [hash(cookie)]);
  assert.equal((await answer(cookie, device.get((await ask(cookie)).json()))).statusCode, 204);
  const asked = calls.length, { id } = await renewal(cookie);
  for (let count = 0; count < 3; count++) {
    // A refused step must not lose the token that was renewed for it.
    await expireAccess(cookie);
    refused(await invite(), 428, 'staff_code_required');
  }
  assert.equal(calls.length, asked);
  await expireAccess(cookie);
  assert.equal((await read()).statusCode, 200);
  assert.deepEqual(await rows(cookie, id), [1, 1]);

  const agent = await signIn(await hire());
  refused(await invite(agent), 403, 'admin_required');
  refused(await request('GET', 'staff/administration', undefined, agent), 403, 'admin_required');
});
