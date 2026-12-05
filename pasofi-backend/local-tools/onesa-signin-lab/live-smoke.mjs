#!/usr/bin/env node
// Production sign-in entry checks. They sign nobody in and enter no password:
// they confirm each entry point is up and points where it should.
//   node pasofi-backend/local-tools/onesa-signin-lab/live-smoke.mjs
// The two "start" checks ask PasoFi to begin a sign-in, which stores a short-lived
// flow record that expires unused; nothing else is written.
const web = process.env.PASOFI_WEB_ORIGIN || 'https://pasofi.mobile.onesa.eu';
const issuer = 'https://auth.onesa.eu/';
const audience = 'https://api.pasofi.mobile.onesa.eu';
const results = [];
async function check(name, run) {
  try { const detail = await run(); results.push([true, name, detail || '']); }
  catch (error) { results.push([false, name, error.message]); }
}
const must = (condition, message) => { if (!condition) throw Error(message); };
async function get(url, init) {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000), ...init });
  return response;
}

await check('PasoFi web app loads', async () => {
  const response = await get(web + '/');
  must(response.status === 200, `status ${response.status}`);
});
await check('customer sign-in is offered on this origin', async () => {
  const body = await (await get(web + '/api/onesa/availability')).json();
  must(body.origin === web, `origin ${body.origin}`);
  return `signup ${body.signup === true ? 'on' : 'off'}`;
});
await check('staff sign-in is offered on this origin', async () => {
  const body = await (await get(web + '/api/staff/onesa/availability')).json();
  must(body.origin === web, `origin ${body.origin}`);
});
await check('Onesa issuer publishes its configuration', async () => {
  const body = await (await get(issuer + '.well-known/openid-configuration')).json();
  must(body.issuer === issuer, `issuer ${body.issuer}`);
  must(body.code_challenge_methods_supported?.includes('S256'), 'S256 PKCE not advertised');
});
for (const [name, path] of [['customer', '/api/onesa/start'], ['staff', '/api/staff/onesa/start']]) {
  await check(`${name} sign-in starts at Onesa with PKCE`, async () => {
    const response = await get(web + path, { method: 'POST', headers: { origin: web, 'content-type': 'application/json' },
      body: JSON.stringify(name === 'customer' ? { returnTo: '/#account' } : {}) });
    must(response.ok, `status ${response.status}`);
    const url = new URL((await response.json()).authorizationUrl);
    must(url.origin + '/' === issuer, `goes to ${url.origin}`);
    must(url.searchParams.get('redirect_uri') === web + '/onesa-callback.html', `callback ${url.searchParams.get('redirect_uri')}`);
    must(url.searchParams.get('code_challenge_method') === 'S256', 'no S256 challenge');
    must(url.searchParams.get('audience') === audience, `audience ${url.searchParams.get('audience')}`);
    const page = await get(url.href);
    must(page.status === 302 || page.status === 200, `Onesa answered ${page.status}`);
  });
}
await check('Onesa registration page for PasoFi customers loads', async () => {
  const response = await get('https://account.onesa.eu/register?audience=user&product=pasofi&platform=web');
  must(response.status === 200 || response.status === 302 || response.status === 303, `status ${response.status}`);
});
await check('sign-in callback page is published', async () => {
  const response = await get(web + '/onesa-callback.html');
  must(response.status === 200, `status ${response.status}`);
});

for (const [ok, name, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`);
process.exitCode = results.every(([ok]) => ok) ? 0 : 1;
