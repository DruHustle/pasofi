import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { rootCertificates } from 'node:tls';

const api = new URL('./entrypoint.mjs', import.meta.url);
const radius = new URL('../radius-production/start-authority.mjs', import.meta.url);
const siteIds = '["11111111-1111-4111-8111-111111111111"]';
const network = {
  PAMOFI_ROLE_PREFIX: 'pamofi',
  PAMOFI_CUSTOMER_NETWORK_ENABLED: 'true',
  PAMOFI_TIME_ONLY_NETWORK_ENABLED: 'true',
  PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON: siteIds,
};
const apiSettings = {
  PAMOFI_SERVICE: 'prepaid-access',
  PAMOFI_COMMERCE_ENABLED: 'false',
  PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED: 'true',
  PAMOFI_TIME_ONLY_SALES_ENABLED: 'false',
  ...network,
};
const radiusSettings = { PAMOFI_RADIUS_QUALIFIED: 'true', ...network };
const observedKeys = [...new Set([...Object.keys(apiSettings), ...Object.keys(radiusSettings)])];

function canonical(settings) {
  return Object.fromEntries(Object.entries(settings).map(([name, value]) => [name.replace(/^PAMOFI_/, 'PASOFI_'), value]));
}

async function fixture(t, prefix = 'pamofi') {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pasofi-startup-config-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dist = join(directory, 'dist');
  await mkdir(dist);
  const startup = `
const database = new URL(process.env.DATABASE_URL);
const values = Object.fromEntries(${JSON.stringify(observedKeys)}.map(name => [name, process.env[name]]));
console.log(JSON.stringify({ values, database: database.pathname, role: database.username,
  pgOptions: process.env.PGOPTIONS, testControl: process.env.PAMOFI_TEST_CONFIRM_ISOLATED }));
`;
  const file = name => join(directory, name);
  const protectedFile = (name, value) => writeFile(file(name), `${value}\n`, { mode: 0o400 });
  await Promise.all([
    copyFile(api, file('entrypoint.mjs')),
    copyFile(radius, file('start-authority.mjs')),
    writeFile(join(dist, 'server.js'), startup),
    writeFile(join(dist, 'radius-server.js'), startup),
    protectedFile('prepaid-url', `postgresql://${prefix}_prepaid_access_runtime:fixture-only@127.0.0.1:1/${prefix}_prepaid_access`),
    protectedFile('network-url', `postgresql://${prefix}_network_runtime:fixture-only@127.0.0.1:1/${prefix}_network`),
    protectedFile('network-secret', 'a'.repeat(64)),
    protectedFile('fingerprint', 'b'.repeat(64)),
    protectedFile('ca.pem', rootCertificates[0].trim()),
  ]);
  const start = (entrypoint, defaults, overrides) => spawnSync(process.execPath, [file(entrypoint)], {
    cwd: directory,
    env: { APP_ENV: 'production', NODE_ENV: 'production', PGOPTIONS: 'fixture option', ...defaults, ...overrides },
    encoding: 'utf8',
    timeout: 5000,
  });
  return {
    api: overrides => start('entrypoint.mjs', { DATABASE_URL_FILE: file('prepaid-url') }, overrides),
    radius: overrides => start('start-authority.mjs', {
      DATABASE_URL_FILE: file('network-url'), INTERNAL_NETWORK_SECRET_FILE: file('network-secret'),
      RADIUS_CLIENT_FINGERPRINT_FILE: file('fingerprint'), PREPAID_URL: 'https://prepaid.internal',
      RADIUS_CA_FILE: file('ca.pem'), RADIUS_SERVER_CERT_FILE: file('ca.pem'), RADIUS_SERVER_KEY_FILE: file('ca.pem'),
      NODE_EXTRA_CA_CERTS: file('ca.pem'),
    }, overrides),
  };
}

function started(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('standalone production entrypoints accept legacy, canonical and matching dual inputs', async t => {
  const run = await fixture(t);
  for (const [service, settings, database] of [
    ['api', apiSettings, 'pamofi_prepaid_access'], ['radius', radiusSettings, 'pamofi_network'],
  ]) {
    const expected = { values: settings, database: `/${database}`, role: `${database}_runtime` };
    assert.deepEqual(started(run[service](settings)), expected);
    assert.deepEqual(started(run[service](canonical(settings))), expected);
    assert.deepEqual(started(run[service]({ ...settings, ...canonical(settings) })), expected);
  }
});

test('conflicting settings stop both entrypoints before reading credentials', async t => {
  const run = await fixture(t);
  for (const [service, settings] of [['api', apiSettings], ['radius', radiusSettings]]) {
    const result = run[service]({
      ...settings, PASOFI_CUSTOMER_NETWORK_ENABLED: 'conflicting-value', DATABASE_URL_FILE: 'absent-secret-file',
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Conflicting configuration for PASOFI_CUSTOMER_NETWORK_ENABLED and PAMOFI_CUSTOMER_NETWORK_ENABLED/);
    assert.doesNotMatch(result.stderr, /conflicting-value|absent-secret-file/);
  }
});

test('defaults, explicit RADIUS qualification and file-only credentials survive the alias transition', async t => {
  const run = await fixture(t);
  const base = { PASOFI_SERVICE: 'prepaid-access', PASOFI_TEST_CONFIRM_ISOLATED: '1' };
  assert.deepEqual(started(run.api(base)), {
    values: { PAMOFI_SERVICE: 'prepaid-access' }, database: '/pamofi_prepaid_access', role: 'pamofi_prepaid_access_runtime',
  });
  const cash = run.api({ ...base, PASOFI_ECOCASH_CHECKOUT_ENABLED: 'true' });
  assert.equal(cash.status, 1);
  assert.match(cash.stderr, /Production EcoCash requires a protected ECOCASH_API_PASSWORD_FILE/);
  assert.equal(run.radius({}).status, 1);
  assert.equal(run.radius({ PASOFI_RADIUS_QUALIFIED: 'false' }).status, 1);
  assert.deepEqual(started(run.radius({ PASOFI_RADIUS_QUALIFIED: 'true' })), {
    values: { PAMOFI_RADIUS_QUALIFIED: 'true' }, database: '/pamofi_network', role: 'pamofi_network_runtime',
  });
  assert.equal(run.api({ ...base, DATABASE_URL: 'fixture-inline-database-url' }).status, 1);
  assert.equal(run.radius({ PASOFI_RADIUS_QUALIFIED: 'true', INTERNAL_NETWORK_SECRET: 'fixture-inline-secret' }).status, 1);
});

test('both runtimes require database credentials for the selected role prefix', async t => {
  const run = await fixture(t, 'pasofi');
  const api = { PASOFI_SERVICE: 'prepaid-access' };
  const radius = { PASOFI_RADIUS_QUALIFIED: 'true' };
  assert.equal(run.api(api).status, 1);
  assert.equal(run.radius(radius).status, 1);
  assert.equal(started(run.api({ ...api, PASOFI_ROLE_PREFIX: 'pasofi' })).role, 'pasofi_prepaid_access_runtime');
  assert.equal(started(run.radius({ ...radius, PASOFI_ROLE_PREFIX: 'pasofi' })).role, 'pasofi_network_runtime');
});
