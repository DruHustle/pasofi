import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod, lstat, symlink, link, unlink, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { splitOrigins, protectedDirectory, protectedFile, inspectVercelConfiguration, inspectAppCapability, signinPassthroughNames, onesaAppSite, onesaOtherSites } from './vercel-config.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const origins = { PAMOFI_PUBLIC_HOST: 'api.pamofi.test', PAMOFI_PUBLIC_ORIGIN: 'https://pamofi.test' };
function cli(file, args, env = process.env) {
  const environment = { ...env };
  delete environment.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join(here, file), ...args], { env: environment, encoding: 'utf8', timeout: 10000 });
  if (result.error) throw result.error;
  return result;
}
async function temporary(fn) {
  const directory = await mkdtemp(join(tmpdir(), 'pamofi-vercel-config-'));
  try { return await fn(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('split deployment requires separate canonical HTTPS DNS origins and rejects injected or ambiguous hosts', () => {
  assert.deepEqual(splitOrigins(origins), { host: 'api.pamofi.test', oracleOrigin: 'https://api.pamofi.test', browserOrigin: 'https://pamofi.test' });
  for (const host of [undefined, '', '127.0.0.1', '127.1', '999.999.999.999', 'localhost', 'api.local', 'api.localhost', 'api.x', 'API.pamofi.test', 'api.pamofi.test.', 'api..test', '-api.test', 'api.pamofi.test:443', 'api.test/evil', 'api.test;return 200', 'api.test\n', 'a'.repeat(64) + '.test']) {
    assert.throws(() => splitOrigins({ ...origins, PAMOFI_PUBLIC_HOST: host }));
  }
  for (const origin of [undefined, '', 'http://pamofi.test', 'https://api.pamofi.test', 'https://pamofi.test/', 'https://pamofi.test:443', 'https://pamofi.test:8443', 'https://user:secret@pamofi.test', 'https://pamofi.test?x=1', 'https://pamofi.test#x', 'https://127.0.0.1', 'https://localhost', 'https://PAMOFI.test', 'https://pamofi.local', 'https://pamofi.localhost', 'https://pamofi.x']) {
    assert.throws(() => splitOrigins({ ...origins, PAMOFI_PUBLIC_ORIGIN: origin }));
  }
});

test('Vercel credential generator is additive, private, silent and refuses any overwrite', async () => temporary(async directory => {
  const secrets = join(directory, 'secrets'); await mkdir(secrets, { mode: 0o700 });
  const existing = randomBytes(16).toString('hex'); await writeFile(join(secrets, 'existing_application_secret'), existing, { mode: 0o444 });
  const first = cli('generate-vercel-secret.mjs', ['--directory', secrets, '--add-vercel-proxy']);
  assert.equal(first.status, 0, first.stderr);
  const token = await readFile(join(secrets, 'vercel_proxy_token'), 'utf8');
  assert.match(token, /^[0-9a-f]{64}\n$/);
  assert.equal((await lstat(join(secrets, 'vercel_proxy_token'))).mode & 0o777, 0o400);
  assert.equal((await lstat(secrets)).mode & 0o777, 0o700);
  assert.equal(first.stdout.includes(token.trim()), false); assert.equal(first.stderr.includes(token.trim()), false);
  assert.equal(await readFile(join(secrets, 'existing_application_secret'), 'utf8'), existing);
  const second = cli('generate-vercel-secret.mjs', ['--directory', secrets, '--add-vercel-proxy']);
  assert.notEqual(second.status, 0);
  assert.equal(await readFile(join(secrets, 'vercel_proxy_token'), 'utf8'), token);
  assert.notEqual(cli('generate-vercel-secret.mjs', ['--directory', secrets, '--add-vercel-proxy', 'unexpected']).status, 0);
}));

test('secret preflight rejects public directories, repository storage, symlinks, hard links and writable files', async () => temporary(async directory => {
  const secrets = join(directory, 'secrets'); await mkdir(secrets, { mode: 0o700 });
  const file = join(secrets, 'value'); await writeFile(file, 'value', { mode: 0o444 });
  assert.equal(await protectedDirectory(secrets), await realpath(secrets));
  await chmod(secrets, 0o755); await assert.rejects(protectedDirectory(secrets)); await chmod(secrets, 0o700);
  const alias = join(directory, 'alias'); await symlink(secrets, alias); await assert.rejects(protectedDirectory(alias));
  await symlink(file, join(secrets, 'linked')); await assert.rejects(protectedFile(secrets, 'linked'));
  await link(file, join(secrets, 'hardlinked')); await assert.rejects(protectedFile(secrets, 'value')); await unlink(join(secrets, 'hardlinked'));
  await chmod(file, 0o666); await assert.rejects(protectedFile(secrets, 'value')); await chmod(file, 0o444);
  assert.equal(await protectedFile(secrets, 'value'), 'value');
  const inside = await mkdtemp(join(resolve(here, '../../..'), 'pamofi-vercel-private-test-'));
  try { await assert.rejects(protectedDirectory(inside)); } finally { await rm(inside, { recursive: true }); }
}));

test('offline preflight checks token, certificate hostname/key and reports prepared-only without revealing secrets', async () => temporary(async directory => {
  const secrets = join(directory, 'secrets'); await mkdir(secrets, { mode: 0o700 });
  const token = randomBytes(32).toString('hex'); await writeFile(join(secrets, 'vercel_proxy_token'), token + '\n', { mode: 0o400 });
  const certificate = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(secrets, 'public_tls_key'), '-out', join(secrets, 'public_tls_cert'), '-days', '1', '-subj', '/CN=api.pamofi.test', '-addext', 'subjectAltName=DNS:api.pamofi.test'], { encoding: 'utf8', timeout: 15000 });
  if (certificate.error) throw certificate.error;
  assert.equal(certificate.status, 0, certificate.stderr);
  await chmod(join(secrets, 'public_tls_key'), 0o444); await chmod(join(secrets, 'public_tls_cert'), 0o444);
  const env = { ...process.env, ...origins, PAMOFI_SECRETS_DIR: secrets };
  const report = await inspectVercelConfiguration(env);
  assert.equal(report.status, 'prepared-only'); assert.equal(report.oracleOrigin, 'https://api.pamofi.test');
  assert.equal(JSON.stringify(report).includes(token), false);
  const run = cli('preflight-vercel.mjs', [], env);
  assert.equal(run.status, 0, run.stderr); assert.equal(JSON.parse(run.stdout).status, 'prepared-only');
  assert.equal(run.stdout.includes(token), false);
  const assets = join(directory, 'hotspot-web'); await mkdir(assets);
  await writeFile(join(assets, 'index.html'), '<script type="module" src="/assets/index.js"></script>');
  await writeFile(join(assets, 'hotspot-build.json'), '{"apiPrefix":"/portal-api"}\n');
  const portalEnv = { ...env, PASOFI_HOTSPOT_PORTAL: 'true', PASOFI_HOTSPOT_PUBLIC_HOST: 'api.pamofi.test', PASOFI_HOTSPOT_PUBLIC_ORIGIN: 'https://api.pamofi.test', PASOFI_PUBLIC_ORIGIN_ALIASES: '["https://api.pamofi.test"]', PASOFI_HOTSPOT_WEB_DIR: assets };
  assert.equal((await inspectVercelConfiguration(portalEnv)).hotspotPortal.origin, 'https://api.pamofi.test');
  const hotspotCallback = 'https://api.pamofi.test/onesa-callback.html';
  const managedPortal = { ...portalEnv, PASOFI_ONESA_HOTSPOT_REDIRECT_URI: hotspotCallback };
  await assert.rejects(inspectVercelConfiguration(managedPortal));
  await writeFile(join(assets, 'hotspot-onesa-callback.html'), '<script src="/onesa-callback.js" data-api-prefix="/portal-api"></script>');
  await writeFile(join(assets, 'onesa-callback.js'), '/* isolated fixture */');
  assert.equal((await inspectVercelConfiguration(managedPortal)).hotspotPortal.customerCallback, hotspotCallback);
  await assert.rejects(inspectVercelConfiguration({ ...managedPortal, PASOFI_ONESA_HOTSPOT_REDIRECT_URI: 'https://wrong.pamofi.test/onesa-callback.html' }));
  await assert.rejects(inspectVercelConfiguration({ ...managedPortal, PASOFI_ONESA_MODE: 'portal' }));
  await assert.rejects(inspectVercelConfiguration({ ...managedPortal, PASOFI_HOTSPOT_PORTAL: 'false' }));
  for (const change of [
    { PASOFI_HOTSPOT_PORTAL: 'yes' }, { PASOFI_PUBLIC_ORIGIN_ALIASES: '[]' },
    { PASOFI_PUBLIC_ORIGIN_ALIASES: '["https://api.pamofi.test","http://insecure.test"]' },
    { PASOFI_HOTSPOT_PUBLIC_ORIGIN: 'https://wrong.pamofi.test', PASOFI_PUBLIC_ORIGIN_ALIASES: '["https://wrong.pamofi.test"]' },
    { PASOFI_HOTSPOT_PUBLIC_HOST: 'wrong.pamofi.test' },
    { PASOFI_HOTSPOT_PUBLIC_ORIGIN: 'https://api.pamofi.test/' }, { PASOFI_HOTSPOT_WEB_DIR: './relative' },
  ]) await assert.rejects(inspectVercelConfiguration({ ...portalEnv, ...change }));
  // Sign-in pass-through and app downloads are explicit additions to the portal.
  assert.equal((await inspectVercelConfiguration({ ...portalEnv, PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: 'false' })).hotspotPortal.signinPassthrough, undefined);
  assert.deepEqual((await inspectVercelConfiguration({ ...portalEnv, PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: 'true' })).hotspotPortal.signinPassthrough, signinPassthroughNames);
  await assert.rejects(inspectVercelConfiguration({ ...portalEnv, PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: 'yes' }), /pass-through flag/);
  await assert.rejects(inspectVercelConfiguration({ ...env, PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: 'true' }), /require the hotspot portal/);
  const downloads = join(directory, 'downloads'); await mkdir(downloads);
  const downloadsEnv = { ...portalEnv, PASOFI_APP_DOWNLOADS_DIR: downloads };
  assert.deepEqual((await inspectVercelConfiguration(downloadsEnv)).hotspotPortal.appDownloads, []);
  const app = join(downloads, 'pasofi-1.2.3.apk'); await writeFile(app, 'PK', { mode: 0o644 });
  assert.deepEqual((await inspectVercelConfiguration(downloadsEnv)).hotspotPortal.appDownloads, ['pasofi-1.2.3.apk']);
  await assert.rejects(inspectVercelConfiguration({ ...env, PASOFI_APP_DOWNLOADS_DIR: downloads }), /require the hotspot portal/);
  await assert.rejects(inspectVercelConfiguration({ ...downloadsEnv, PASOFI_APP_DOWNLOADS_DIR: './downloads' }));
  await chmod(app, 0o600); await assert.rejects(inspectVercelConfiguration(downloadsEnv), /downloads folder/); await chmod(app, 0o644);
  for (const name of ['pasofi-7.apk', 'notes.txt', 'pasofi-1.2.3.apk.bak']) {
    await writeFile(join(downloads, name), 'PK', { mode: 0o644 });
    await assert.rejects(inspectVercelConfiguration(downloadsEnv), /downloads folder/); await unlink(join(downloads, name));
  }
  await symlink(app, join(downloads, 'pasofi-1.2.4.apk')); await assert.rejects(inspectVercelConfiguration(downloadsEnv), /downloads folder/);
  await writeFile(join(assets, 'hotspot-build.json'), '{"apiPrefix":"/api"}\n');
  await assert.rejects(inspectVercelConfiguration(portalEnv));
  await chmod(join(secrets, 'vercel_proxy_token'), 0o444);
  await assert.rejects(inspectVercelConfiguration(env));
  await chmod(join(secrets, 'vercel_proxy_token'), 0o400);
  await assert.rejects(inspectVercelConfiguration({ ...env, PAMOFI_PUBLIC_HOST: 'wrong.pamofi.test' }));
  for (const bad of [token.toUpperCase(), token + '\n\n', token + '\r\n', '0'.repeat(63), token + ' ']) {
    await chmod(join(secrets, 'vercel_proxy_token'), 0o600);
    await writeFile(join(secrets, 'vercel_proxy_token'), bad);
    await assert.rejects(inspectVercelConfiguration(env));
  }
}));

test('sign-in pass-through refuses a gateway certificate that covers a passed name', async () => temporary(async directory => {
  const secrets = join(directory, 'secrets'), assets = join(directory, 'hotspot-web');
  await mkdir(secrets, { mode: 0o700 }); await mkdir(assets);
  await writeFile(join(secrets, 'vercel_proxy_token'), randomBytes(32).toString('hex') + '\n', { mode: 0o400 });
  await writeFile(join(assets, 'index.html'), '<script type="module" src="/assets/index.js"></script>');
  await writeFile(join(assets, 'hotspot-build.json'), '{"apiPrefix":"/portal-api"}\n');
  for (const covered of ['auth.onesa.eu', '*.onesa.eu', 'cdn.auth0.com']) {
    const certificate = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(secrets, 'public_tls_key'), '-out', join(secrets, 'public_tls_cert'), '-days', '1', '-subj', '/CN=api.pamofi.test', '-addext', `subjectAltName=DNS:api.pamofi.test,DNS:${covered}`], { encoding: 'utf8', timeout: 15000 });
    assert.equal(certificate.status, 0, certificate.stderr);
    const env = { ...origins, PAMOFI_SECRETS_DIR: secrets, PASOFI_HOTSPOT_PORTAL: 'true', PASOFI_HOTSPOT_PUBLIC_HOST: 'api.pamofi.test', PASOFI_HOTSPOT_PUBLIC_ORIGIN: 'https://api.pamofi.test', PASOFI_PUBLIC_ORIGIN_ALIASES: '["https://api.pamofi.test"]', PASOFI_HOTSPOT_WEB_DIR: assets };
    await inspectVercelConfiguration(env);
    await assert.rejects(inspectVercelConfiguration({ ...env, PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: 'true' }), /must not cover a name/);
  }
}));

