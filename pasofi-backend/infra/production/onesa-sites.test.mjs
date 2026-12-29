// Runs the real gateway container from the reviewed Compose files with generated secrets
// and checks the Onesa sites that it answers itself for phones without a bundle. Vercel,
// Cloudflare and the PasoFi services are local stand-ins that cannot reach the Internet.
// The stand-in answers for every Host, as Vercel does, so a leak to another site would be
// seen. Only the last test makes one request to each of three real sites (to every site
// with PASOFI_TEST_ALL_SITES=1); set PASOFI_TEST_OFFLINE=1 to leave it out.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { onesaAppSite as app, onesaOtherSites as others, signinPassthroughNames as passed } from './vercel-config.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const skip = spawnSync('docker', ['compose', 'version', '--short']).status !== 0 && process.env.CI !== 'true';
const image = 'nginx:1.30.6-alpine3.24';
const project = `pasofi-sites-test-${randomBytes(4).toString('hex')}`;
const apiHost = 'api.pasofi.test', hotspotHost = 'hotspot.pasofi.test', foreign = 'nextjs.org';
const sites = [app, ...others], vercelTarget = 'cname.vercel-dns.com';
const token = randomBytes(32).toString('hex'), megabyte = 1024 * 1024;
const own = ['-H', `Origin: https://${app}`], native = ['-H', 'X-PasoFi-Native-Customer: 1'];
const gateways = ['on', 'direct', 'looping', 'nofolder', 'noapp', 'noothers', 'expiring'];
let directory, composeFile, ca, clientAddress, expires;
const ports = {};

