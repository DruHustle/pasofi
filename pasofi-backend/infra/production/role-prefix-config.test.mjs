import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const postgresHelper = join(here, 'postgres-role-prefix.sh');
const generator = join(here, 'generate-secrets.mjs');
const serviceSuffixes = { identity: 'identity', prepaid: 'prepaid_access', network: 'network', notification: 'notification', assistant: 'assistant' };
const settings = [
  [{}, 'pamofi'],
  [{ PASOFI_ROLE_PREFIX: '' }, 'pamofi'],
  [{ PASOFI_ROLE_PREFIX: 'pasofi' }, 'pasofi'],
  [{ PAMOFI_ROLE_PREFIX: 'legacy_qa' }, 'legacy_qa'],
  [{ PASOFI_ROLE_PREFIX: 'pasofi', PAMOFI_ROLE_PREFIX: 'pasofi' }, 'pasofi'],
];

test('PostgreSQL and secret generation agree on validated role prefixes', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pasofi-role-prefix-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const resolvePrefix = env => spawnSync('sh', ['-eu', '-c', '. "$1"; resolve_role_prefix', 'sh', postgresHelper], { env, encoding: 'utf8' });
  const generate = (path, env) => spawnSync(process.execPath, [generator, '--directory', path, '--new-install-only'], { env, encoding: 'utf8' });
  for (const [index, [env, expected]] of settings.entries()) {
    const shell = resolvePrefix(env);
    assert.equal(shell.status, 0, shell.stderr);
    assert.equal(shell.stdout.trim(), expected);
    const location = join(directory, String(index));
    const result = generate(location, env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await stat(location)).mode & 0o777, 0o700);
    for (const [service, suffix] of Object.entries(serviceSuffixes)) {
      for (const role of ['runtime', 'migrate']) {
        const path = join(location, `${service}_${role}_url`);
        const url = new URL((await readFile(path, 'utf8')).trim());
        assert.equal((await stat(path)).mode & 0o777, 0o444);
        assert.equal(url.username, `${expected}_${suffix}_${role}`);
        assert.equal(url.pathname, `/${expected}_${suffix}`);
        assert.doesNotMatch(result.stdout + result.stderr, new RegExp(url.password));
      }
    }
    assert.equal(generate(location, env).status, 1, 'existing secret sets may not be regenerated');
  }
  const invalidDirectory = join(directory, 'invalid');
  for (const env of [
    { PASOFI_ROLE_PREFIX: 'pasofi', PAMOFI_ROLE_PREFIX: 'pamofi' },
    { PASOFI_ROLE_PREFIX: '', PAMOFI_ROLE_PREFIX: 'pamofi' },
    { PASOFI_ROLE_PREFIX: '9prefix' },
    { PASOFI_ROLE_PREFIX: 'bad;sql' },
    { PASOFI_ROLE_PREFIX: 'pasofi\nextra' },
    { PAMOFI_ROLE_PREFIX: 'x'.repeat(26) },
  ]) {
    assert.equal(resolvePrefix(env).status, 1);
    assert.equal(generate(invalidDirectory, env).status, 1);
    await assert.rejects(stat(invalidDirectory), { code: 'ENOENT' });
  }
});

const available = spawnSync('docker', ['compose', 'version', '--short'], { encoding: 'utf8' }).status === 0;
test('production Compose forwards the prefix to every database consumer and retains the bootstrap login and volume',
  { skip: !available && process.env.CI !== 'true' }, () => {
    const env = {
      ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', PAMOFI_PUBLIC_HOST: 'prefix-config.test', PAMOFI_SERVICES_SUBNET: '10.246.0.0/24',
      PAMOFI_SECRETS_DIR: '/not-mounted/prefix-config', PAMOFI_DATABASE_VOLUME: 'prefix-config-not-created', PAMOFI_COMMERCE_ENABLED: 'false',
      PAMOFI_AGENT_COMMISSION_BPS: '0', VOUCHER_DELIVERY_ACTIVE_KEY_ID: 'fixture', RADIUS_CREDENTIAL_KEY_VERSION: '1',
      PAMOFI_BOOTSTRAP_UID: '1000', PAMOFI_BOOTSTRAP_GID: '1000', STAFF_BOOTSTRAP_EMAIL: 'operator@example.test',
      STAFF_BOOTSTRAP_DISPLAY_NAME: 'Synthetic operator', STAFF_BOOTSTRAP_REASON: 'Disposable prefix check', STAFF_BOOTSTRAP_CONFIRM: 'first-admin',
      PAMOFI_RADIUS_QUALIFIED: 'false', PAMOFI_RADIUS_TUNNEL_IP: '10.77.254.1', PAMOFI_RADIUS_SECRETS_DIR: '/not-mounted/prefix-radius',
      B2_BUCKET: 'fixture', B2_REGION: 'fixture', BACKUP_REPOSITORY_PREFIX: '/fixture',
    };
    for (const name of ['COMPOSE_FILE', 'COMPOSE_PROFILES', 'COMPOSE_PROJECT_NAME', 'COMPOSE_ENV_FILES', 'PASOFI_ROLE_PREFIX', 'PAMOFI_ROLE_PREFIX']) delete env[name];
    for (const service of ['IDENTITY', 'PREPAID', 'NETWORK', 'NOTIFICATION', 'ASSISTANT', 'WEB']) env[`PAMOFI_${service}_IMAGE`] = 'example.invalid/synthetic:never-pulled';
    const render = overrides => {
      const result = spawnSync('docker', ['compose', '-p', 'prefix-config-read-only', '--profile', '*', '-f', 'compose.yaml',
        '-f', 'bootstrap-staff.compose.yaml', '-f', '../radius-production/compose.yaml', '-f', '../backup-production/compose.yaml',
        'config', '--format', 'json'], { cwd: here, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const apps = ['identity', 'prepaid-access', 'network', 'notification', 'assistant'];
    const consumers = ['postgres', 'radius-api', 'identity-bootstrap', ...apps, ...apps.map(name => `${name}-migrate`)];
    for (const [overrides, expected] of settings) {
      const config = render(overrides);
      const passedPrefix = overrides.PASOFI_ROLE_PREFIX === '' ? '' : expected;
      for (const service of consumers) {
        assert.equal(config.services[service].environment.PASOFI_ROLE_PREFIX, passedPrefix, service);
        assert.equal(config.services[service].environment.PAMOFI_ROLE_PREFIX, passedPrefix, service);
      }
      assert.equal(config.services['identity-bootstrap'].environment.STAFF_BOOTSTRAP_DATABASE, `${expected}_identity`);
      assert.equal(config.services.postgres.environment.POSTGRES_USER, 'pamofi_bootstrap');
      assert.ok(config.services.postgres.command.includes('archive_command=pgbackrest --stanza=pamofi archive-push %p'));
      assert.equal(config.volumes.database.name, 'prefix-config-not-created');
      assert.equal(config.volumes.database.external, true);
    }
    const conflict = render({ PASOFI_ROLE_PREFIX: 'pasofi', PAMOFI_ROLE_PREFIX: 'pamofi' });
    for (const service of consumers) {
      assert.equal(conflict.services[service].environment.PASOFI_ROLE_PREFIX, 'pasofi', service);
      assert.equal(conflict.services[service].environment.PAMOFI_ROLE_PREFIX, 'pamofi', service);
    }
  });
