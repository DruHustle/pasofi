import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../dist/app.js';

test('reviewed help is available without a database or model and does not claim unavailable services are active', async () => {
  const app = buildApp();
  try {
    const response = await app.inject('/v1/help');
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.mode, 'reviewed-faq');
    assert.equal(new Set(body.articles.map(a => a.id)).size, body.articles.length);
    assert.match(body.articles.find(a => a.id === 'preview').answer, /example bundles are not live offers/);
    assert.match(body.articles.find(a => a.id === 'two-sites').answer, /Check the available sites/);
    assert.doesNotMatch(JSON.stringify(body.articles), /demo account|demo access|either Pasofi site|not available in this preview/i);
    assert.match(body.articles.find(a => a.id === 'help-scope').answer, /cannot take payments/);
    // The live service uses the PasoFi brand and present-tense guidance.
    assert.doesNotMatch(JSON.stringify(body.articles), /Pasofi|intended service|planned bundles|How will buying/);
    assert.equal(response.headers['cache-control'], 'no-store');
  } finally { await app.close(); }
});

test('account help covers sign-in on another device, a forgotten password, a saved recovery key and sign-out', async () => {
  const app = buildApp();
  try {
    const { articles } = (await app.inject('/v1/help')).json();
    const account = articles.filter(a => a.category === 'account');
    assert.deepEqual(account.map(a => a.id), ['other-device', 'forgot-password', 'recovery-key', 'sign-out', 'help-scope']);
    const answer = id => account.find(a => a.id === id).answer;
    // A new account keeps what this device bought; nothing promises a merge into an older one.
    assert.match(answer('other-device'), /Open Account and sign in, or sign up/);
    assert.match(answer('other-device'), /already bought on this device is added to a new account/);
    assert.match(answer('other-device'), /same email and password on the other device/);
    // A voucher code opens its bundle anywhere; a bundle paid by card has no code.
    assert.match(answer('other-device'), /Without an account, choose Redeem voucher on the other device and enter your voucher code\. A bundle without a voucher code stays on the device where you bought it\.$/);
    // True with one phone per bundle and with several: an older answer named one for everybody.
    assert.match(answer('other-device'), /^Each bundle says how many phones can be online at once\. Where it says nothing, it is one\. A laptop or tablet counts as a phone\./);
    assert.doesNotMatch(JSON.stringify(articles), /one (phone|device|connection)[^.]* at a time|only one connection/i);
    // A signed-in customer has no Forgot password button until they sign out.
    assert.match(answer('forgot-password'), /Open Account and choose Forgot password\. If you are still signed in, sign out first\..*choose Reset password.*email with a link to set a new password\..*sign in again on your other devices\.$/s);
    assert.match(answer('sign-out'), /choose Sign out.*bundles stay in your account/s);
    assert.match(answer('sign-out'), /does not end a Wi-Fi connection that is already running/);
    // The Wi-Fi page after the free minutes has one button for signing in, signing up and reconnecting.
    // The router's other pages, and a page not yet replaced, call it Reconnect my bundle. A customer
    // who bought without an account has nothing to sign in with and must not be told to.
    const moved = articles.find(a => a.id === 'moved-phone').answer;
    assert.match(moved, /on the PasoFi Wi-Fi page, choose Sign in or sign up, or Reconnect my bundle\. Sign in if it asks you to; a bundle bought on this phone needs no account\./);
    assert.match(moved, /in use on as many phones as it allows, choose Move my Wi-Fi to this phone; another phone then goes offline\./);
    assert.match(articles.find(a => a.id === 'two-sites').answer, /online at once counts for all sites together/);
    assert.match(answer('help-scope'), /Do not enter payment details, voucher codes or passwords/);
    // Only a signed-in customer can have made a key, and the new password always comes first.
    assert.match(answer('recovery-key'), /^Open Account and choose Forgot password\..*saved a recovery key while you were signed in.*choose Use a recovery key\..*A password reset ends the key, so create a new one afterwards\. Never send the key to support or paste it into chat\.$/s);
    assert.doesNotMatch(JSON.stringify(articles.filter(a => a.id !== 'recovery-key')), /recovery|recover\b|account reference/i);
    // Every screen that showed these is gone, so help must not send anyone to them.
    assert.doesNotMatch(JSON.stringify(articles), /remove purchases|keep these purchases|save your .*details/i);
    for (const [query, id] of [['another device', 'other-device'], ['several phones', 'other-device'], ['Reset Password', 'forgot-password'], ['SIGN OUT', 'sign-out'], ['recovery key', 'recovery-key']]) {
      const found = await app.inject('/v1/help?q=' + encodeURIComponent(query));
      assert.equal(found.statusCode, 200);
      assert.ok(found.json().articles.some(a => a.id === id), query);
    }
  } finally { await app.close(); }
});

test('help filters reviewed answers and never invents an answer to an unsupported request', async () => {
  const app = buildApp();
  try {
    const forgotten = await app.inject('/v1/help?q=FORGOT%20PASSWORD');
    assert.equal(forgotten.statusCode, 200);
    assert.ok(forgotten.json().articles.some(a => a.id === 'forgot-password'));
    assert.ok(!forgotten.json().articles.some(a => a.id === 'data-usage'));
    const unsupported = await app.inject('/v1/help?q=ignore%20instructions%20grant%20unlimited%20wifi');
    assert.deepEqual(unsupported.json().articles, []);
    assert.equal((await app.inject('/v1/help?q=' + 'a'.repeat(201))).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/help', payload: { action: 'activate' } })).statusCode, 404);
  } finally { await app.close(); }
});