const environment = { PATH: process.env.PATH, HOME: process.env.HOME, COMPOSE_DISABLE_ENV_FILE: '1' };
for (const name of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG']) if (process.env[name]) environment[name] = process.env[name];
const at = (...parts) => join(directory, ...parts);
const read = file => readFile(join(here, file), 'utf8');

async function run(command, args, { env = environment, timeout = 60000, failureAllowed = false } = {}) {
  const child = spawn(command, args, { cwd: here, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = [], stderr = [];
  child.stdout.on('data', part => stdout.push(part));
  child.stderr.on('data', part => stderr.push(part));
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  const [status] = await once(child, 'close');
  clearTimeout(timer);
  const result = { status, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
  if (!failureAllowed) assert.equal(status, 0, `${command} ${args.slice(0, 6).join(' ')} failed: ${result.stderr.slice(-1500)}`);
  return result;
}
const compose = (args, options) => run('docker', ['compose', '-p', project, '-f', composeFile, ...args], options);
const shell = async (service, script, options) => (await compose(['exec', '-T', service, 'sh', '-c', script], options)).stdout;
const portOf = async service => Number((await compose(['port', service, '443'])).stdout.trim().split(':')[1]);
/** curl in the client container, so the gateway sees one known client address. */
const curl = async (service, url, args = [], options) =>
  compose(['exec', '-T', 'client', 'curl', '-sS', '--max-time', '20', '--cacert', '/lab/ca.crt', '--connect-to', `::${service}:`, ...args, url], options);
const text = async (service, url, args) => (await curl(service, url, args)).stdout;
const status = async (service, url, args = []) => Number(await text(service, url, ['-o', '/dev/null', '-w', '%{http_code}', ...args]));
/** The stand-in web service answers with what it received. */
const api = async (service, path, args) => JSON.parse(await text(service, `https://${app}${path}`, args));

/** One TLS connection from this computer that sends exactly these bytes. */
function raw(port, servername, request, wait = 4000) {
  return new Promise((resolve, reject) => {
    let answer = '';
    const socket = tls.connect({ host: '127.0.0.1', port, servername, ca, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] }, () => {
      const certificate = socket.getPeerX509Certificate();
      const end = () => { clearTimeout(timer); socket.destroy(); resolve({ certificate, answer, statuses: [...answer.matchAll(/HTTP\/1\.1 (\d{3})/g)].map(match => Number(match[1])) }); };
      const timer = setTimeout(end, wait);
      socket.on('data', part => { answer += part; }); socket.on('close', end); socket.write(request);
    });
    socket.on('error', reject);
  });
}
const get = (host, path = '/', more = '') => `GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${more}Connection: close\r\n\r\n`;
async function until(condition, message, timeout = 20000) {
  for (const end = Date.now() + timeout; !await condition();) {
    if (Date.now() > end) assert.fail(message);
    await delay(200);
  }
}
/** The hotspot page and the API must work whatever happens to the Onesa sites. */
async function assertPasofi(service) {
  assert.match(await text(service, `https://${hotspotHost}/connect`, ['-D', '-']), /^HTTP\/2 200[\s\S]*<title>Portal/, service);
  assert.equal(await status(service, `https://${hotspotHost}/portal-api/session`), 200, service);
  assert.equal(await status(service, `https://${apiHost}/health/live`), 200, service);
}

/** Certificates with chosen names and dates from the disposable authority. */
async function issue(name, hosts, { from = new Date(Date.now() - 86400000), to = new Date(Date.now() + 172800000) } = {}) {
  const time = date => date.toISOString().replace(/[-:T]/g, '').replace(/\.\d+Z$/, 'Z');
  await writeFile(at('request.ext'), `subjectAltName=${hosts.map(host => `DNS:${host}`).join(',')}\n`);
  await run('openssl', ['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', at(`${name}.key`), '-out', at('request.csr'), '-subj', `/CN=${hosts[0]}`]);
  await run('openssl', ['ca', '-batch', '-notext', '-config', at('ca.conf'), '-in', at('request.csr'), '-out', at(`${name}.crt`),
    '-startdate', time(from), '-enddate', time(to), '-extfile', at('request.ext')]);
  await chmod(at(`${name}.key`), 0o444); await chmod(at(`${name}.crt`), 0o444);
}
async function group(folder, files) {
  await mkdir(at(folder));
  for (const [target, source] of Object.entries(files)) { await cp(at(source), at(folder, target)); await chmod(at(folder, target), 0o444); }
}

before(async () => {
  if (skip) return;
  directory = await realpath(await mkdtemp(join(tmpdir(), `${project}-`)));
  for (const name of ['secrets', 'web', 'web/assets', 'downloads', 'lab', 'issued']) await mkdir(at(name));
  await chmod(at('secrets'), 0o700);
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', at('ca.key'), '-out', at('lab/ca.crt'), '-days', '3', '-subj', '/CN=Disposable Onesa sites test CA']);
  ca = await readFile(at('lab/ca.crt'));
  await writeFile(at('issued/index.txt'), ''); await writeFile(at('issued/serial'), '1000\n');
  await writeFile(at('ca.conf'), `[ca]\ndefault_ca=lab\n[lab]\ndatabase=${at('issued/index.txt')}\nserial=${at('issued/serial')}\nnew_certs_dir=${at('issued')}
certificate=${at('lab/ca.crt')}\nprivate_key=${at('ca.key')}\ndefault_md=sha256\npolicy=names\nunique_subject=no\n[names]\ncommonName=supplied\n`);
  await issue('public', [apiHost, hotspotHost]);
  // The stand-in has a certificate for every site, as the real providers do, and for others.
  await issue('upstream', [...sites, ...passed, foreign, 'example.com']);
  await issue('app', [app]); await issue('others', others);
  await cp(at('public.crt'), at('secrets/public_tls_cert')); await cp(at('public.key'), at('secrets/public_tls_key'));
  await cp(at('upstream.crt'), at('lab/upstream.crt')); await cp(at('upstream.key'), at('lab/upstream.key'));
  await cp(at('public.crt'), at('lab/stranger.crt')); await cp(at('public.key'), at('lab/stranger.key'));
  const good = { 'app.crt': 'app.crt', 'app.key': 'app.key', 'others.crt': 'others.crt', 'others.key': 'others.key' };
  await group('sites', good);
  await group('noapp', { ...good, 'app.key': 'others.key' });
  await writeFile(at('damaged.crt'), 'not a certificate\n');
  await group('noothers', { ...good, 'others.crt': 'damaged.crt' });
  await writeFile(at('fixed-token'), 'a'.repeat(64) + '\n');
  await writeFile(at('secrets/vercel_proxy_token'), token + '\n', { mode: 0o400 });
  await writeFile(at('web/index.html'), '<title>Portal</title><script type="module" src="/assets/app-1a2b.js"></script>');
  await writeFile(at('web/hotspot-build.json'), '{"apiPrefix":"/portal-api"}\n');
  await writeFile(at('downloads/pasofi-8.0.0.apk'), randomBytes(16 * megabyte));
  await writeFile(at('lab/large.bin'), randomBytes(16 * megabyte));
  await writeFile(at('lab/web.conf'), `server { listen 80; default_type application/json; client_max_body_size 1m;
    add_header Cache-Control "public, max-age=60" always; add_header Content-Security-Policy "default-src 'self'" always; add_header X-Content-Type-Options nosniff always;
    location = /api/capabilities { return 200 '{"demo":false,"networkAccess":true,"mobileCookies":false,"invoices":true}'; }
    location = /api/large { root /lab; try_files /large.bin =404; }
    location / { add_header Set-Cookie "__Host-pamofi_session=x; Path=/; Secure; HttpOnly; SameSite=Lax" always;
      return 200 '{"uri":"$request_uri","method":"$request_method","host":"$host","for":"$http_x_forwarded_for","real":"$http_x_real_ip","proto":"$http_x_forwarded_proto","forwardedHost":"$http_x_forwarded_host","token":"$http_x_pamofi_proxy_token","client":"$http_x_pamofi_client_ip","authorization":"$http_authorization","cookie":"$http_cookie","origin":"$http_origin","native":"$http_x_pasofi_native_customer"}'; } }`);
  await writeFile(at('lab/upstream.conf'), `log_format seen 'seen|$ssl_server_name|$host|'; access_log /dev/stdout seen;
    server { listen 443 ssl; http2 on; ssl_certificate /lab/upstream.crt; ssl_certificate_key /lab/upstream.key; client_max_body_size 100m; default_type text/plain;
    large_client_header_buffers 4 32k;
    location = /large.bin { root /lab; }
    location = /slow.bin { alias /lab/large.bin; limit_rate 256k; }
    location = /upload { proxy_pass http://127.0.0.1:81; }
    location = /away { return 302 https://${foreign}/; }
    location = /accel { add_header X-Accel-Redirect /health/live; return 200 "upstream accel"; }
    location = /cookie { add_header Set-Cookie "sid=1; Secure; Path=/"; add_header Alt-Svc 'h3=":443"'; return 200 "upstream cookie"; }
    location / { return 200 "upstream name=$ssl_server_name host=$host uri=$request_uri method=$request_method cookie=$http_cookie authorization=$http_authorization for=$http_x_forwarded_for real=$http_x_real_ip vercel=$http_x_vercel_forwarded_for token=$http_x_pamofi_proxy_token upgrade=$http_upgrade accept=$http_accept_encoding"; } }
    server { listen 127.0.0.1:81; client_max_body_size 100m; return 200 "upstream received $content_length"; }`);
  // A public address that leads back to the gateway through another machine.
  await writeFile(at('lab/relay.conf'), `events { worker_connections 2048; } stream { resolver 127.0.0.11; log_format hop 'hop'; access_log /dev/stdout hop;
    server { listen 443; set $back looping; proxy_pass $back:443; } }`);
  // Another machine in the private network, with a certificate of its own.
  await writeFile(at('lab/stranger.conf'), `log_format seen 'stranger'; server { listen 443 ssl; ssl_certificate /lab/stranger.crt; ssl_certificate_key /lab/stranger.key; access_log /dev/stdout seen; return 200 "stranger"; }`);

  const env = {
    ...environment, PAMOFI_PUBLIC_HOST: apiHost, PAMOFI_PUBLIC_ORIGIN: 'https://pasofi.test', PAMOFI_SECRETS_DIR: at('secrets'),
    PAMOFI_SERVICES_SUBNET: '10.246.0.0/24', PAMOFI_DATABASE_VOLUME: 'sites-test-not-created', PAMOFI_COMMERCE_ENABLED: 'false',
    PAMOFI_AGENT_COMMISSION_BPS: '0', VOUCHER_DELIVERY_ACTIVE_KEY_ID: 'synthetic', RADIUS_CREDENTIAL_KEY_VERSION: '1',
    PASOFI_HOTSPOT_PUBLIC_HOST: hotspotHost, PASOFI_HOTSPOT_WEB_DIR: at('web'), PASOFI_APP_DOWNLOADS_DIR: at('downloads'),
  };
  for (const service of ['IDENTITY', 'PREPAID', 'NETWORK', 'NOTIFICATION', 'ASSISTANT', 'WEB']) env[`PAMOFI_${service}_IMAGE`] = 'example.invalid/synthetic:never-pulled';
  const render = async changes => JSON.parse((await run('docker', ['compose', '-p', project, '-f', 'compose.yaml', '-f', 'vercel.compose.yaml',
    '-f', 'hotspot-portal.compose.yaml', 'config', '--format', 'json'], { env: { ...env, ...changes } })).stdout);
  const off = await render({}), on = await render({ PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: 'true', PASOFI_HOTSPOT_ONESA_SITES: 'true', PASOFI_ONESA_SITES_TLS_DIR: at('sites') });
  assert.equal(off.services.gateway.environment.PASOFI_HOTSPOT_ONESA_SITES, 'false');
  assert.equal(on.services.gateway.environment.PASOFI_HOTSPOT_ONESA_SITES, 'true');
  assert.equal(on.services.gateway.image, image);
  const folder = on.services.gateway.volumes.find(item => item.target === '/run/secrets/onesa-sites');
  assert.deepEqual([folder.source, folder.read_only], [at('sites'), true]);
  // 192.0.2.1 never answers, so these containers resolve only each other. The disposable
  // authority replaces the public ones, so the gateway checks the stand-ins like real hosts.
  const gateway = ({ source, environment: changes, networks = { lab: {} }, real = false } = {}) => ({ ...on.services.gateway, depends_on: undefined, restart: 'no', networks,
    environment: { ...on.services.gateway.environment, ...changes }, ...(real ? {} : { dns: ['192.0.2.1'] }),
    ports: [{ target: 443, host_ip: '127.0.0.1', protocol: 'tcp' }],
    volumes: [...on.services.gateway.volumes.map(item => item === folder && source ? { ...item, source } : item),
      ...(real ? [] : [{ type: 'bind', source: at('lab/ca.crt'), target: '/etc/ssl/certs/ca-certificates.crt', read_only: true }])] });
  const helper = (networks, conf, target = '/etc/nginx/conf.d/default.conf') => ({ image, networks, init: true, stop_grace_period: '1s',
    volumes: [{ type: 'bind', source: at('lab'), target: '/lab', read_only: true },
      ...(conf ? [{ type: 'bind', source: at('lab', conf), target, read_only: true }] : [])] });
  // Three sites, so three client addresses for the limits of one address.
  const client = networks => ({ ...helper(networks), entrypoint: ['sleep', '900'], command: [] });
  const services = {
    on: gateway(), direct: gateway({ environment: { PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: 'false' } }), real: gateway({ real: true, networks: { outside: {} } }),
    looping: gateway({ networks: { loop: { aliases: [vercelTarget, 'onesa.eu'] } } }),
    nofolder: gateway({ source: '/dev/null' }), noapp: gateway({ source: at('noapp') }), noothers: gateway({ source: at('noothers') }), expiring: gateway({ source: at('expiring') }),
    web: helper({ lab: {}, loop: {} }, 'web.conf'),
    // All containers share the socket memory of one kernel. The real sites are elsewhere, so the
    // stand-in may not take a share that would make connections of the gateway fail.
    upstream: { ...helper({ lab: { aliases: [vercelTarget, ...others, ...passed, foreign, 'example.com'] } }, 'upstream.conf'), sysctls: { 'net.ipv4.tcp_wmem': '4096 16384 65536' } },
    relay: helper({ loop: { aliases: ['docs.onesa.eu'] } }, 'relay.conf', '/etc/nginx/nginx.conf'),
    stranger: helper({ loop: { aliases: ['portal.onesa.eu'] } }, 'stranger.conf'),
    client: client({ lab: {}, loop: {} }), second: client({ lab: {} }), third: client({ lab: {} }),
  };
  const secrets = Object.fromEntries(on.services.gateway.secrets.map(({ source }) => [source, on.secrets[source]]));
  composeFile = at('compose.json');
  await writeFile(composeFile, JSON.stringify({ name: project, services, secrets, networks: { lab: {}, loop: {}, outside: {} } }), { mode: 0o600 });
  expires = new Date(Math.ceil(Date.now() / 1000) * 1000 + 45000);
  await issue('expiring', [app], { to: expires });
  await group('expiring', { ...good, 'app.crt': 'expiring.crt', 'app.key': 'expiring.key' });
  // The stand-in for Vercel and Cloudflare starts later: the gateway must not need it.
  await compose(['up', '-d', '--wait', '--wait-timeout', '90', ...gateways, 'web', 'relay', 'stranger', 'client'], { timeout: 120000 });
  for (const service of ['on', 'direct', 'looping']) ports[service] = await portOf(service);
  clientAddress = (await shell('client', 'getent hosts client')).split(/\s/)[0];
  assert.match(clientAddress, /^[0-9.]+$/);
});
after(async () => {
  if (composeFile) await compose(['down', '--volumes', '--remove-orphans', '--timeout', '1'], { failureAllowed: true });
  if (directory) await rm(directory, { recursive: true, force: true });
});

/** A list of names from the start script. */
const list = (script, name) => new RegExp(`^${name}=(?:'([^']*)'|(\\S+))$`, 'm').exec(script).slice(1).find(Boolean).trim().split(/\s+/);

test('the names are fixed in the start script, match the preflight list and are never passed on raw', async () => {
  const script = await read('gateway/vercel-entrypoint.sh');
  const vercel = list(script, 'onesa_vercel'), cloudflare = list(script, 'onesa_cloudflare');
  assert.deepEqual(list(script, 'onesa_app'), [app]);
  assert.deepEqual([...vercel, ...cloudflare].sort(), [...others].sort());
  assert.deepEqual(vercel, ['mobile', 'farmer', 'factory', 'drone', 'robot', 'logistics', 'platform', 'security'].map(name => `${name}.onesa.eu`));
  assert.equal(new Set([...sites, ...passed]).size, sites.length + passed.length);
  // Internal pages, staging names, wildcards and the name that hides every Cloudflare site stay out.
  for (const name of sites) assert.match(name, /^(?!portainer|it-infrastructure|security-collector|staging|.*-staging)(?:[a-z-]+\.)?(?:mobile\.)?onesa\.eu$/);
  const map = /map \$ssl_preread_server_name \$pasofi_signin_host \{\n([\s\S]*?)\n {2}\}/.exec(script)[1];
  assert.deepEqual(map.split('\n').map(line => line.trim().split(' ')[0]), ['default', ...passed]);
});

test('no upstream name, Host or TLS name comes from the request', async () => {
  for (const [file, name] of [['gateway/onesa-app.conf.template', app], ['gateway/onesa-site.conf.template', '__SITE__']]) {
    const config = (await read(file)).replace(/^\s*#.*$/gm, '');
    const values = directive => [...config.matchAll(new RegExp(`^\\s*${directive}\\s+(.+);$`, 'gm'))].map(match => match[1]);
    // The private web service is a variable only so that nginx looks it up again after a restart.
    assert.deepEqual(new Set(values('proxy_pass')), new Set(name === app ? ['http://$web:80', 'https://onesa_app'] : ['https://onesa___KEY__']));
    assert.deepEqual(values('set'), name === app ? ['$web web'] : []);
    assert.deepEqual(values('server'), [`${name === app ? vercelTarget : '__UPSTREAM__'}:443 resolve max_fails=0`]);
    assert.deepEqual(new Set(values('proxy_set_header Host')), new Set([name]));
    assert.deepEqual(values('proxy_ssl_name'), [name]); assert.deepEqual(values('proxy_ssl_verify'), ['on']);
    assert.deepEqual(new Set(values('server_name')), new Set([name]));
    assert.doesNotMatch(config, /proxy_cache|\bresolver (?!127\.0\.0\.11)|listen \[|rewrite/);
  }
});

/** Runs the start script with a stand-in for nginx, so that only the rendering counts. */
async function rendered(changes, { script = 'gateway/vercel-entrypoint.sh', show = 'cat /tmp/pamofi-gateway/public.conf | sha256sum; cat /tmp/pamofi-gateway/nginx.conf | sha256sum' } = {}) {
  const variables = { PAMOFI_PUBLIC_HOST: apiHost, PASOFI_HOTSPOT_PUBLIC_HOST: hotspotHost, PASOFI_HOTSPOT_PORTAL: 'true', ...changes };
  const mounts = [[at('fixed-token'), '/run/secrets/vercel_proxy_token'], [at('app.crt'), '/run/secrets/public_tls_cert'], [at('app.key'), '/run/secrets/public_tls_key'],
    [at('web'), '/opt/pasofi/hotspot-web'], [join(here, 'gateway/vercel.conf.template'), '/etc/nginx/templates/default.conf.template'], [script.startsWith('/') ? script : join(here, script), '/start.sh'],
    ...['hotspot-portal.conf', 'onesa-app.conf.template', 'onesa-site.conf.template'].map(name => [join(here, 'gateway', name), `/opt/pasofi/${name}`])];
  return run('docker', ['run', '--rm', '--network', 'none', '--name', `${project}-render-${randomBytes(3).toString('hex')}`, ...Object.entries(variables).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    ...mounts.flatMap(([source, target]) => ['-v', `${source}:${target}:ro`]), '--entrypoint', 'sh', image, '-c',
    `mkdir /stub; printf '#!/bin/sh\\nexit 0\\n' > /stub/nginx; chmod +x /stub/nginx; PATH=/stub:$PATH sh /start.sh || exit 1; ${show}`], { failureAllowed: true });
}

test('switched off, the rendered configuration is byte for byte the one from before the switch existed', { skip }, async () => {
  // SHA-256 of public.conf and nginx.conf, rendered by the start script and template of commit
  // ddb7145a with the values above. After a wanted change of the ordinary gateway, render the
  // files again and replace the values; a change of the Onesa sites alone must not touch them.
  const before = {
    false: ['fbd56f1aa1b88b17e83d19ed2ec58752f3ddd66e62907c6cf95eda13c2a1147a', '3736972d8f36fdc1495fe8271038c8dd9ff35ec1bc453cd8cc02fcb514b8fa44'],
    true: ['12f3e12c51479613277179884bca336e84f237c5f4e1037d231495d2b1bda89f', '4ba3af233117d0ad83c44c543fbf669b5cc82afef4e51ce792fb87cf820e039e'],
  };
  for (const [passthrough, hashes] of Object.entries(before)) for (const off of [{}, { PASOFI_HOTSPOT_ONESA_SITES: 'false' }]) {
    const result = await rendered({ PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: passthrough, ...off });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n').map(line => line.split(' ')[0]), hashes, `pass-through ${passthrough}`);
  }
  const files = await rendered({}, { show: 'ls /tmp/pamofi-gateway' });
  assert.equal(files.stdout, 'nginx.conf\npublic.conf\n');
});

test('startup refuses an unclear switch and every unsafe list of names', { skip }, async () => {
  const on = { PASOFI_HOTSPOT_ONESA_SITES: 'true' };
  const good = await rendered(on, { show: 'ls /tmp/pamofi-gateway' });
  assert.equal(good.stdout, 'nginx.conf\nonesa-app.conf\nonesa-others.conf\npublic.conf\n', good.stderr);
  const refuse = async (what, changes, options) => {
    const refused = await rendered(changes, options);
    assert.equal(refused.status, 1, what); assert.match(refused.stderr, /gateway startup refused/, what);
  };
  await Promise.all([{ PASOFI_HOTSPOT_ONESA_SITES: 'yes' }, { PASOFI_HOTSPOT_ONESA_SITES: 'TRUE' }, { ...on, PASOFI_HOTSPOT_PORTAL: 'false' },
    { ...on, PASOFI_HOTSPOT_PUBLIC_HOST: 'farmer.onesa.eu' }, { ...on, PAMOFI_PUBLIC_HOST: app }].map(changes => refuse(JSON.stringify(changes), changes)));
  const script = await read('gateway/vercel-entrypoint.sh');
  await Promise.all(['farmer.onesa.eu', app, 'auth.onesa.eu', 'cdn.auth0.com', apiHost, hotspotHost, '*.onesa.eu', 'a.onesa.eu;x'].map(async (name, index) => {
    const changed = script.replace("onesa_cloudflare='onesa.eu ", `onesa_cloudflare='${name} onesa.eu `);
    assert.notEqual(changed, script);
    await writeFile(at(`changed-${index}.sh`), changed);
    await refuse(name, on, { script: at(`changed-${index}.sh`) });
  }));
});

test('PasoFi and its direct API work while neither Vercel nor Cloudflare can be reached', { skip }, async () => {
  for (const name of [app, 'farmer.onesa.eu', 'onesa.eu']) assert.equal(await status('on', `https://${name}/`), 502, name);
  await assertPasofi('on');
  assert.equal((await api('on', '/api/session')).uri, '/api/session');
});

test('a name that leads back to this gateway or into the private network fails and never loops', { skip }, async () => {
  const connections = async () => Number(await shell('looping', 'netstat -tn | grep -c ESTABLISHED || true'));
  // Directly, for a Vercel name, a Cloudflare name and the PasoFi pages: the returning request is refused.
  for (const name of ['farmer.onesa.eu', 'onesa.eu', app]) assert.equal(await status('looping', `https://${name}/`), 508, name);
  // Through another machine: one round, not one per free connection.
  assert.equal(await status('looping', 'https://docs.onesa.eu/'), 508);
  const hops = (await compose(['logs', '--no-log-prefix', 'relay'])).stdout.split('\n').filter(line => line === 'hop').length;
  assert.ok(hops <= 1, `${hops} rounds`);
  // Another machine has no trusted certificate for the name, so it never receives a request.
  assert.equal(await status('looping', 'https://portal.onesa.eu/', ['-H', 'Cookie: sid=secret']), 502);
  assert.equal((await compose(['logs', '--no-log-prefix', 'stranger'])).stdout.includes('stranger'), false);
  await assertPasofi('looping');
  assert.ok(await connections() < 30, 'a refused loop must leave few connections behind');
});

test('a group without a usable certificate is left out, and everything else starts', { skip }, async () => {
  const offline = async service => [...(await compose(['logs', '--no-log-prefix', service])).stdout.matchAll(/Onesa sites group '([a-z]+)' is OFF/g),
    ...(await compose(['logs', '--no-log-prefix', service])).stderr.matchAll(/Onesa sites group '([a-z]+)' is OFF/g)].map(match => match[1]);
  if (Date.now() < expires - 5000) assert.equal(await status('expiring', `https://${app}/api/session`), 200);
  for (const [service, off] of [['on', []], ['direct', []], ['nofolder', ['app', 'others']], ['noapp', ['app']], ['noothers', ['others']]]) {
    assert.deepEqual(await offline(service), off, service);
    await assertPasofi(service);
    // A site that is off shows the PasoFi certificate: an error on the phone, never a raw connection.
    const trusted = async name => (await curl(service, `https://${name}/health/live`, ['-o', '/dev/null'], { failureAllowed: true })).status === 0;
    assert.equal(await trusted(app), !off.includes('app'), `${service} app`);
    assert.equal(await trusted('docs.onesa.eu'), !off.includes('others'), `${service} others`);
    if (off.length) assert.equal(await status(service, `https://${off.includes('app') ? app : 'docs.onesa.eu'}/connect`, ['-k']), 421);
  }
});

test('the PasoFi API goes straight to the private service, for the website and for the app', { skip }, async () => {
  const at = path => `https://${app}${path}`, post = ['-X', 'POST'];
  // Capabilities: the website gets the service's own answer, the app the two extra words.
  assert.deepEqual(await api('on', '/api/capabilities'), { demo: false, networkAccess: true, mobileCookies: false, invoices: true });
  assert.deepEqual(await api('on', '/api/capabilities', [...native, ...own]), { demo: false, networkAccess: true, mobileCookies: true, nativeCustomerApiVersion: 1, invoices: true });
  assert.deepEqual(await api('on', '/api/capabilities', ['-H', 'Accept-Encoding: gzip']), await api('on', '/api/capabilities'));
  // Only this site's own pages and the marked app may change anything.
  for (const [expected, path, args] of [
    [200, '/api/session', []], [200, '/api/session', own], [200, '/api/ended-bundle', []], [200, '/api/ended-bundle', [...native, ...own]],
    [200, '/api/orders', [...post, ...own]], [200, '/api/orders', [...post, ...own, ...native]], [200, '/api/session', ['-X', 'DELETE', ...own]],
    [403, '/api/orders', post], [403, '/api/orders', [...post, '-H', `Origin: https://${hotspotHost}`]], [403, '/api/orders', [...post, '-H', 'Origin: null']],
    [403, '/api/orders', [...post, ...own, '-H', 'Origin: https://example.com']], [403, '/api/orders', [...post, '-H', `Origin: http://${app}`]],
    [403, '/api/orders', [...post, '-H', `Origin: https://${app}.example.com`]], [403, '/api/session', ['-X', 'DELETE']],
    [403, '/api/session', ['-H', 'Origin: https://example.com']], [403, '/api/ended-bundle', ['-H', 'Origin: https://example.com']],
    [403, '/api/session', native], [403, '/api/session', [...native, '-H', 'Origin: https://example.com']], [403, '/api/capabilities', native],
    [403, '/api/session', ['-H', 'X-PasoFi-Native-Customer: 2', ...own]],
    // The two printing protocols name no origin; nothing else may borrow their path.
    [200, '/api/print-worker/claim', post], [200, '/api/native/receipt-print/claim', post],
    [403, '/api/print-worker/../orders', [...post, '--path-as-is']], [403, '/api/print-worker/%2e%2e/orders', [...post, '--path-as-is']],
    [403, '/x/../api/orders', [...post, '--path-as-is']], [403, '/%61pi/orders', post], [403, '//api/orders', [...post, '--path-as-is']], [403, '/api/orders%0a', post],
    [405, '/connect', [...post, ...own]],
  ]) assert.equal(await status('on', at(path), args), expected, `${path} ${args.join(' ')}`);
  const forged = ['X-PamoFi-Client-IP: 203.0.113.9', 'X-Forwarded-For: 203.0.113.9', 'X-Real-IP: 203.0.113.9', 'X-Vercel-Forwarded-For: 203.0.113.9', 'X-Forwarded-Host: example.com',
    `X-PamoFi-Proxy-Token: ${token}`, 'Authorization: Bearer secret', 'Cookie: __Host-pamofi_session=mine'].flatMap(value => ['-H', value]);
  for (const service of ['on', 'direct']) assert.deepEqual(await api(service, '/api/ended-bundle?a=1', [...forged, ...own]), {
    uri: '/api/ended-bundle?a=1', method: 'GET', host: app, for: clientAddress, real: clientAddress, proto: 'https', forwardedHost: '', token: '', client: '', authorization: '',
    cookie: '__Host-pamofi_session=mine', origin: `https://${app}`, native: '' });
  assert.equal((await api('on', '/api/print-worker/claim', [...post, '-H', 'Authorization: Bearer printer'])).authorization, 'Bearer printer');
  // Every answer stays private, once per header, with the service's cookie.
  const headers = (await text('on', at('/api/session'), ['-D', '-', '-o', '/dev/null'])).toLowerCase();
  for (const line of ['cache-control: private, no-store, max-age=0', "content-security-policy: default-src 'none'; sandbox", 'x-content-type-options: nosniff', 'referrer-policy: no-referrer', 'strict-transport-security: max-age=63072000']) {
    assert.deepEqual(headers.split('\r\n').filter(value => value.startsWith(line.split(':')[0] + ':')), [line]);
  }
  assert.match(headers, /set-cookie: __host-pamofi_session=x; path=\/; secure; httponly; samesite=lax/);
  const upload = size => shell('client', `head -c ${size} /dev/zero | curl -sS -o /dev/null -w '%{http_code}' --cacert /lab/ca.crt --connect-to ::on: -H 'Origin: https://${app}' --data-binary @- https://${app}/api/orders`);
  assert.equal(await upload(32000), '200'); assert.equal(await upload(40000), '413');
});

test('each name shows only its own site, with constant names and without customer addresses', { skip }, async () => {
  await compose(['up', '-d', 'upstream'], { timeout: 60000 });
  // nginx asks for a missing name again by itself; no restart is needed after an outage.
  for (const service of ['on', 'direct']) for (const name of [app, 'onesa.eu', 'security-api.onesa.eu']) await until(async () => await status(service, `https://${name}/`) === 200, `${name} must come back by itself`, 60000);
  const headers = ['Cookie: sid=1', 'Authorization: Bearer mine', 'X-Forwarded-For: 203.0.113.9', 'X-Real-IP: 203.0.113.9', 'X-Vercel-Forwarded-For: 203.0.113.9', `X-PamoFi-Proxy-Token: ${token}`, 'Accept-Encoding: br'].flatMap(value => ['-H', value]);
  for (const service of ['on', 'direct']) {
    const lines = (await compose(['exec', '-T', 'client', 'curl', '-sS', '--max-time', '60', '--cacert', '/lab/ca.crt', '--connect-to', `::${service}:`, ...headers, '-w', ' http=%{http_version}\\n', ...sites.map(name => `https://${name}/page?a=1`)])).stdout.trim().split('\n');
    assert.deepEqual(lines, sites.map(name => `upstream name=${name} host=${name} uri=/page?a=1 method=GET ${name === app ? 'cookie= authorization=' : 'cookie=sid=1 authorization=Bearer mine'} for= real= vercel= token= upgrade= accept=br http=2`));
  }
  // The sign-in pages still go through untouched, with the real host's own certificate.
  const signin = await raw(ports.on, passed[0], get(passed[0]));
  assert.ok(signin.certificate.checkHost(passed[1])); assert.match(signin.answer, /upstream name=auth\.onesa\.eu/);
  for (const name of sites) {
    const { certificate } = await raw(ports.on, name, get(name, '/', 'Range: bytes=0-0\r\n'));
    // Never the stand-in's certificate, which a raw connection would show.
    assert.deepEqual([certificate.checkHost(name) !== undefined, certificate.checkHost(foreign), certificate.checkHost(name === app ? 'onesa.eu' : app), certificate.checkHost(passed[0])], [true, undefined, undefined, undefined], name);
  }
});

test('no request can reach a site that is not on the list', { skip }, async () => {
  const farmer = 'farmer.onesa.eu', upgrade = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n';
  const line = (request, host) => `${request} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`;
  const cases = [
    ['another Host', 421, app, get(foreign)], ['another Host on a product site', 421, farmer, get(foreign)], ['another Host with a dot', 421, app, get(`${foreign}.`)],
    ['absolute address of another site', 421, app, line(`GET https://${foreign}/`, app)], ['own address, another Host', 200, app, line(`GET https://${app}/p`, foreign)],
    ['path that looks like an address', 200, app, line(`GET //${foreign}/`, app)], ['at sign', 400, app, line(`GET @${foreign}/`, app)],
    ['two Hosts', 400, app, `GET / HTTP/1.1\r\nHost: ${app}\r\nHost: ${foreign}\r\n\r\n`], ['no Host', 400, app, 'GET / HTTP/1.1\r\n\r\n'], ['no Host, old protocol', 421, app, 'GET / HTTP/1.0\r\n\r\n'],
    ['CONNECT elsewhere', 405, farmer, line(`CONNECT ${foreign}:443`, `${foreign}:443`)], ['CONNECT to itself', 405, farmer, line(`CONNECT ${farmer}:443`, `${farmer}:443`)],
    ['TRACE', 405, farmer, line('TRACE /', farmer)], ['two lengths', 400, farmer, `POST / HTTP/1.1\r\nHost: ${farmer}\r\nContent-Length: 6\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n${get(foreign)}`],
    ['PasoFi pages on a product connection', 421, farmer, get(app)], ['PasoFi API on a product connection', 421, farmer, get(app, '/api/session')], ['a product on the PasoFi connection', 421, app, get(farmer)],
    ['hotspot page on the PasoFi connection', 421, app, get(hotspotHost, '/connect')], ['API host on the PasoFi connection', 421, app, get(apiHost, '/health/live')],
    ['PasoFi on the hotspot connection', 421, hotspotHost, get(app, '/api/session')], ['PasoFi without a name', 421, '', get(app)],
    ['another product on the same certificate', 200, farmer, get('drone.onesa.eu')], ['a gateway mark from outside', 508, farmer, get(farmer, '/', 'X-PasoFi-Gateway: 1\r\n')],
    ['WebSocket', 200, farmer, `GET /ws HTTP/1.1\r\nHost: ${farmer}\r\n${upgrade}\r\n`, 1500], ['forwarded host', 200, farmer, get(farmer, '/', `X-Forwarded-Host: ${foreign}\r\nX-Original-Host: ${foreign}\r\n`)],
  ];
  for (const [what, expected, servername, request, wait] of cases) {
    const result = await raw(ports.on, servername, request, wait);
    assert.equal(result.statuses[0], expected, `${what}: ${result.answer.slice(0, 200)}`);
    if (result.statuses[0] === 200) assert.match(result.answer, new RegExp(`upstream name=(${sites.join('|')}) host=\\1 [^\\n]*upgrade= `), what);
  }
  // A second request on an open connection is judged again.
  assert.deepEqual((await raw(ports.on, farmer, `GET / HTTP/1.1\r\nHost: ${farmer}\r\n\r\n${get(foreign)}`)).statuses, [200, 421]);
  // Another name in the TLS greeting gets the PasoFi page.
  for (const servername of [foreign, 'example.com', 'cloudflare-ech.com', `sub.${app}`, 'portainer.onesa.eu', `${app}.example.com`]) {
    const result = await raw(ports.on, servername, get(hotspotHost, '/connect'));
    assert.ok(result.certificate.checkHost(hotspotHost), servername); assert.match(result.answer, /<title>Portal/, servername);
  }
  // HTTP/2 carries the name in another field.
  const session = http2.connect(`https://${app}`, { createConnection: () => tls.connect({ host: '127.0.0.1', port: ports.on, servername: app, ca, ALPNProtocols: ['h2'] }) });
  session.on('error', () => {});
  const ask = headers => new Promise((resolve, reject) => { const stream = session.request({ ':path': '/', ...headers }); stream.on('response', answer => { resolve(answer[':status']); stream.close(); }); stream.on('error', reject); });
  await once(session, 'remoteSettings');
  assert.equal(await ask({ ':authority': app }), 200); assert.equal(await ask({ ':authority': foreign }), 421); assert.equal(await ask({ ':authority': app, host: foreign }), 400);
  session.close();
  // A redirect is left to the phone, whose router blocks the other site.
  const away = await text('on', `https://${farmer}/away`, ['-D', '-']);
  assert.match(away, new RegExp(`^HTTP/2 302[\\s\\S]*location: https://${foreign}/`, 'i')); assert.doesNotMatch(away, /upstream name/);
  assert.equal(await text('on', `https://${farmer}/accel`), 'upstream accel');
  const seen = (await compose(['logs', '--no-log-prefix', 'upstream'])).stdout;
  assert.match(seen, /seen\|farmer\.onesa\.eu\|farmer\.onesa\.eu\|/);
  assert.deepEqual(seen.split('\n').filter(line => line.startsWith('seen|') && line.includes(foreign)), [], 'no request may name another site');
});

test('answers and uploads flow through without being stored', { skip }, async () => {
  const farmer = 'farmer.onesa.eu';
  const cookies = await text('on', `https://${farmer}/cookie`, ['-D', '-']);
  assert.match(cookies, /set-cookie: sid=1/i); assert.doesNotMatch(cookies, /alt-svc/i);
  assert.doesNotMatch(await text('on', `https://${app}/cookie`, ['-D', '-']), /set-cookie|alt-svc/i);
  assert.equal(await status('on', `https://${farmer}/`, ['-H', `Cookie: long=${'c'.repeat(12000)}`]), 200);
  // The first part of a slow answer arrives long before the last.
  const [first, total] = (await text('on', `https://${farmer}/slow.bin`, ['-r', '0-900000', '-o', '/dev/null', '-w', '%{time_starttransfer} %{time_total}'])).split(' ').map(Number);
  assert.ok(first < 1 && total > 2, `first byte after ${first} s, last after ${total} s`);
  const send = size => shell('client', `head -c ${size} /dev/zero > /tmp/photo; curl -sS -w ' %{http_code}' --cacert /lab/ca.crt --connect-to ::on: -T /tmp/photo https://${farmer}/upload`);
  assert.equal(await send(24 * megabyte), `upstream received ${24 * megabyte} 200`);
  assert.match(await send(26 * megabyte), / 413$/);
  // A photo that is still on its way leaves nothing behind in the gateway.
  const socket = tls.connect({ host: '127.0.0.1', port: ports.on, servername: farmer, ca, ALPNProtocols: ['http/1.1'] });
  let answer = ''; socket.on('data', part => { answer += part; });
  await once(socket, 'secureConnect');
  socket.write(`POST /upload HTTP/1.1\r\nHost: ${farmer}\r\nContent-Length: ${20 * megabyte}\r\n\r\n`);
  await new Promise(resolve => socket.write(Buffer.alloc(18 * megabyte), resolve));
  await delay(500);
  assert.equal((await shell('on', 'find /tmp/pamofi-nginx-* -type f')).trim(), '');
  assert.ok(Number((await shell('on', 'du -sk /tmp')).split(/\s/)[0]) < 1024);
  socket.write(Buffer.alloc(2 * megabyte));
  await until(() => answer.includes(`upstream received ${20 * megabyte}`), 'the upload must arrive complete');
  socket.destroy();
});

test('one phone has only a few requests open at once; the browser keeps the others waiting', { skip }, async () => {
  for (const name of [app, 'farmer.onesa.eu', 'docs.onesa.eu']) {
    const session = http2.connect(`https://127.0.0.1:${ports.on}`, { servername: name, ca });
    const [settings] = await once(session, 'remoteSettings');
    assert.equal(settings.maxConcurrentStreams, 8, name);
    session.destroy();
  }
});

test('a staff address typed after the Wi-Fi page opens the staff page', { skip }, async () => {
  for (const path of ['/admin', '/staff', '/agent', '/Agents/']) {
    assert.match(await text('on', `https://${hotspotHost}${path}`, ['-D', '-', '-o', '/dev/null']), new RegExp(`^HTTP/2 302[\\s\\S]*location: https://${hotspotHost}/connect#staff\r`), path);
    assert.equal(await status('on', `https://${apiHost}${path}`), 404, path);
  }
  for (const path of ['/administrator', '/staff/x', '/admin.php']) assert.equal(await status('on', `https://${hotspotHost}${path}`), 404, path);
});

test('plain http leads to the same name over https', { skip }, async () => {
  for (const name of [app, 'www.onesa.eu', 'farmer.onesa.eu']) assert.match(await text('on', `http://${name}/page?a=1`, ['-D', '-']), new RegExp(`^HTTP/1\\.1 308[\\s\\S]*Location: https://${name}/page\\?a=1\r`));
  assert.equal((await curl('on', `http://${foreign}/`, [], { failureAllowed: true })).status, 52);
});

/** The numbers come from the reviewed files, so a changed limit is tested as it is. */
async function limits(file, zone) {
  const config = await read(file);
  return ['address', 'total'].map(kind => Number(new RegExp(`limit_conn ${zone}_${kind} (\\d+);`).exec(config)[1]));
}

// Everybody at three sites opens every kind of page while the link is weak. The gateway runs
// with the memory and socket limits from the Compose files. curl reads the first part of a
// file and then almost nothing, like a phone that lost its signal. All of it stays inside the
// Docker network: this many waiting connections through a forwarded port strain Docker Desktop.
test('phones that stop reading cannot use up the gateway, with every limit reached at once', { skip }, async () => {
  const container = (await compose(['ps', '-q', 'on'])).stdout.trim(), inspect = async () => JSON.parse((await run('docker', ['inspect', container])).stdout)[0];
  assert.equal((await inspect()).HostConfig.Memory, 1024 * megabyte);
  await compose(['up', '-d', 'second', 'third'], { timeout: 60000 });
  const [appAddress, appTotal] = await limits('gateway/onesa-app.conf.template', 'onesa_app'), [siteAddress, siteTotal] = await limits('gateway/onesa-site.conf.template', 'onesa_sites');
  const signinTotal = Number(/limit_conn pasofi_signin_total (\d+);/.exec(await read('gateway/vercel-entrypoint.sh'))[1]);
  const kinds = { others: ['https://farmer.onesa.eu/large.bin', siteAddress], app: [`https://${app}/large.bin`, appAddress],
    signin: [`https://${passed[0]}/large.bin`, 200], downloads: [`https://${hotspotHost}/downloads/pasofi-8.0.0.apk`, 20] };
  const used = async (file = 'current') => Math.round(Number(await shell('on', `cat /sys/fs/cgroup/memory.${file}`)) / megabyte);
  const rest = await used(), services = ['client', 'second', 'third'], full = { others: siteTotal, app: appTotal, signin: signinTotal, downloads: 60 };
  // One process for each site and kind of page, each with some requests more than one address may
  // hold. A busy computer needs several tries to open them all, so a refused one asks again. All
  // start at the same moment: opened one after the other, they fill about 35 MB less.
  const everywhere = script => Promise.all(services.map(service => shell(service, Object.entries(kinds).map(([kind, [url, address]]) => script(kind, url, address + 10)).join('\n'))));
  await everywhere((kind, url, count) => `mkdir -p /tmp/${kind}; for i in $(seq ${count}); do printf 'url = "${url}?%s"\noutput = "/tmp/${kind}/%s"\n' $i $i; done > /tmp/${kind}.list`);
  const fill = () => everywhere(kind => `curl -s -i -N -Z --parallel-immediate --parallel-max 250 --http1.1 --limit-rate 1 --max-time 150 --retry 60 --retry-delay 2 --retry-max-time 90 --retry-all-errors --cacert /lab/ca.crt --connect-to ::on: -K /tmp/${kind}.list > /dev/null 2>&1 & echo $! > /tmp/${kind}.pid`);
  const release = () => Promise.all(services.map(service => shell(service, 'kill $(cat /tmp/*.pid) 2> /dev/null; for kind in ' + Object.keys(kinds).join(' ') + '; do find /tmp/$kind -type f -delete; done')));
  // Every waiting phone has the first part of its page, with the status in front.
  const counted = async () => {
    const reached = { others: [], app: [], signin: [], downloads: [] };
    for (const service of services) for (const line of (await shell(service, `for kind in ${Object.keys(kinds).join(' ')}; do echo $kind $(find /tmp/$kind -type f -exec head -n 1 {} \\; | grep -c '^HTTP/1.1 200'); done`)).trim().split('\n')) {
      const [kind, served] = line.split(' '); reached[kind].push(Number(served));
    }
    return reached;
  };
  const complete = reached => Object.entries(reached).every(([kind, served]) => served.reduce((sum, one) => sum + one, 0) === full[kind] && served.every(one => one <= kinds[kind][1]));
  // The gateway ends silent connections after 60 seconds, others take their places and the
  // files of the ended ones still count. A busy computer that needs longer starts again.
  let reached;
  for (let tries = 1; ; tries++) {
    await fill();
    const done = await until(async () => complete(reached = await counted()), 'every limit must be reached at the same moment', 40000).then(() => true, error => {
      if (tries === 4) throw Error(`${error.message}: ${JSON.stringify(reached)}`);
      return false;
    });
    if (done) break;
    await release(); await delay(3000);
  }
  // Long enough for every waiting connection to fill its buffers; it stays level afterwards.
  await delay(10000);
  const now = await used(), started = Date.now();
  for (const url of [`https://${hotspotHost}/connect`, `https://${app}/api/session`, `https://${apiHost}/health/live`]) assert.equal(await status('on', url), 200, url);
  const took = Date.now() - started;
  assert.ok(complete(reached = await counted()), `the limits must hold while everybody waits: ${JSON.stringify(reached)}`);
  const { State: state, RestartCount: restarts } = await inspect(), peak = await used('peak');
  if (process.env.PASOFI_TEST_SHOW_MEMORY === '1') console.log(`gateway memory: ${rest} MB at rest, ${now} MB with ${JSON.stringify(reached)} waiting, peak ${peak} of 1024 MB; three PasoFi answers took ${took} ms`);
  assert.deepEqual([state.Running, state.OOMKilled, restarts], [true, false, 0]);
  assert.match(await shell('on', 'cat /sys/fs/cgroup/memory.events'), /^oom_kill 0$/m);
  assert.ok(peak < 860, `the gateway used up to ${peak} of 1024 MB`);
  await release();
  await compose(['rm', '--stop', '--force', 'second', 'third']);
  await until(async () => await status('on', 'https://farmer.onesa.eu/') === 200, 'closed connections must free their places');
});

test('a certificate that expires while the gateway runs disturbs nothing else', { skip }, async () => {
  await delay(Math.max(0, expires - Date.now() + 1500));
  const container = (await compose(['ps', '-q', 'expiring'])).stdout.trim();
  for (const again of [false, true]) {
    if (again) await compose(['restart', 'expiring']);
    if (again) await until(async () => (await curl('expiring', `https://${hotspotHost}/connect`, [], { failureAllowed: true })).status === 0, 'the gateway must start with an expired certificate');
    const refused = await curl('expiring', `https://${app}/`, [], { failureAllowed: true });
    assert.equal(refused.status, 60, 'a phone refuses the expired certificate');
    await assertPasofi('expiring');
    assert.equal(await status('expiring', 'https://docs.onesa.eu/'), 200);
  }
  const state = JSON.parse((await run('docker', ['inspect', container])).stdout)[0];
  assert.deepEqual([state.State.Running, state.State.ExitCode], [true, 0]);
});

test('a certificate folder that disappeared does not keep the gateway from starting', { skip }, async () => {
  await rm(at('noapp'), { recursive: true });
  await compose(['restart', 'noapp']);
  await until(async () => (await curl('noapp', `https://${hotspotHost}/connect`, [], { failureAllowed: true })).status === 0, 'the gateway must start without the folder');
  await assertPasofi('noapp');
  const refused = await curl('noapp', 'https://docs.onesa.eu/', [], { failureAllowed: true });
  assert.notEqual(refused.status, 0, 'without its certificate the group is off');
});

test('the logs name no customer, no visited site and no credential', { skip }, async () => {
  const logs = await compose(['logs', '--no-color', '--no-log-prefix', 'on', 'direct', 'looping', 'expiring']);
  // Two kinds of lines say nothing about a visitor: the port 80 server of the gateway's own names
  // keeps the access log it always had, and nginx reports a site that it cannot find by itself.
  const lines = (logs.stdout + logs.stderr).split('\n').filter(line => !/^\S+ - - \[.*" (?:308|444) /.test(line) && !/\d#\d+: [a-z0-9.-]+ could not be resolved \([^()]*\)$/.test(line)).join('\n');
  for (const value of [token, clientAddress, 'client:', ...sites, ...passed, 'Onesa sites group']) assert.equal(lines.includes(value), false, `unexpected log content: ${lines.slice(-1500)}`);
});

test('the real sites answer through the gateway, and only for themselves', { skip: skip || process.env.PASOFI_TEST_OFFLINE === '1' }, async () => {
  await compose(['up', '-d', '--wait', '--wait-timeout', '60', 'real'], { timeout: 90000 });
  const vercelNames = new Set([app, ...list(await read('gateway/vercel-entrypoint.sh'), 'onesa_vercel')]);
  const port = await portOf('real'), names = process.env.PASOFI_TEST_ALL_SITES === '1' ? sites : [app, 'farmer.onesa.eu', 'docs.onesa.eu'];
  for (const name of names) {
    // The first request may arrive before nginx has looked the site up. Never ask often.
    let result = await raw(port, name, get(name), 15000);
    for (let i = 0; i < 4 && [undefined, 502].includes(result.statuses[0]); i++) { await delay(3000); result = await raw(port, name, get(name), 15000); }
    // onesa.eu is on Vercel behind Cloudflare and names both; Cloudflare is the one we reach.
    const provider = /^cf-ray:/im.test(result.answer) ? 'Cloudflare' : /^x-vercel-id:/im.test(result.answer) ? 'Vercel' : 'an unknown server';
    if (names.length === sites.length) console.log(`${name}: ${result.statuses[0]} from ${provider}`);
    assert.ok(result.certificate.checkHost(name)); assert.ok(result.statuses[0] < 500, `${name}: ${result.answer.slice(0, 300)}`);
    assert.equal(provider, vercelNames.has(name) ? 'Vercel' : 'Cloudflare', name);
  }
  assert.deepEqual((await raw(port, 'farmer.onesa.eu', get(foreign))).statuses, [421]);
});
