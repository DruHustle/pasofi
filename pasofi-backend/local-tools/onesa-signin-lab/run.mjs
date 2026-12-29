#!/usr/bin/env node
// Onesa sign-in lab: real browser sign-up, sign-in, renewal, account deletion
// and staff entry through the real identity service, configured as production
// is, against a local fake of the managed Onesa issuer.
//
// Onesa has one Auth0 tenant (production), so these journeys cannot be run
// against a separate development tenant. This lab gives them a repeatable,
// account-free home instead. It starts, all on loopback and all disposable:
//   - a PostgreSQL container for the identity database (or uses
//     PAMOFI_TEST_IDENTITY_DATABASE_URL with PAMOFI_TEST_CONFIRM_ISOLATED=1),
//   - a throwaway certificate authority and a localhost certificate,
//   - the fake issuer (fake-onesa.mjs) over HTTPS, which also answers as the
//     tenant's Management API at lab-tenant.auth0.com,
//   - the identity service in managed Onesa mode with PasoFi's own customer
//     login, 30-day renewed customer sessions, direct sign-up and in-app
//     account deletion (lab-dns.mjs resolves the lab tenant name to loopback),
//   - the web app on Vite over HTTPS,
// then runs staff-device.mjs and pasofi-frontend/web/tests/onesa-signin.lab.ts.
//
// Usage: node pasofi-backend/local-tools/onesa-signin-lab/run.mjs [--open | --staff-device]
//   --open          keep everything running for manual testing (Ctrl-C stops it).
//   --staff-device  run only the staff journey with the device check.
// Anything else goes to Playwright, for example -g "signs out", and leaves the staff journey out.
// Requires Docker (unless a database URL is given), OpenSSL, Node 22+, and the
// identity-service and web dependencies (npm ci in each).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { startFakeOnesa, personas } from './fake-onesa.mjs';
import { staffDeviceJourney } from './staff-device.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const backend = resolve(here, '../..'), identityDir = join(backend, 'services/identity-service');
const web = resolve(backend, '../pasofi-frontend/web');
const keepOpen = process.argv.includes('--open'), deviceOnly = process.argv.includes('--staff-device');
const work = mkdtempSync(join(tmpdir(), 'pasofi-onesa-lab-'));
const children = [];
let container = null;

const log = message => console.log(`[onesa-lab] ${message}`);
function freePort() {
  return new Promise((done, fail) => {
    const server = createServer().once('error', fail).listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)); });
  });
}
function start(label, command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const lines = [];
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { lines.push(String(chunk)); if (lines.length > 200) lines.shift(); });
  child.on('exit', code => { if (!stopping) { console.error(`[onesa-lab] ${label} exited (${code})\n${lines.join('').slice(-4000)}`); void stop(1); } });
  children.push(child);
  return child;
}
async function waitFor(label, check, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try { if (await check()) return; } catch { /* not ready */ }
    if (Date.now() > deadline) throw Error(`${label} did not become ready`);
    await new Promise(r => setTimeout(r, 300));
  }
}
function httpsOk(url, ca) {
  return new Promise(done => {
    https.get(url, { ca }, response => { response.resume(); done(response.statusCode === 200); }).on('error', () => done(false));
  });
}
let stopping = false;
async function stop(code) {
  if (stopping) return; stopping = true;
  for (const child of children) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } }
  if (container) { try { execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* best effort */ } }
  await fake?.close().catch(() => {});
  rmSync(work, { recursive: true, force: true });
  process.exit(code);
}
process.on('SIGINT', () => void stop(130));
process.on('SIGTERM', () => void stop(143));

