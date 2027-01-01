#!/usr/bin/env node
// Disposable Docker qualification of the real production configuration. Only
// generated local credentials/certificates are used; no provider is contacted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, copyFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectRouterControl } from './router-control-config.mjs';
import { inspectRouterFleet } from './router-fleet-config.mjs';
import { onesaAppSite, onesaOtherSites } from './vercel-config.mjs';
import { issuer, clientId, callback, agentSubject } from './lab-portal.mjs';
import { prepare as prepareRadius } from '../radius-production/prepare.mjs';

const vercel = process.argv.length === 3 && process.argv[2] === '--vercel';
if (process.argv.length !== 2 && !vercel) throw Error('Use run-lab.mjs with no arguments or --vercel.');
const here = fileURLToPath(new URL('.', import.meta.url)), backend = resolve(here, '../..'), repository = resolve(backend, '..');
const id = randomBytes(8).toString('hex'), project = `pamofi-production-lab-${id}`, volume = `${project}-database`;
const backupContainer = `${project}-backup-config`;
const serviceNames = ['identity', 'prepaid-access', 'network', 'notification', 'assistant'];
const ownedProcesses = new Set(), images = [];
const dockerEnvironment = { ...process.env, COMPOSE_DISABLE_ENV_FILE: '1' };
for (const name of ['COMPOSE_FILE', 'COMPOSE_PROFILES', 'COMPOSE_PROJECT_NAME', 'COMPOSE_ENV_FILES', 'PASOFI_ROLE_PREFIX', 'PAMOFI_ROLE_PREFIX']) delete dockerEnvironment[name];
let directory, rendered, volumeCreated = false, stopped = false, cleaning = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopped = true; for (const process of ownedProcesses) process.kill('SIGTERM'); });
const active = () => { if (stopped && !cleaning) throw Error('Production lab interrupted.'); };
async function run(command, args, { env = process.env, input, timeout = 60000, failureAllowed = false, cwd = here } = {}) {
  active();
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  ownedProcesses.add(child);
  let stdout = '', stderr = '', error;
  child.stdout.on('data', part => { stdout = (stdout + part).slice(-3_000_000); });
  child.stderr.on('data', part => { stderr = (stderr + part).slice(-3_000_000); });
  child.on('error', value => { error = value; });
  child.stdin.on('error', () => {}); child.stdin.end(input);
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  const status = await new Promise(resolve => child.once('close', code => resolve(code)));
  clearTimeout(timer); ownedProcesses.delete(child);
  if (!failureAllowed && (error || status !== 0)) throw Error(`${command} qualification command failed (${error?.code || status}): ${stderr.slice(-1800)} ${stdout.slice(-1000)}`);
  return { status, stdout, stderr };
}
async function docker(args, options) { return run('docker', args, { env: dockerEnvironment, ...options }); }
async function compose(args, options) { return docker(['compose', '-p', project, '-f', rendered, ...args], options); }
function ipRange(cidr) {
  const [ip, rawBits] = cidr.split('/'), bits = Number(rawBits);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
  const parts = ip.split('.').map(Number); if (parts.some(value => value > 255)) return null;
  const value = parts.reduce((sum, part) => sum * 256 + part, 0), size = 2 ** (32 - bits), start = Math.floor(value / size) * size;
  return [start, start + size - 1];
}
async function unusedSubnet() {
  const ids = (await docker(['network', 'ls', '-q'])).stdout.trim().split(/\s+/).filter(Boolean);
  const networks = ids.length ? JSON.parse((await docker(['network', 'inspect', ...ids])).stdout) : [];
  const used = networks.flatMap(network => (network.IPAM?.Config || []).map(item => ipRange(item.Subnet || '')).filter(Boolean));
  for (let attempt = 0; attempt < 1000; attempt++) {
    const bytes = randomBytes(2), cidr = `${attempt < 700 ? `10.${128 + bytes[0] % 112}` : `172.${16 + bytes[0] % 16}`}.${bytes[1]}.0/24`, range = ipRange(cidr);
    if (used.every(other => range[1] < other[0] || other[1] < range[0])) return cidr;
  }
  throw Error('No unused private Docker subnet found.');
}
function noUnexpectedPorts(config) {
  for (const [service, value] of Object.entries(config.services)) if (service !== 'gateway') assert.equal(value.ports?.length || 0, 0, `${service} must not publish a host port`);
  assert.equal(config.volumes.database.external, true);
  assert.equal(config.volumes.database.name, volume);
}
async function main() {
  const endpoint = !process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST || JSON.parse((await docker(['context', 'inspect'])).stdout)[0]?.Endpoints?.docker?.Host;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('unix://')) throw Error('The disposable production lab requires a local Unix-socket Docker daemon.');
  await docker(['info'], { timeout: 15000 });
  directory = await mkdtemp(join(tmpdir(), `${project}-`));
  const secrets = join(directory, 'secrets');
  try {
    console.log('Production lab: generating private disposable secrets and certificates.');
    await run(process.execPath, [join(here, 'generate-secrets.mjs'), '--directory', secrets, '--new-install-only'], { env: dockerEnvironment });
    if (vercel) await run(process.execPath, [join(here, 'generate-vercel-secret.mjs'), '--directory', secrets, '--add-vercel-proxy']);
    await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'ca.key'), '-out', join(directory, 'ca.crt'), '-days', '1', '-subj', '/CN=PamoFi production configuration lab CA']);
    await copyFile(join(directory, 'ca.crt'), join(secrets, 'internal_ca')); await chmod(join(secrets, 'internal_ca'), 0o444);
    for (const [name, names] of [['public', 'DNS:pamofi.test,DNS:api.pamofi.test,DNS:portal.pamofi.test,IP:127.0.0.1'], ['internal', 'DNS:identity.internal,DNS:prepaid.internal,DNS:network.internal,DNS:notification.internal,DNS:assistant.internal']]) {
      await run('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(secrets, `${name}_tls_key`), '-out', join(directory, `${name}.csr`), '-subj', `/CN=${name === 'public' ? 'pamofi.test' : 'identity.internal'}`]);
      const extension = join(directory, `${name}.ext`); await writeFile(extension, `subjectAltName=${names}\nextendedKeyUsage=serverAuth\n`);
      await run('openssl', ['x509', '-req', '-in', join(directory, `${name}.csr`), '-CA', join(directory, 'ca.crt'), '-CAkey', join(directory, 'ca.key'), '-CAcreateserial', '-out', join(secrets, `${name}_tls_cert`), '-days', '1', '-extfile', extension]);
      await chmod(join(secrets, `${name}_tls_key`), 0o444); await chmod(join(secrets, `${name}_tls_cert`), 0o444);
    }
    await writeFile(join(secrets, 'first_staff_password'), `${randomBytes(24).toString('base64url')}\n`, { mode: 0o600 });
    for (const name of ['b2_key_id', 'b2_application_key', 'backup_cipher', 'pasofi_onesa_client_secret', 'lab_portal_selection']) await writeFile(join(secrets, name), `${randomBytes(32).toString('hex')}\n`, { mode: 0o444 });
    const env = { ...dockerEnvironment, PASOFI_ONESA_CLIENT_ID: clientId, PAMOFI_SECRETS_DIR: secrets, PAMOFI_DATABASE_VOLUME: volume, PAMOFI_PUBLIC_HOST: 'pamofi.test', PAMOFI_SERVICES_SUBNET: await unusedSubnet(), PAMOFI_COMMERCE_ENABLED: 'true', PAMOFI_CASH_CURRENCIES: '["USD"]', PAMOFI_AGENT_COMMISSION_BPS: '500', VOUCHER_DELIVERY_ACTIVE_KEY_ID: 'initial', RADIUS_CREDENTIAL_KEY_VERSION: '1', PAMOFI_BOOTSTRAP_UID: String(process.getuid()), PAMOFI_BOOTSTRAP_GID: String(process.getgid()), STAFF_BOOTSTRAP_EMAIL: 'operator@pamofi.invalid', STAFF_BOOTSTRAP_DISPLAY_NAME: 'Isolated lab operator', STAFF_BOOTSTRAP_REASON: 'Disposable production configuration qualification', STAFF_BOOTSTRAP_CONFIRM: 'first-admin', B2_BUCKET: `${project}-unused`, B2_REGION: 'us-west-004', BACKUP_REPOSITORY_PREFIX: `/${project}` };
    if (vercel) {
      env.PAMOFI_PUBLIC_HOST = 'api.pamofi.test';
      env.PAMOFI_PUBLIC_ORIGIN = 'https://pamofi.test';
      const prepared = await run(process.execPath, [join(here, 'preflight-vercel.mjs')], { env });
      assert.equal(JSON.parse(prepared.stdout).status, 'prepared-only');
    }
    for (const service of serviceNames) {
      const key = service === 'prepaid-access' ? 'PREPAID' : service.toUpperCase(), image = `${project}-${service}:local`;
      env[`PAMOFI_${key}_IMAGE`] = image; images.push(image);
      console.log(`Production lab: building independently verified ${service} output.`);
      await docker(['build', '-q', '-t', image, join(backend, `services/${service}-service`)], { timeout: 300000 });
    }
    env.PAMOFI_WEB_IMAGE = `${project}-web:local`; images.push(env.PAMOFI_WEB_IMAGE);
    await docker(['build', '-q', '-t', env.PAMOFI_WEB_IMAGE, join(repository, 'pasofi-frontend/web')], { timeout: 300000 });
    const backupImage = `${project}-backup:local`; images.push(backupImage);
    await docker(['build', '-q', '-t', backupImage, join(backend, 'infra/backup-production')], { timeout: 300000 });
    const backupArguments = ['run', '--rm', '--name', backupContainer, '--label', `com.pamofi.production-lab=${id}`, '--network', 'none', '--read-only', '--tmpfs', '/run/pgbackrest', '--security-opt', 'no-new-privileges:true'];
    for (const name of ['B2_BUCKET', 'B2_REGION', 'BACKUP_REPOSITORY_PREFIX']) backupArguments.push('--env', `${name}=${env[name]}`);
    for (const [name, file] of [['B2_KEY_ID_FILE', 'b2_key_id'], ['B2_APPLICATION_KEY_FILE', 'b2_application_key'], ['BACKUP_CIPHER_FILE', 'backup_cipher']]) backupArguments.push('--env', `${name}=/run/secrets/${file}`, '--mount', `type=bind,source=${join(secrets, file)},target=/run/secrets/${file},readonly`);
    const backupSmoke = await docker([...backupArguments, backupImage, 'sh', '-eu', '-c', `
test "$(stat -c '%a:%U' "$PGBACKREST_CONFIG")" = '600:postgres'
gosu postgres test -r "$PGBACKREST_CONFIG"
grep -qx 'pg1-path=/var/lib/postgresql/data/pgdata' "$PGBACKREST_CONFIG"
grep -qx 'pg1-user=pamofi_bootstrap' "$PGBACKREST_CONFIG"
grep -qx 'repo1-bundle=y' "$PGBACKREST_CONFIG"
grep -qx 'repo1-cipher-type=aes-256-cbc' "$PGBACKREST_CONFIG"
grep -qx 'repo1-storage-verify-tls=y' "$PGBACKREST_CONFIG"
gosu postgres pgbackrest version
`], { timeout: 30000 });
    assert.match(backupSmoke.stdout, /pgBackRest 2\.57\.0/);
    console.log('Production backup image: private postgres-owned configuration and pinned binary passed with networking disabled.');
    // Compose config excludes inactive profile services unless all profiles are
    // explicitly selected while rendering. The generated services retain their
    // profiles; ordinary up still leaves migration/bootstrap processes stopped.
    const configArgs = ['compose', '-p', project, '--profile', '*', '-f', join(here, 'compose.yaml'), '-f', join(here, 'bootstrap-staff.compose.yaml')];
    if (vercel) configArgs.push('-f', join(here, 'vercel.compose.yaml'));
    const config = JSON.parse((await docker([...configArgs, '-f', join(here,'onesa-staff.compose.yaml'), 'config', '--format', 'json'], { env })).stdout);
    // Exercise the registered-client overlay on an isolated TLS network with
    // a disposable issuer. The genuine gateway and identity image remain in use.
    config.networks.onesa_identity_egress.internal = true;
    // This disposable lab deliberately uses its synthetic legacy Portal-style issuer.
    // Production overlay defaults to managed Onesa Identity; do not inherit it here.
    Object.assign(config.services.identity.environment, { PASOFI_ONESA_MODE:'portal', PASOFI_ONESA_ISSUER:issuer, PASOFI_ONESA_REDIRECT_URI:callback });
    config.secrets.lab_portal_selection = {file:join(secrets,'lab_portal_selection')};
    config.services['lab-portal'] = {
      image:env.PAMOFI_IDENTITY_IMAGE, read_only:true, cap_drop:['ALL'], security_opt:['no-new-privileges:true'],
      entrypoint:['node','/opt/lab-portal.mjs','serve'], command:[],
      volumes:[{type:'bind',source:join(here,'lab-portal.mjs'),target:'/opt/lab-portal.mjs',read_only:true}],
      environment:{PASOFI_LAB_ISSUER:'disposable-compose-only',NODE_EXTRA_CA_CERTS:'/run/secrets/internal_ca'},
      networks:{onesa_identity_egress:{aliases:['portal.pamofi.test']}},
      secrets:['public_tls_key','public_tls_cert','internal_ca','pasofi_onesa_client_secret','lab_portal_selection'],
    };
    noUnexpectedPorts(config);
    // Qualify optional management wiring without enabling a worker or making
    // a router request. Only the unchanged base/split config is started below.
    const controlDirectory = join(directory, 'router-control'), nasId = 'f21a346c-f639-4a84-8511-a7d26ef080f7';
    await mkdir(controlDirectory, { mode: 0o700 }); await mkdir(join(controlDirectory, 'ca'), { mode: 0o755 });
    await copyFile(join(secrets, 'internal_ca'), join(controlDirectory, 'ca', nasId + '.pem'));
    await chmod(join(controlDirectory, 'ca', nasId + '.pem'), 0o444);
    await writeFile(join(controlDirectory, 'routers.json'), JSON.stringify([{ nasId, url: 'https://10.77.254.2/rest/', username: 'disposable-control', password: randomBytes(24).toString('base64url'), caFile: '/run/pamofi/routeros-ca/' + nasId + '.pem' }]), { mode: 0o444 });
    for (const flag of ['false', 'true']) {
      const controlEnv = { ...env, PAMOFI_ROUTER_CONTROL_DIR: controlDirectory, PAMOFI_ROUTER_CONTROL_QUALIFIED: flag };
      assert.equal((await inspectRouterControl(controlEnv)).activationRequested, flag === 'true');
      const control = JSON.parse((await docker([...configArgs, '-f', join(here, 'router-control.compose.yaml'), 'config', '--format', 'json'], { env: controlEnv })).stdout);
      noUnexpectedPorts(control);
      assert.equal(control.services.network.environment.NETWORK_RECONCILER_ENABLED, flag);
      assert.equal(control.services.network.environment.ROUTEROS_ROUTERS_FILE, '/run/secrets/routeros_routers');
      assert.equal(control.secrets.routeros_routers.file, join(controlDirectory, 'routers.json'));
      assert.ok(Object.hasOwn(control.services.network.networks, 'router_control'));
      assert.equal(control.networks.router_control.driver_opts['com.docker.network.bridge.gateway_mode_ipv4'], 'nat');
      assert.equal(control.networks.router_control.driver_opts['com.docker.network.bridge.enable_ip_masquerade'], 'true');
      const caMount = control.services.network.volumes.find(item => item.target === '/run/pamofi/routeros-ca');
      assert.equal(caMount.source, join(controlDirectory, 'ca')); assert.equal(caMount.read_only, true); assert.notEqual(caMount.bind?.create_host_path, true);
      for (const [service, value] of Object.entries(control.services)) if (service !== 'network') assert.equal((value.secrets || []).some(item => item.source === 'routeros_routers'), false);
    }
    assert.equal(config.services.network.environment.NETWORK_RECONCILER_ENABLED, 'false');
    const fleetDirectory = join(directory, 'router-fleet');
    await mkdir(fleetDirectory, { mode: 0o700 }); await mkdir(join(fleetDirectory, 'ca'), { mode: 0o755 });
    await copyFile(join(secrets, 'internal_ca'), join(fleetDirectory, 'ca', nasId + '.pem'));
    await chmod(join(fleetDirectory, 'ca', nasId + '.pem'), 0o444);
    await writeFile(join(fleetDirectory, 'routers.json'), JSON.stringify([{ nasId, url: 'https://10.77.254.2/rest/', username: 'disposable-fleet', password: randomBytes(24).toString('base64url'), caFile: '/run/pamofi/router-fleet-ca/' + nasId + '.pem', expectedSerial: 'DISPOSABLE-LAB', allowWrites: false, targets: [{ key: 'identity', kind: 'identity' }] }]), { mode: 0o444 });
    for (const [read, write] of [['false', 'false'], ['true', 'false'], ['true', 'true']]) {
      const fleetEnv = { ...env, PAMOFI_ROUTER_FLEET_DIR: fleetDirectory, PAMOFI_ROUTER_FLEET_ENABLED: read, PAMOFI_ROUTER_FLEET_WRITE_ENABLED: write, PAMOFI_ROUTER_CONTROL_DIR: controlDirectory, PAMOFI_ROUTER_CONTROL_QUALIFIED: 'false' };
      const prepared = await inspectRouterFleet(fleetEnv); assert.equal(prepared.readsRequested, read === 'true'); assert.equal(prepared.writesRequested, write === 'true');
      const fleet = JSON.parse((await docker([...configArgs, '-f', join(here, 'router-control.compose.yaml'), '-f', join(here, 'router-fleet.compose.yaml'), 'config', '--format', 'json'], { env: fleetEnv })).stdout);
      noUnexpectedPorts(fleet);
      assert.equal(fleet.services.network.environment.ROUTER_FLEET_ENABLED, read);
      assert.equal(fleet.services.network.environment.ROUTER_FLEET_WRITES_ENABLED, write);
      assert.equal(fleet.services['prepaid-access'].environment.PAMOFI_ROUTER_FLEET_ENABLED, read);
      assert.equal(fleet.services['prepaid-access'].environment.PAMOFI_ROUTER_FLEET_WRITE_ENABLED, write);
      assert.equal(fleet.services.network.environment.NETWORK_RECONCILER_ENABLED, 'false');
      assert.equal(fleet.services.network.environment.ROUTEROS_FLEET_FILE, '/run/secrets/routeros_fleet');
      assert.equal(fleet.secrets.routeros_fleet.file, join(fleetDirectory, 'routers.json'));
      assert.ok(Object.hasOwn(fleet.services.network.networks, 'router_control'));
      const caMount = fleet.services.network.volumes.find(item => item.target === '/run/pamofi/router-fleet-ca');
      assert.equal(caMount.source, join(fleetDirectory, 'ca')); assert.equal(caMount.read_only, true); assert.notEqual(caMount.bind?.create_host_path, true);
      for (const [service, value] of Object.entries(fleet.services)) if (service !== 'network') assert.equal((value.secrets || []).some(item => item.source === 'routeros_fleet'), false);
    }
    if (vercel) {
      for (const service of serviceNames) assert.equal(config.services[service].environment.PUBLIC_ORIGIN, env.PAMOFI_PUBLIC_ORIGIN);
      assert.equal(config.services.gateway.environment.PAMOFI_PUBLIC_HOST, env.PAMOFI_PUBLIC_HOST);
      assert.equal(config.services.gateway.read_only, true);
      assert.deepEqual(config.services.gateway.healthcheck.test, ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:8080/health/live']);
      assert.equal(config.secrets.vercel_proxy_token.file, join(secrets, 'vercel_proxy_token'));
      for (const [service, value] of Object.entries(config.services)) {
        assert.equal(value.environment?.PAMOFI_VERCEL_PROXY_TOKEN, undefined);
        if (service !== 'gateway') assert.equal((value.secrets || []).some(item => item.source === 'vercel_proxy_token'), false);
      }
    }
    for (const service of serviceNames) assert.deepEqual(config.services[`${service}-migrate`].profiles, ['migrate']);
    assert.deepEqual(config.services['identity-bootstrap'].profiles, ['bootstrap']);
    const backup = JSON.parse((await docker([...configArgs, '-f', join(backend, 'infra/backup-production/compose.yaml'), 'config', '--format', 'json'], { env })).stdout); noUnexpectedPorts(backup);
    assert.ok(backup.services.postgres.command.some(value => value.includes('archive_mode=on')));
    const backupSecrets = backup.services.postgres.secrets.map(item => item.source);
    for (const name of ['postgres_password', 'identity_migrate_password', 'b2_key_id', 'b2_application_key', 'backup_cipher']) assert.ok(backupSecrets.includes(name));
    // Render the real RADIUS deployment, but merge only its private authority.
    // Never start the UDP server or copy the overlay's main-service switches.
    const radiusDirectory = join(directory, 'radius-authority'), unknownNas = 'lab_unregistered_' + id;
    await prepareRadius({ serverTunnelIp: '10.77.254.1', nases: [{ nasId: randomUUID(), siteId: randomUUID(), clientName: unknownNas, siteName: 'Disposable authority proof', routerTunnelIp: '10.77.254.2', loginUrl: 'https://login.example.com/login' }] }, radiusDirectory);
    const radiusEnv = { ...env, PAMOFI_ROLE_PREFIX: 'pamofi', PAMOFI_RADIUS_QUALIFIED: 'true', PAMOFI_CUSTOMER_NETWORK_ENABLED: 'false', PAMOFI_RADIUS_TUNNEL_IP: '10.77.254.1', PAMOFI_RADIUS_SECRETS_DIR: radiusDirectory };
    const radius = JSON.parse((await docker([...configArgs, '-f', join(backend, 'infra/radius-production/compose.yaml'), 'config', '--format', 'json'], { env: radiusEnv })).stdout);
    config.services['radius-api'] = radius.services['radius-api'];
    assert.equal(config.services['radius-api'].image, env.PAMOFI_NETWORK_IMAGE);
    assert.deepEqual(config.services['radius-api'].entrypoint, ['node', '/opt/pamofi-radius/start-authority.mjs']);
    assert.deepEqual(config.services['radius-api'].profiles, ['radius-qualified']);
    config.networks.radius_transport = radius.networks.radius_transport;
    assert.equal(config.networks.radius_transport.internal, true);
    for (const name of ['radius_ca', 'radius_server_cert', 'radius_server_key', 'radius_client_fingerprint', 'radius_client_cert', 'radius_client_key']) config.secrets[name] = radius.secrets[name];
    config.services['radius-authority-probe'] = {
      profiles: ['authority-probe'], image: env.PAMOFI_NETWORK_IMAGE, init: true, entrypoint: ['node', '--input-type=module'], command: [],
      read_only: true, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'], mem_limit: '96m', pids_limit: 50,
      networks: { radius_transport: {} },
      environment: { PAMOFI_PRODUCTION_AUTHORITY_SMOKE: 'disposable-fixture', PAMOFI_AUTHORITY_SMOKE_NAS: unknownNas, PAMOFI_AUTHORITY_SMOKE_FINGERPRINT: (await readFile(join(radiusDirectory, 'radius_client_fingerprint'), 'utf8')).trim() },
      secrets: ['radius_ca', 'radius_client_cert', 'radius_client_key', { source: 'internal_ca', target: 'radius_probe_wrong_ca' }],
    };
    for (const service of ['network', 'prepaid-access']) {
      assert.equal(config.services[service].environment.PAMOFI_RADIUS_QUALIFIED, 'false');
      assert.equal(config.services[service].environment.PAMOFI_CUSTOMER_NETWORK_ENABLED, 'false');
    }
    assert.equal(config.services.network.environment.NETWORK_RECONCILER_ENABLED, 'false');
    assert.equal(Object.hasOwn(config.services, 'radius'), false);
    noUnexpectedPorts(config);
    // Bind only the lab's public gateway, on Docker-assigned loopback ports.
    // The production template keeps its fixed public80/443 convention.
    config.services.gateway.ports = [{ target: 80, host_ip: '127.0.0.1', protocol: 'tcp' }, { target: 443, host_ip: '127.0.0.1', protocol: 'tcp' }];
    rendered = join(directory, 'compose.json'); await writeFile(rendered, JSON.stringify(config), { mode: 0o600 });
    await docker(['volume', 'create', '--label', `com.pamofi.production-lab=${id}`, volume]); volumeCreated = true;
    if (vercel) {
      // Exercise the actual startup script, not a rendered-text approximation.
      // Only this lab's newly generated token is temporarily invalidated.
      const tokenPath = join(secrets, 'vercel_proxy_token'), originalToken = await readFile(tokenPath);
      try {
        for (const invalid of ['A'.repeat(64) + '\n', 'a'.repeat(64) + '\nextra\n']) {
          await chmod(tokenPath, 0o600); await writeFile(tokenPath, invalid); await chmod(tokenPath, 0o400);
          const refused = await compose(['run', '--rm', '--no-deps', 'gateway'], { timeout: 15000, failureAllowed: true });
          assert.notEqual(refused.status, 0); assert.match(refused.stderr + refused.stdout, /Vercel gateway startup refused/);
          assert.equal((refused.stderr + refused.stdout).includes(originalToken.toString().trim()), false);
          assert.equal((refused.stderr + refused.stdout).includes(invalid.trim()), false);
        }
      } finally {
        await chmod(tokenPath, 0o600); await writeFile(tokenPath, originalToken); await chmod(tokenPath, 0o400);
      }
      const invalidHost = await compose(['run', '--rm', '--no-deps', '-e', 'PAMOFI_PUBLIC_HOST=127.0.0.1', 'gateway'], { timeout: 15000, failureAllowed: true });
      assert.notEqual(invalidHost.status, 0); assert.match(invalidHost.stderr + invalidHost.stdout, /Vercel gateway startup refused/);
      for (const flag of ['invalid', 'true']) {
        const missingPortal = await compose(['run', '--rm', '--no-deps', '-e', `PASOFI_HOTSPOT_PORTAL=${flag}`, 'gateway'], { timeout: 15000, failureAllowed: true });
        assert.notEqual(missingPortal.status, 0, 'Portal activation must reject an invalid flag or missing qualified build');
        const passthrough = await compose(['run', '--rm', '--no-deps', '-e', `PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH=${flag}`, 'gateway'], { timeout: 15000, failureAllowed: true });
        assert.notEqual(passthrough.status, 0, 'Sign-in pass-through must reject an invalid flag and a gateway without the portal');
        const onesaSites = await compose(['run', '--rm', '--no-deps', '-e', `PASOFI_HOTSPOT_ONESA_SITES=${flag}`, 'gateway'], { timeout: 15000, failureAllowed: true });
        assert.notEqual(onesaSites.status, 0, 'Onesa sites must reject an invalid flag and a gateway without the portal');
      }
      console.log('Split gateway startup rejects malformed credentials and non-DNS hostnames without logging credentials.');
    }
    console.log('Production lab: initializing independent owner/migration/runtime roles.');
    await compose(['up', '-d', '--wait', '--wait-timeout', '120', 'postgres'], { timeout: 150000 });
    for (const service of serviceNames) await compose(['--profile', 'migrate', 'run', '--rm', `${service}-migrate`], { timeout: 120000 });
    await compose(['--profile', 'bootstrap', 'run', '--rm', 'identity-bootstrap'], { timeout: 30000 });
    const repeated = await compose(['--profile', 'bootstrap', 'run', '--rm', 'identity-bootstrap'], { timeout: 30000, failureAllowed: true }); assert.notEqual(repeated.status, 0);
    if (vercel) {
      // The fixture owner binds the synthetic Portal subject to a pending
      // operator. The public administrator workflow must approve its site.
      await compose(['exec','-T','postgres','psql','-X','-v','ON_ERROR_STOP=1','-U','pamofi_bootstrap','-d','pamofi_identity'], {
        input: `WITH applicant AS (INSERT INTO staff_users(id,email,display_name,password_hash)
          VALUES(gen_random_uuid(),'agent@pamofi.invalid','Disposable agent','unusable') RETURNING id)
          INSERT INTO staff_onesa_bindings(issuer,subject,staff_id) SELECT '${issuer}','${agentSubject}',id FROM applicant;`,
      });
    }
    await compose(['up', '-d', '--wait', '--wait-timeout', '120'], { timeout: 150000 });
    const containers = (await compose(['ps', '-q'])).stdout.trim().split(/\s+/).filter(Boolean), states = JSON.parse((await docker(['inspect', ...containers])).stdout);
    for (const state of states) {
      const service = state.Config.Labels['com.docker.compose.service'], bindings = state.HostConfig.PortBindings || {};
      if (service === 'gateway') {
        for (const ports of Object.values(bindings)) for (const port of ports) assert.equal(port.HostIp, '127.0.0.1');
        if (vercel) assert.equal(state.State.Health.Status, 'healthy');
      }
      else assert.equal(Object.keys(bindings).length, 0, `${service} exposes a host port`);
    }
    const httpsAddress = (await compose(['port', 'gateway', '443'])).stdout.trim(), httpAddress = (await compose(['port', 'gateway', '80'])).stdout.trim();
    assert.match(httpsAddress, /^127\.0\.0\.1:\d+$/); assert.match(httpAddress, /^127\.0\.0\.1:\d+$/);
    if (vercel) {
      const modes = await compose(['exec', '-T', 'gateway', 'stat', '-c', '%a:%U', '/tmp/pamofi-gateway', '/tmp/pamofi-gateway/public.conf', '/tmp/pamofi-gateway/nginx.conf']);
      assert.deepEqual(modes.stdout.trim().split('\n'), ['700:root', '600:root', '600:root']);
      const probe = await compose(['exec', '-T', '--user', 'nginx', 'gateway', 'sh', '-c', 'test ! -r /tmp/pamofi-gateway/public.conf && test ! -r /run/secrets/vercel_proxy_token']);
      assert.equal(probe.status, 0);
    }
    const publicResult = await run(process.execPath, [join(here, vercel ? 'lab-vercel.mjs' : 'lab-public.mjs'), httpsAddress.split(':')[1], httpAddress.split(':')[1], secrets], { env:{...dockerEnvironment,PASOFI_LAB_PROJECT:project,PASOFI_LAB_COMPOSE:rendered}, timeout: 90000 }); console.log(publicResult.stdout.trim());
    if (vercel) {
      // Qualify the explicit captive-browser entry after the unchanged split
      // deployment passes. All accounts and credentials remain in this lab.
      const portalAssets = join(directory, 'hotspot-web');
      await run(process.execPath, [join(repository, 'pasofi-frontend/web/node_modules/vite/bin/vite.js'), 'build', '--outDir', portalAssets], {
        cwd: join(repository, 'pasofi-frontend/web'), env: { ...process.env, VITE_PASOFI_HOTSPOT_PORTAL: '1' }, timeout: 120000,
      });
      const portalEnv = { ...env, PASOFI_HOTSPOT_PORTAL: 'true', PASOFI_HOTSPOT_PUBLIC_HOST: 'api.pamofi.test', PASOFI_HOTSPOT_PUBLIC_ORIGIN: 'https://api.pamofi.test', PASOFI_PUBLIC_ORIGIN_ALIASES: '["https://api.pamofi.test"]', PASOFI_HOTSPOT_WEB_DIR: portalAssets };
      await run(process.execPath, [join(here, 'preflight-vercel.mjs')], { env: portalEnv });
      // The Onesa sites that the gateway answers itself have certificates of their own.
      const onesaSites = join(directory, 'onesa-sites'), onesaAliases = `["https://api.pamofi.test","https://${onesaAppSite}"]`;
      await mkdir(onesaSites, { mode: 0o700 });
      for (const [group, names] of [['app', [onesaAppSite]], ['others', onesaOtherSites]]) {
        await run('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(onesaSites, `${group}.key`), '-out', join(directory, `${group}.csr`), '-subj', '/CN=onesa-sites.test']);
        await writeFile(join(directory, `${group}.ext`), `subjectAltName=${names.map(name => `DNS:${name}`).join(',')}\nextendedKeyUsage=serverAuth\n`);
        await run('openssl', ['x509', '-req', '-in', join(directory, `${group}.csr`), '-CA', join(directory, 'ca.crt'), '-CAkey', join(directory, 'ca.key'), '-CAcreateserial', '-out', join(onesaSites, `${group}.crt`), '-days', '1', '-extfile', join(directory, `${group}.ext`)]);
        for (const file of [`${group}.key`, `${group}.crt`]) await chmod(join(onesaSites, file), 0o444);
      }
      const onesaPrepared = JSON.parse((await run(process.execPath, [join(here, 'preflight-vercel.mjs')], { env: { ...portalEnv, PASOFI_PUBLIC_ORIGIN_ALIASES: onesaAliases, PASOFI_HOTSPOT_ONESA_SITES: 'true', PASOFI_ONESA_SITES_TLS_DIR: onesaSites } })).stdout);
      assert.equal(onesaPrepared.hotspotPortal.onesaSites.others.names, onesaOtherSites.length);
      const portalConfig = JSON.parse((await docker([...configArgs, '-f', join(here, 'hotspot-portal.compose.yaml'), 'config', '--format', 'json'], { env: portalEnv })).stdout);
      noUnexpectedPorts(portalConfig);
      assert.equal(portalConfig.services.gateway.environment.PASOFI_HOTSPOT_PORTAL, 'true');
      assert.equal(portalConfig.services.gateway.volumes.find(item => item.target === '/opt/pasofi/hotspot-web').read_only, true);
      assert.equal(portalConfig.services.gateway.environment.PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH, 'false');
      assert.equal(portalConfig.services.gateway.environment.PASOFI_HOTSPOT_ONESA_SITES, 'false');
      for (const limit of ['mem_limit', 'sysctls']) config.services.gateway[limit] = portalConfig.services.gateway[limit];
      config.services.gateway.environment.PASOFI_HOTSPOT_PORTAL = 'true';
      config.services.gateway.environment.PASOFI_HOTSPOT_PUBLIC_HOST = portalConfig.services.gateway.environment.PASOFI_HOTSPOT_PUBLIC_HOST;
      config.services.gateway.volumes.push(
        { type: 'bind', source: join(here, 'gateway/hotspot-portal.conf'), target: '/opt/pasofi/hotspot-portal.conf', read_only: true },
        { type: 'bind', source: portalAssets, target: '/opt/pasofi/hotspot-web', read_only: true },
        ...['onesa-app.conf.template', 'onesa-site.conf.template'].map(name => ({ type: 'bind', source: join(here, 'gateway', name), target: `/opt/pasofi/${name}`, read_only: true })),
        { type: 'bind', source: onesaSites, target: '/run/secrets/onesa-sites', read_only: true },
      );
      // Nothing here may reach a real site: this address never answers a name lookup.
      config.services.gateway.dns = ['192.0.2.1'];
      // The whole portal must behave the same with the sign-in pass-through in front of it and
      // with the Onesa sites next to it. New containers give each round its own request limits.
      for (const [passthrough, sites] of [['false', 'false'], ['true', 'false'], ['true', 'true'], ['true', 'direct']]) {
        const on = sites !== 'false';
        for (const service of ['identity', 'prepaid-access']) config.services[service].environment.PUBLIC_ORIGIN_ALIASES = on ? onesaAliases : '["https://api.pamofi.test"]';
        Object.assign(config.services.gateway.environment, { PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: passthrough, PASOFI_HOTSPOT_ONESA_SITES: String(on) });
        await writeFile(rendered, JSON.stringify(config), { mode: 0o600 });
        await compose(['up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '120', 'identity', 'prepaid-access', 'gateway'], { timeout: 150000 });
        const portalAddress = (await compose(['port', 'gateway', '443'])).stdout.trim();
        const portalResult = await run(process.execPath, [join(here, 'lab-hotspot-portal.mjs'), portalAddress.split(':')[1], secrets, ...(sites === 'direct' ? ['onesa-sites'] : [])], { timeout: 60000 });
        console.log(`Sign-in pass-through ${passthrough}, Onesa sites ${on}: ${portalResult.stdout.trim()}`);
        if (on) assert.doesNotMatch((await compose(['logs', '--no-color', 'gateway'])).stdout, /Onesa sites group/);
      }
      // Local stand-ins only; the real sign-in hosts are never contacted here.
      await run(process.execPath, ['--test', join(here, 'signin-passthrough.test.mjs')], { env: { ...dockerEnvironment, PASOFI_TEST_OFFLINE: '1' }, timeout: 300000 });
      console.log('Sign-in pass-through and app downloads passed with local stand-ins: fixed names only, own certificates, limits, loop and DNS failure.');
      await run(process.execPath, ['--test', join(here, 'onesa-sites.test.mjs')], { env: { ...dockerEnvironment, PASOFI_TEST_OFFLINE: '1' }, timeout: 600000 });
      console.log('Onesa sites passed with local stand-ins: fixed names only, direct API, own certificates, limits, uploads, loop and outage.');
    }
    const internalScript = await readFile(join(here, 'lab-internal.mjs'), 'utf8');
    for (const service of serviceNames) { const result = await compose(['exec', '-T', service, 'node', '--input-type=module'], { input: internalScript, timeout: 30000 }); console.log(result.stdout.trim()); }
    if (!vercel) {
      const diagnostics = await run(process.execPath, [join(backend, 'infra/operations/check.mjs'), '--queues'], { env: { ...dockerEnvironment, PAMOFI_OPERATIONS_COMPOSE_FILE: rendered, PAMOFI_OPERATIONS_PROJECT: project, PAMOFI_MONITOR_ORIGIN: 'https://' + httpsAddress, NODE_EXTRA_CA_CERTS: join(secrets, 'internal_ca') }, timeout: 60000 });
      const report = JSON.parse(diagnostics.stdout); assert.equal(report.ok, true); assert.equal(report.publicHttps, true); assert.deepEqual(report.problems, []);
      console.log('Read-only operator check passed with verified HTTPS and three service runtime aggregate queries.');
    }
    console.log('Production lab: starting only the genuine private RADIUS authority with no registered NAS.');
    await compose(['--profile', 'radius-qualified', 'up', '-d', '--no-deps', '--wait', '--wait-timeout', '45', 'radius-api'], { timeout: 60000 });
    const authorityId = (await compose(['--profile', 'radius-qualified', 'ps', '-q', 'radius-api'])).stdout.trim();
    const authorityState = JSON.parse((await docker(['inspect', authorityId])).stdout)[0];
    assert.equal(authorityState.State.Health.Status, 'healthy');
    assert.equal(authorityState.Config.Image, env.PAMOFI_NETWORK_IMAGE);
    assert.equal(Object.keys(authorityState.HostConfig.PortBindings || {}).length, 0);
    const authorityUid = Number((await compose(['exec', '-T', 'radius-api', 'node', '-p', 'process.getuid()'])).stdout.trim());
    assert.ok(Number.isInteger(authorityUid) && authorityUid > 0);
    const authorityScript = await readFile(join(here, 'lab-radius-authority.mjs'), 'utf8');
    const authorityResult = await compose(['--profile', 'authority-probe', 'run', '--rm', '-T', '--no-deps', 'radius-authority-probe'], { input: authorityScript, timeout: 30000 });
    console.log(authorityResult.stdout.trim());
    const unqualified = await compose(['--profile', 'radius-qualified', 'run', '--rm', '-T', '--no-deps', '-e', 'PAMOFI_RADIUS_QUALIFIED=false', 'radius-api'], { timeout: 15000, failureAllowed: true });
    assert.notEqual(unqualified.status, 0);
    assert.match(unqualified.stdout + unqualified.stderr, /Production RADIUS authority refused startup/);
    const unchanged = await compose(['exec', '-T', 'postgres', 'psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'pamofi_bootstrap', '-d', 'pamofi_network', '-c', 'SELECT count(*) FROM radius_nas; SELECT count(*) FROM radius_credentials']);
    assert.equal(unchanged.stdout.trim(), '0\n0');
    const noGrants = await compose(['exec', '-T', 'postgres', 'psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'pamofi_bootstrap', '-d', 'pamofi_prepaid_access', '-c', 'SELECT count(*) FROM access_grants']);
    assert.equal(noGrants.stdout.trim(), '0');
    await compose(['--profile', 'radius-qualified', 'stop', 'radius-api'], { timeout: 30000 });
    await compose(['--profile', 'radius-qualified', 'rm', '-f', 'radius-api'], { timeout: 15000 });
    // Prove the declared external volume survives even an explicit down -v.
    await compose(['down', '--volumes', '--remove-orphans'], { timeout: 90000 });
    assert.equal((await docker(['volume', 'inspect', '--format', '{{ index .Labels "com.pamofi.production-lab" }}', volume])).stdout.trim(), id);
    await compose(['up', '-d', '--wait', '--wait-timeout', '90', 'postgres'], { timeout: 120000 });
    const count = await compose(['exec', '-T', 'postgres', 'psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'pamofi_bootstrap', '-d', 'pamofi_identity', '-c', 'SELECT count(*) FROM staff_bootstrap_guard']); assert.equal(count.stdout.trim(), '1');
    console.log((vercel ? 'Vercel/Oracle' : 'Production') + ' Compose/TLS lab passed: overlays render, real HTTPS/MFA/handoff/private authorization, readable non-root secret mounts, no published internal services, external database survives down -v.');
  } catch (error) {
    if (rendered) {
      // Only bounded service state and gateway stderr, never environment,
      // nginx -T, generated configuration, or application request logs.
      const states = await compose(['ps', '-a', '--format', 'json'], { timeout: 10000, failureAllowed: true });
      if (states.status === 0) {
        try {
          const raw = states.stdout.trim(), values = raw.startsWith('[') ? JSON.parse(raw) : raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
          console.error('Production lab service state: ' + JSON.stringify(values.map(value => ({ service: value.Service, state: value.State, health: value.Health || null }))));
        } catch { console.error('Production lab service state was unavailable.'); }
      }
      const logs = await compose(['logs', '--tail', '16', 'gateway', 'radius-api'], { timeout: 10000, failureAllowed: true });
      let diagnostic = logs.stdout + logs.stderr;
      if (vercel) {
        try { const token = (await readFile(join(secrets, 'vercel_proxy_token'), 'utf8')).trim(); if (/^[a-f0-9]{64}$/.test(token)) diagnostic = diagnostic.replaceAll(token, '[redacted]'); else diagnostic = 'Gateway diagnostics withheld: token redaction unavailable.'; }
        catch { diagnostic = 'Gateway diagnostics withheld: token redaction unavailable.'; }
      }
      if (diagnostic.trim()) console.error(diagnostic.slice(-5000));
    }
    throw error;
  } finally {
    cleaning = true;
    if (rendered) await compose(['--profile', '*', 'down', '--volumes', '--remove-orphans'], { timeout: 90000, failureAllowed: true });
    const backupLabel = await docker(['container', 'inspect', '--format', '{{ index .Config.Labels "com.pamofi.production-lab" }}', backupContainer], { failureAllowed: true });
    if (backupLabel.status === 0 && backupLabel.stdout.trim() === id) await docker(['container', 'rm', '-f', backupContainer], { failureAllowed: true });
    if (volumeCreated) {
      const label = await docker(['volume', 'inspect', '--format', '{{ index .Labels "com.pamofi.production-lab" }}', volume], { failureAllowed: true });
      if (label.status === 0 && label.stdout.trim() === id) await docker(['volume', 'rm', volume], { failureAllowed: true });
    }
    for (const image of images) await docker(['image', 'rm', image], { failureAllowed: true });
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Production lab failed.'); process.exitCode = 1; });