test('Onesa sites need exactly their own certificates, and a missing group is reported as off', async () => temporary(async directory => {
  const secrets = join(directory, 'secrets'), assets = join(directory, 'hotspot-web'), folder = join(directory, 'onesa-sites');
  await mkdir(secrets, { mode: 0o700 }); await mkdir(assets); await mkdir(folder, { mode: 0o700 });
  const issue = async (certificate, key, names, days = 1) => {
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', certificate, '-days', String(days), '-subj', '/CN=onesa-sites.test', '-addext', `subjectAltName=${names.map(name => `DNS:${name}`).join(',')}`], { encoding: 'utf8', timeout: 15000 });
    assert.equal(made.status, 0, made.stderr); await chmod(key, 0o600); await chmod(certificate, 0o644);
  };
  const group = (name, names) => issue(join(folder, `${name}.crt`), join(folder, `${name}.key`), names);
  await issue(join(secrets, 'public_tls_cert'), join(secrets, 'public_tls_key'), ['api.pamofi.test']);
  await writeFile(join(secrets, 'vercel_proxy_token'), randomBytes(32).toString('hex') + '\n', { mode: 0o400 });
  await writeFile(join(assets, 'index.html'), '<script type="module" src="/assets/index.js"></script>');
  await writeFile(join(assets, 'hotspot-build.json'), '{"apiPrefix":"/portal-api"}\n');
  const env = { ...origins, PAMOFI_PUBLIC_ORIGIN: `https://${onesaAppSite}`, PAMOFI_SECRETS_DIR: secrets, PASOFI_HOTSPOT_PORTAL: 'true', PASOFI_HOTSPOT_PUBLIC_HOST: 'api.pamofi.test', PASOFI_HOTSPOT_PUBLIC_ORIGIN: 'https://api.pamofi.test',
    PASOFI_PUBLIC_ORIGIN_ALIASES: '["https://api.pamofi.test"]', PASOFI_HOTSPOT_WEB_DIR: assets, PASOFI_HOTSPOT_ONESA_SITES: 'true', PASOFI_ONESA_SITES_TLS_DIR: folder };
  const inspect = async (changes = {}) => (await inspectVercelConfiguration({ ...env, ...changes })).hotspotPortal.onesaSites;
  assert.equal(await inspect({ PASOFI_HOTSPOT_ONESA_SITES: 'false' }), undefined);
  assert.equal(await inspect({ PASOFI_HOTSPOT_ONESA_SITES: undefined }), undefined);
  await assert.rejects(inspect(), /at least one group/);
  await group('app', [onesaAppSite]);
  let report = await inspect();
  assert.equal(report.app.names, 1); assert.match(report.app.certificateExpires, /^\d{4}-/); assert.equal(report.others, 'off: no certificate');
  await group('others', onesaOtherSites);
  report = await inspect(); assert.equal(report.others.names, 22);
  await assert.rejects(inspect({ PASOFI_HOTSPOT_ONESA_SITES: 'yes' }), /Onesa sites flag/);
  await assert.rejects(inspect({ PASOFI_HOTSPOT_PORTAL: 'false' }), /require the hotspot portal/);
  await assert.rejects(inspect({ PASOFI_ONESA_SITES_TLS_DIR: undefined }), /protected secret directory/);
  await assert.rejects(inspect({ PAMOFI_PUBLIC_ORIGIN: 'https://pamofi.test' }), /PasoFi website/);
  assert.ok(await inspect({ PAMOFI_PUBLIC_ORIGIN: 'https://pamofi.test', PASOFI_PUBLIC_ORIGIN_ALIASES: `["https://api.pamofi.test","https://${onesaAppSite}"]` }));
  await chmod(folder, 0o755); await assert.rejects(inspect(), /private/); await chmod(folder, 0o700);
  // Never a wildcard, a passed name, a name of the other group or a missing name.
  for (const names of [['*.mobile.onesa.eu'], [onesaAppSite, 'auth.onesa.eu'], [onesaAppSite, 'onesa.eu'], ['onesa.eu']]) {
    await group('app', names); await assert.rejects(inspect(), /group app/, names.join());
  }
  await group('app', [onesaAppSite]);
  for (const names of [['onesa.eu', '*.onesa.eu'], onesaOtherSites.slice(1), [...onesaOtherSites, onesaAppSite]]) { await group('others', names); await assert.rejects(inspect(), /group others/); }
  await group('others', onesaOtherSites); assert.ok(await inspect());
  await writeFile(join(folder, 'others.key'), await readFile(join(folder, 'app.key'))); await assert.rejects(inspect(), /group others/);
  await unlink(join(folder, 'others.key')); await assert.rejects(inspect());
}));

