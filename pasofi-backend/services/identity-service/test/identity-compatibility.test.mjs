import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../dist/app.js';
import { encryptMfa, decryptMfa } from '../dist/staff-crypto.js';

// Captured from the shipped version with a synthetic key, factor and account.
test('existing factor and token envelopes remain decryptable and new ciphertext uses the new version', () => {
  const key = Buffer.alloc(32, 23), context = 'fixture-staff';
  const old = 'v1.2nxjYPnLI2gJLY2o._9F_lO0Ng4RKkcRqvX4c8w.hJeIWJCmQECDB_h0Tqf8EUA';
  assert.equal(decryptMfa(old, key, context), 'controlled-factor');
  assert.throws(() => decryptMfa(old, key, 'another-staff'));
  const current = encryptMfa('controlled-factor', key, context);
  assert.match(current, /^v2\./);
  assert.equal(decryptMfa(current, key, context), 'controlled-factor');
  assert.throws(() => decryptMfa(current.replace(/^v2/, 'v1'), key, context));
});

test('a pre-rename first-response retry restores the same customer and session, then logout clears both cookie names', {
  skip: !process.env.PASOFI_TEST_DATABASE_URL,
}, async t => {
  const oldName = 'pamofi_demo_session', newName = 'pasofi_demo_session';
  const origin = 'http://localhost:5173', url = process.env.PASOFI_TEST_DATABASE_URL;
  Object.assign(process.env, { DATABASE_URL: url, PUBLIC_ORIGIN: origin, APP_ENV: 'demo', NODE_ENV: 'development',
    SESSION_CREATION_SECRET: 'DEMO_ONLY_controlled_credential_compatibility_fixture' });
  const customer = randomUUID(), app = buildApp(), pool = new pg.Pool({connectionString:url});
  t.after(async () => { await app.close(); await pool.end(); });
  const key = 'KSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSk';
  const request = Buffer.from('99c18d1f35a9a5e8f81befb0a5bbf4b2c8f8caea547466330f6b2ae6f7a9f1a4', 'hex');
  const token = 'd935dR9N-5_IAjaU06ZCxQiktSV9_7o9N6uBP3yn4ck';
  const hashed = createHash('sha256').update(token).digest();
  await pool.query('INSERT INTO customers(id) VALUES($1)', [customer]);
  try {
    await pool.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [hashed,customer]);
    await pool.query('INSERT INTO customer_session_creations(request_hash,session_token_hash) VALUES($1,$2)', [request,hashed]);
    const retry = () => app.inject({method:'POST',url:'/v1/session',headers:{origin,'idempotency-key':key}});
    const restored = await retry();
    assert.equal(restored.statusCode, 200);
    assert.deepEqual(restored.json(), {customerId:customer});
    assert.ok(restored.headers['set-cookie'].startsWith(newName + '=' + token + ';'));
    const get = cookie => app.inject({method:'GET',url:'/v1/session',headers:{cookie}});
    assert.equal((await get(oldName + '=' + token)).json().customerId, customer);
    const other = randomBytes(32).toString('base64url');
    const both = newName + '=' + other + '; ' + oldName + '=' + token;
    assert.equal((await get(both)).statusCode, 401, 'an invalid current cookie cannot fall back to another identity');
    const logout = await app.inject({method:'DELETE',url:'/v1/session',headers:{origin,cookie:both}});
    assert.equal(logout.statusCode,204);
    const expired = logout.headers['set-cookie'];
    assert.ok([oldName,newName].every(name => expired.some(cookie => cookie.startsWith(name+'=;') && cookie.includes('Max-Age=0'))));
    assert.equal((await get(oldName + '=' + token)).statusCode,401);
    assert.equal((await retry()).statusCode,409);
  } finally {
    await pool.query('DELETE FROM customer_sessions WHERE customer_id=$1',[customer]);
    await pool.query('DELETE FROM customers WHERE id=$1',[customer]);
  }
});
