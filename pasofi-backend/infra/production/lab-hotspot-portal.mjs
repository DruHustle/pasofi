// Called only by the disposable production lab; never point this at production.
import assert from 'node:assert/strict';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { onesaAppSite } from './vercel-config.mjs';
const [port, secrets, mode] = process.argv.slice(2);
assert.ok(/^\d+$/.test(port) && secrets?.includes('pamofi-production-lab-') && [undefined, 'onesa-sites'].includes(mode));
// The second mode asks for the PasoFi website that the same gateway answers for phones without a bundle.
const direct = mode === 'onesa-sites', host = direct ? onesaAppSite : 'api.pamofi.test', origin = `https://${host}`;
const ca = await readFile(join(secrets, 'internal_ca'));
const key = randomBytes(32).toString('base64url');
let checks = 0;
function check(actual, expected, message) { assert.equal(actual, expected, message); checks++; }
function request(path, { method = 'GET', body, cookie, requestOrigin = origin, extraHeaders = {}, trust = true } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request({ hostname: '127.0.0.1', port: Number(port), servername: host,
      path, method, ca: trust ? ca : [], rejectUnauthorized: true, timeout: 10000,
      headers: { host, ...(requestOrigin === null ? {} : { origin: requestOrigin }), ...(cookie ? { cookie } : {}), ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'idempotency-key': key }), ...extraHeaders },
    }, response => {
      const chunks = []; let size = 0;
      response.on('data', data => { size += data.length; if (size > 4_000_000) response.destroy(Error('Unexpected response size')); else chunks.push(data); });
      response.on('error', reject);
      response.on('end', () => { const bytes = Buffer.concat(chunks); resolve({ status: response.statusCode, headers: response.headers, text: bytes.toString('utf8'), bytes }); });
    });
    req.on('timeout', () => req.destroy(Error('Portal qualification timed out'))); req.on('error', reject); req.end(payload);
  });
}
/** The API of the PasoFi website with the real services, as a browser and as the installed app. */
async function directSite() {
  const native = { 'x-pasofi-native-customer': '1' }, foreignOrigin = 'https://attacker.invalid';
  await assert.rejects(request('/api/session', { trust: false })); checks++;
  check((await request('/')).status, 502, 'a missing Vercel stops the pages');
  check((await request('/api/session', { requestOrigin: null })).status, 401, 'and nothing else');
  for (const path of ['/api/bundles', '/api/capabilities', '/api/help']) check((await request(path, { requestOrigin: null })).status, 200, path);
  for (const path of ['/api/internal/v1/session', '/api/no-such-route']) check((await request(path)).status, 404, path);
  for (const path of ['/internal/v1/session', '/v1/session', '/portal-api/session']) check((await request(path)).status, 502, `${path} is a page name here and never reaches a service`);
  // Only the app gets the answer that lets it work, and only that one word differs.
  const asBrowser = JSON.parse((await request('/api/capabilities', { requestOrigin: null })).text), asApp = JSON.parse((await request('/api/capabilities', { extraHeaders: native })).text);
  check(asBrowser.mobileCookies, false); check(asBrowser.nativeCustomerApiVersion, undefined);
  assert.deepEqual(asApp, { ...asBrowser, mobileCookies: true, nativeCustomerApiVersion: 1 }); checks++;
  // Changes come only from this site's own pages and from the app, which always names its origin.
  for (const [requestOrigin, extraHeaders] of [[foreignOrigin, {}], [null, {}], [null, native], [foreignOrigin, native], ['https://api.pamofi.test', {}], [origin, { 'x-pasofi-native-customer': '2' }]]) {
    check((await request('/api/session', { method: 'POST', body: {}, requestOrigin, extraHeaders })).status, 403, `refused: ${requestOrigin} ${JSON.stringify(extraHeaders)}`);
  }
  check((await request('/api/session', { method: 'POST', body: { padding: 'x'.repeat(40000) } })).status, 413, 'bounded request body');
  let response = await request('/api/session', { method: 'POST', body: {}, extraHeaders: native }); check(response.status, 201, 'the services know this origin');
  const customer = JSON.parse(response.text).customerId, setCookie = response.headers['set-cookie'].find(value => value.startsWith('__Host-pamofi_session='));
  assert.match(setCookie, /;\s*Secure/); assert.match(setCookie, /;\s*HttpOnly/); assert.doesNotMatch(setCookie, /;\s*Domain=/); checks += 3;
  assert.match(response.headers['cache-control'], /no-store/); checks++;
  const cookie = setCookie.split(';')[0];
  response = await request('/api/session', { method: 'POST', body: {} }); check(response.status, 200); check(JSON.parse(response.text).customerId, customer);
  for (const path of ['/api/session', '/api/access', '/api/ended-bundle', '/api/usage']) check((await request(path, { cookie, requestOrigin: null })).status, 200, path);
  check(JSON.parse((await request('/api/ended-bundle', { cookie })).text).customerId, customer);
  check((await request('/api/ended-bundle')).status, 401);
  check((await request('/api/staff/session', { cookie })).status, 401, 'customer cookie grants no staff authority');
  // The printing protocols name no origin. Without a credential the service itself refuses them.
  for (const path of ['/api/print-worker/claim', '/api/native/receipt-print/claim']) {
    response = await request(path, { method: 'POST', body: {}, requestOrigin: null });
    assert.ok(response.status >= 400 && response.status < 500 && !response.text.includes('origin_not_allowed'), `${path}: ${response.status} ${response.text}`); checks++;
  }
  let limited = false;
  for (let i = 1; i <= 21 && !limited; i++) {
    response = await request('/api/session', { method: 'POST', body: {}, extraHeaders: {
      'x-pamofi-client-ip': `203.0.113.${i}`, 'x-forwarded-for': `198.51.100.${i}`, 'x-real-ip': `192.0.2.${i}`,
      'x-vercel-forwarded-for': `203.0.113.${i}`, forwarded: `for=203.0.113.${i}`, 'x-pamofi-proxy-token': 'a'.repeat(64),
    } });
    limited = response.status === 429;
  }
  check(limited, true, 'forged headers must not bypass the original-peer rate limit');
  check((await request('/api/session', { method: 'DELETE', cookie })).status, 204); check((await request('/api/session', { cookie })).status, 401);
  console.log(`PasoFi website without a bundle passed ${checks} checks with the real services: browser and app answers, Origin rule, printing, cookies, staff isolation, original-peer rate limits and an unreachable Vercel.`);
}
if (direct) { await directSite(); process.exit(0); }
await assert.rejects(request('/connect', { trust: false })); checks++;
const page = await request('/connect'); check(page.status, 200); assert.match(page.headers['content-type'], /text\/html/);
assert.match(page.headers['content-security-policy'], /form-action 'self' https:\/\/login\.pasofi\.mobile\.onesa\.eu/);
for (const asset of page.text.matchAll(/(?:src|href)="(\/assets\/[^\"]+)"/g)) {
  const response = await request(asset[1]); check(response.status, 200, `portal asset ${asset[1]}`);
  if (asset[1].endsWith('.js')) { assert.ok(response.text.includes('/portal-api/'), 'frontend must use its matching public prefix'); checks++; }
}
for (const [path, type, signature] of [
  ['/favicon.svg', /^image\/svg\+xml/, Buffer.from('<svg')],
  ['/favicon.ico', /^image\/(?:x-icon|vnd\.microsoft\.icon)/, Buffer.from([0, 0, 1, 0, 3, 0])],
  ['/apple-touch-icon.png', /^image\/png/, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
]) {
  assert.ok(page.text.includes(`href="${path}"`), `portal declares ${path}`); checks++;
  const icon = await request(path); check(icon.status, 200, `anonymous portal icon ${path}`);
  assert.match(icon.headers['content-type'], type); checks++;
  assert.deepEqual(icon.bytes.subarray(0, signature.length), signature); checks++;
  check(icon.headers['set-cookie'], undefined, 'static icon never creates a customer account');
}
// The shared footer loads these at runtime, so the page's asset list does not reveal them.
for (const path of ['/platforms/apple.svg', '/platforms/android.svg']) {
  const icon = await request(path); check(icon.status, 200, `footer platform icon ${path}`);
  assert.match(icon.headers['content-type'], /^image\/svg\+xml/); checks++;
  check(icon.headers['set-cookie'], undefined, 'static icon never creates a customer account');
}
check((await request('/platforms/missing.svg')).status, 404, 'platform icons are files, never the page');
for (const path of ['/favicon.svg/private', '/favicon.ico/private', '/apple-touch-icon.png/private', '/favicon-secret.svg']) check((await request(path)).status, 404, 'icon allowlist is exact');
const callback = await request('/onesa-callback.html');
check(callback.status, 200, 'dedicated callback HTML');
assert.match(callback.headers['content-type'], /^text\/html/); checks++;
assert.match(callback.text, /data-api-prefix="\/portal-api"/); checks++;
const callbackScript = await request('/onesa-callback.js');
check(callbackScript.status, 200, 'dedicated callback script');
assert.match(callbackScript.headers['content-type'], /^(?:application|text)\/(?:x-)?javascript(?:;|$)/); checks++;
check((await request('/hotspot-onesa-callback.html')).status, 404, 'internal callback asset has no public alias');
check((await request('/onesa-callback.html/private')).status, 404, 'callback route is exact');
for (const path of ['/internal/v1/session', '/v1/session', '/portal-api/internal/v1/session', '/portal-api/no-such-route', '/hotspot-build.json', '/run/secrets/vercel_proxy_token', '/downloads/', '/downloads/pasofi-1.2.3.apk']) check((await request(path)).status, 404, path);
for (const path of ['/api/session', '/api/capabilities']) check((await request(path)).status, 403, 'Vercel boundary remains credential-protected');
check((await request('/portal-api/session')).status, 401);
for (const path of ['/portal-api/bundles', '/portal-api/capabilities', '/portal-api/help']) check((await request(path)).status, 200, path);
assert.deepEqual(JSON.parse((await request('/portal-api/help?q=unfindable%20qualification%2Bquery')).text).articles, []); checks++;
check((await request('/portal-api/session', { method: 'POST', body: {}, requestOrigin: 'https://attacker.invalid' })).status, 403, 'cross-origin creation denied');
check((await request('/portal-api/session', { method: 'POST', body: { padding: 'x'.repeat(40000) } })).status, 413, 'bounded request body');
let response = await request('/portal-api/session', { method: 'POST', body: {} }); check(response.status, 201);
const customer = JSON.parse(response.text).customerId;
const setCookie = response.headers['set-cookie'].find(value => value.startsWith('__Host-pamofi_session='));
assert.match(setCookie, /;\s*Secure/); assert.match(setCookie, /;\s*HttpOnly/); assert.match(setCookie, /;\s*SameSite=Lax/); assert.doesNotMatch(setCookie, /;\s*Domain=/); checks += 4;
const cookie = setCookie.split(';')[0];
response = await request('/portal-api/session', { method: 'POST', body: {} }); check(response.status, 200); check(JSON.parse(response.text).customerId, customer, 'lost response replays the same customer');
check((await request('/portal-api/session', { cookie })).status, 200);
check((await request('/portal-api/access', { cookie })).status, 200, 'prepaid accepts the explicit portal origin and identity');
check((await request('/portal-api/staff/session', { cookie })).status, 401, 'customer cookie grants no staff authority');
// Forging every proxy header cannot produce independent public caller limits.
let limited = false;
for (let i = 1; i <= 21; i++) {
  response = await request('/portal-api/session', { method: 'POST', body: {}, extraHeaders: {
    'x-pamofi-client-ip': `203.0.113.${i}`, 'x-forwarded-for': `198.51.100.${i}`, 'x-real-ip': `192.0.2.${i}`,
    'x-vercel-forwarded-for': `203.0.113.${i}`, forwarded: `for=203.0.113.${i}`, 'x-pamofi-proxy-token': 'a'.repeat(64),
  } });
  if (response.status === 429) { limited = true; break; }
  check(response.status, 200); check(JSON.parse(response.text).customerId, customer);
}
check(limited, true, 'forged headers must not bypass the original-peer rate limit');
response = await request('/portal-api/session', { method: 'DELETE', cookie }); check(response.status, 204);
check((await request('/portal-api/session', { cookie })).status, 401);
console.log(`Dedicated hotspot portal passed ${checks} checks: trusted TLS, actual built assets, exact API routing, real idempotent account/cookies, CSRF, staff isolation, original-peer rate limits and logout.`);