test('the capabilities answer still has the one word that the gateway completes for the app', async () => temporary(async directory => {
  await inspectAppCapability();
  const source = await readFile(join(here, '../../services/prepaid-access-service/src/commerce.ts'), 'utf8');
  const check = async (text, more = '') => { await writeFile(join(directory, 'commerce.ts'), text); await writeFile(join(directory, 'other.ts'), more); return inspectAppCapability(directory); };
  await check(source);
  for (const changed of ['mobileCookies:true', 'mobileCookies: false', 'mobilecookies:false', 'cookies:false', 'mobileCookies:false,mobileCookies:false', 'mobileCookies:false,nativeCustomerApiVersion:1', 'mobileCookies:enabled']) {
    await assert.rejects(check(source.replace('mobileCookies:false', changed)), /capabilities answer changed/, changed);
  }
  // Other files add further words to the same answer.
  await assert.rejects(check(source, 'export const more = { mobileCookies: false };'), /capabilities answer changed/);
  await assert.rejects(check(source.replace("app.get('/v1/capabilities'", "app.get('/v1/other'")), /capabilities answer changed/);
}));

test('only the captive portal static files are cached and compressed; every API response stays private', async () => {
  const template = await readFile(join(here, 'gateway', 'vercel.conf.template'), 'utf8');
  const portal = await readFile(join(here, 'gateway', 'hotspot-portal.conf'), 'utf8');
  // One Cache-Control header for the whole server comes from the map, never a per-location add_header,
  // so the security headers are never dropped by nginx's add_header inheritance.
  assert.match(template, /add_header Cache-Control \$pasofi_cache_control always;/);
  assert.doesNotMatch(template, /add_header Cache-Control no-store always;/);
  // The hotspot portal scans vouchers with the camera, so its own pages may ask for it, and nobody else's.
  assert.equal(template.match(/add_header Permissions-Policy/g).length, 1);
  assert.match(template, /add_header Permissions-Policy "camera=\(self\), microphone=\(\), geolocation=\(\)" always;/);
  const map = /map "\$pasofi_hotspot_request:\$uri" \$pasofi_cache_control \{([\s\S]*?)\n\}/.exec(template)?.[1] ?? '';
  assert.match(map, /default "no-store";/);
  assert.match(map, /"~\^1:\/assets\/\[A-Za-z0-9\._-\]\+\$" "public, max-age=31536000, immutable";/);
  // Every cacheable rule requires the hotspot host flag; API paths never match.
  for (const line of map.split('\n').filter(line => line.includes('public,'))) assert.match(line, /"~\^1:\//);
  for (const path of ['/api/session', '/portal-api/usage', '/callbacks/stripe', '/connect', '/']) {
    for (const line of map.split('\n').filter(line => line.includes('public,'))) {
      const pattern = new RegExp(/"~([^"]+)"/.exec(line)[1].replaceAll('\\\\', '\\'));
      assert.equal(pattern.test(`1:${path}`), false, `${path} must stay no-store`);
    }
  }
  assert.match(template, /__PASOFI_HTTPS_LISTEN__\n\s+#[^\n]*\n\s+http2 on;/);
  // gzip only inside the static assets location: compressed API responses could leak secrets (BREACH).
  assert.equal((template.match(/gzip on/g) ?? []).length, 0);
  const assets = /location \/assets\/ \{([\s\S]*?)\n\}/.exec(portal)?.[1] ?? '';
  assert.match(assets, /gzip on;/);
  assert.equal((portal.match(/gzip on/g) ?? []).length, 1);
});