// 1. Database.
async function database() {
  const given = process.env.PAMOFI_TEST_IDENTITY_DATABASE_URL;
  if (given) {
    const url = new URL(given);
    if (process.env.PAMOFI_TEST_CONFIRM_ISOLATED !== '1' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      throw Error('A given database must be loopback and confirmed disposable with PAMOFI_TEST_CONFIRM_ISOLATED=1');
    return given;
  }
  const password = randomBytes(18).toString('hex');
  container = execFileSync('docker', ['run', '--rm', '--detach', '--label', 'pasofi-onesa-lab=1', '--publish', '127.0.0.1::5432',
    '--env', 'POSTGRES_USER=pamofi_identity', '--env', `POSTGRES_PASSWORD=${password}`, '--env', 'POSTGRES_DB=pamofi_identity',
    'postgres:17.11-alpine3.23']).toString().trim();
  const port = execFileSync('docker', ['port', container, '5432/tcp']).toString().trim().split('\n')[0].split(':').pop();
  await waitFor('PostgreSQL', () => { execFileSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'pamofi_identity'], { stdio: 'ignore' }); return true; });
  return `postgresql://pamofi_identity:${password}@127.0.0.1:${port}/pamofi_identity`;
}

// 2. Certificates: a CA that only this run trusts, and a leaf for localhost and
// the lab tenant's Management API name.
const managementHost = 'lab-tenant.auth0.com';
function certificates() {
  const f = name => join(work, name), ssl = args => execFileSync('openssl', args, { stdio: 'ignore' });
  ssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=PasoFi Onesa lab CA', '-keyout', f('ca.key'), '-out', f('ca.pem')]);
  ssl(['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', f('host.key'), '-out', f('host.csr')]);
  writeFileSync(f('host.ext'), `subjectAltName=DNS:localhost,DNS:${managementHost},IP:127.0.0.1\nextendedKeyUsage=serverAuth\n`);
  ssl(['x509', '-req', '-in', f('host.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial', '-days', '1', '-extfile', f('host.ext'), '-out', f('host.pem')]);
  return { ca: f('ca.pem'), key: readFileSync(f('host.key')), cert: readFileSync(f('host.pem')), keyPath: f('host.key'), certPath: f('host.pem') };
}

let fake;
try {
  const tls = certificates();
  const [webPort, identityPort] = [await freePort(), await freePort()];
  const webOrigin = `https://localhost:${webPort}`;
  const clientId = 'pasofi_onesa_lab_' + randomBytes(8).toString('hex'), clientSecret = randomBytes(48).toString('hex');
  const customer = { clientId: 'pasofi_customer_lab_' + randomBytes(8).toString('hex'), connection: 'pasofi-customers' };
  const audience = 'https://api.pasofi.lab.test', recordIssuer = 'https://portal.lab.test/api/v1/identity';
  fake = await startFakeOnesa({ key: tls.key, cert: tls.cert, clientId, clientSecret, audience, customer, managementHost,
    redirectUris: [webOrigin + '/onesa-callback.html'] });
  log(`fake Onesa issuer at ${fake.issuer}, Management API at ${fake.managementOrigin}`);

  const databaseUrl = await database();
  if (!existsSync(join(identityDir, 'node_modules'))) throw Error('Run npm ci in pasofi-backend/services/identity-service first');
  execFileSync('npm', ['run', 'build'], { cwd: identityDir, stdio: 'ignore' });
  execFileSync(process.execPath, ['migrate.mjs'], { cwd: identityDir, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'ignore' });

  // Staff that already have an approved PasoFi record bound to their Onesa user.
  const pgModule = join(identityDir, 'node_modules/pg/lib/index.js');
  const { default: pg } = await import(pgModule);
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const siteId = randomUUID();
  for (const [persona, role] of [['admin', 'admin'], ['agent', 'agent']]) {
    const staffId = randomUUID();
    await pool.query(`INSERT INTO staff_users(id,email,display_name,password_hash,status,role,site_ids) VALUES($1,$2,$3,'onesa-lab-managed-only','approved',$4,$5)`,
      [staffId, `${persona}@lab.pasofi.test`, personas[persona].label, role, role === 'admin' ? [] : [siteId]]);
    await pool.query('INSERT INTO staff_onesa_bindings(issuer,subject,staff_id) VALUES($1,$2,$3)', [recordIssuer, personas[persona].userId, staffId]);
  }
  await pool.end();

  const internalSecret = randomBytes(32).toString('hex');
  // Identity service, managed Onesa mode as production runs it, trusting only
  // this run's CA for the issuer and the Management API.
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: tls.ca, PASOFI_ONESA_LAB_LOOPBACK_HOST: managementHost };
  start('identity', process.execPath, ['--import', pathToFileURL(join(here, 'lab-dns.mjs')).href, 'dist/server.js'], { cwd: identityDir, env: { ...base,
    APP_ENV: 'demo', NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(identityPort), DATABASE_URL: databaseUrl,
    PUBLIC_ORIGIN: webOrigin, STAFF_MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), SESSION_CREATION_SECRET: randomBytes(32).toString('hex'),
    INTERNAL_IDENTITY_SECRET: internalSecret,
    PASOFI_ONESA_MODE: 'managed', PASOFI_ONESA_ISSUER: fake.issuer, PASOFI_ONESA_CLIENT_ID: clientId, PASOFI_ONESA_CLIENT_SECRET: clientSecret,
    PASOFI_ONESA_REDIRECT_URI: webOrigin + '/onesa-callback.html', PASOFI_ONESA_AUDIENCE: audience, PASOFI_ONESA_RECORD_ISSUER: recordIssuer,
    PASOFI_ONESA_PUBLIC_JWKS: JSON.stringify(fake.jwks),
    PASOFI_ONESA_CUSTOMER_CLIENT_ID: customer.clientId, PASOFI_ONESA_CUSTOMER_CONNECTION: customer.connection,
    PASOFI_ONESA_SESSION_RENEWAL: 'true', PASOFI_ONESA_CUSTOMER_SESSION_DAYS: '30', PASOFI_ONESA_DIRECT_SIGNUP: 'true',
    PASOFI_ONESA_MANAGEMENT_ORIGIN: fake.managementOrigin } });
  await waitFor('identity service', async () => (await fetch(`http://127.0.0.1:${identityPort}/v1/onesa/availability`)).ok);

  // Web app over HTTPS, proxying identity routes to the service above.
  const viteScript = `const fs = await import('node:fs'); const { createServer } = await import('vite');
    const server = await createServer({ server: { host: 'localhost', port: ${webPort}, strictPort: true,
      https: { key: fs.readFileSync(${JSON.stringify(tls.keyPath)}), cert: fs.readFileSync(${JSON.stringify(tls.certPath)}) } } });
    await server.listen();`;
  start('web', process.execPath, ['--input-type=module', '-e', viteScript], { cwd: web, env: { ...process.env,
    PAMOFI_IDENTITY_URL: `http://127.0.0.1:${identityPort}` } });
  await waitFor('web app', () => httpsOk(webOrigin + '/api/onesa/availability', readFileSync(tls.ca)));
  log(`web app at ${webOrigin}`);

  if (keepOpen) {
    log(`ready. Open the web app (accept the lab certificate) and sign in; verification mail is at ${fake.issuer}lab/mailbox?to=<email>. Ctrl-C stops everything.`);
    await new Promise(() => {});
  }
  if (deviceOnly || process.argv.length === 2) {
    await staffDeviceJourney({ web, identityDir, webOrigin, identityUrl: `http://127.0.0.1:${identityPort}`, databaseUrl, internalSecret, siteId });
    log('an agent opened a shift with the device check only');
    if (deviceOnly) await stop(0);
  }
  const result = spawn('npx', ['--no-install', 'playwright', 'test', '-c', 'playwright.onesa-lab.config.ts', ...process.argv.slice(2).filter(a => a !== '--open')],
    { cwd: web, stdio: 'inherit', env: { ...process.env, PAMOFI_BASE_URL: webOrigin, PAMOFI_ONESA_LAB_ISSUER: fake.issuer,
      PAMOFI_ONESA_LAB_DATABASE_URL: databaseUrl, PAMOFI_ONESA_LAB_PG: pgModule } });
  const code = await new Promise(r => result.on('exit', r));
  const count = type => fake.events.filter(e => e.type === type && e.ok !== false).length;
  log(`issuer saw ${count('token')} sign-ins, ${count('signup')} sign-ups, ${count('refresh')} refreshes, ${fake.events.filter(e => e.type === 'management' && e.method === 'DELETE').length} deletions`);
  await stop(code ?? 1);
} catch (error) {
  console.error(`[onesa-lab] ${error.message}`);
  await stop(1);
}
