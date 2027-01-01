// Runs the real gateway container from the reviewed Compose files with generated
// secrets, and checks the sign-in pass-through and the app downloads folder.
// The hosts behind the pass-through are local stand-ins that cannot reach the
// Internet. Only the last test opens three connections to each real host; set
// PASOFI_TEST_OFFLINE=1 to leave it out. Never point this at production.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { onesaAppSite, onesaOtherSites, signinPassthroughNames as names } from './vercel-config.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const available = spawnSync('docker', ['compose', 'version', '--short']).status === 0;
const skip = !available && process.env.CI !== 'true';
const image = 'nginx:1.30.6-alpine3.24';
const project = `pasofi-signin-test-${randomBytes(4).toString('hex')}`;
const apiHost = 'api.pasofi.test', hotspotHost = 'hotspot.pasofi.test';
// The Onesa sites are among them, because many are on Vercel, which would answer there for every
// site it hosts. They must never be handed on raw, whatever onesa-sites.test.mjs switches on.
const refusedNames = [onesaAppSite, ...onesaOtherSites, 'example.com', 'cloudflare-ech.com', 'sub.auth.onesa.eu', 'auth.onesa.eu.example.com', 'auth0.com'];
const token = randomBytes(32).toString('hex');
const apk = Buffer.concat([Buffer.from('PK\x03\x04'), randomBytes(5000)]);
let directory, composeFile, ca, clientAddress;
const ports = {};

const environment = { PATH: process.env.PATH, HOME: process.env.HOME, COMPOSE_DISABLE_ENV_FILE: '1' };
for (const name of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG']) if (process.env[name]) environment[name] = process.env[name];

async function run(command, args, { env = environment, timeout = 60000, failureAllowed = false } = {}) {
  const child = spawn(command, args, { cwd: here, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = [], stderr = [];
  child.stdout.on('data', part => stdout.push(part));
  child.stderr.on('data', part => stderr.push(part));
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  const [status] = await once(child, 'close');
  clearTimeout(timer);
  const result = { status, bytes: Buffer.concat(stdout), stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
  if (!failureAllowed) assert.equal(status, 0, `${command} ${args.slice(0, 6).join(' ')} failed: ${result.stderr.slice(-1500)}`);
  return result;
}
const compose = (args, options) => run('docker', ['compose', '-p', project, '-f', composeFile, ...args], options);
const shell = (service, script, options) => compose(['exec', '-T', service, 'sh', '-c', script], options);
/** curl in the client container, so the gateway sees one known client address. */
async function curl(service, url, args = [], options) {
  return compose(['exec', '-T', 'client', 'curl', '-sS', '--max-time', '20', '--cacert', '/lab/ca.crt',
    '--connect-to', `::${service}:`, ...args, url], options);
}
/** Everything a client receives, without the date. */
const answer = async (service, url, args = []) =>
  (await curl(service, url, ['-D', '-', ...args])).stdout.replace(/^date: .*\r?\n/im, '');

/** A verified TLS connection from this computer: whose certificate, and what it says. */
function visit(port, { servername = '', host = servername, path = '/', trust = ca } = {}) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port, servername, ca: trust, rejectUnauthorized: false, timeout: 20000 });
    let text = '';
    socket.on('secureConnect', () => {
      const certificate = socket.getPeerX509Certificate();
      socket.on('data', part => { text = (text + part).slice(0, 200_000); });
      socket.on('end', () => resolve({ trusted: !socket.authorizationError || socket.authorizationError === 'ERR_TLS_CERT_ALTNAME_INVALID', certificate, text }));
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host || hotspotHost}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('timeout', () => socket.destroy(Error('TLS visit timed out')));
    socket.on('error', reject);
  });
}
async function assertPasofi(port, options) {
  const result = await visit(port, options);
  assert.ok(result.certificate.checkHost(hotspotHost), `${options.servername || 'no name'} must get the PasoFi certificate`);
  assert.doesNotMatch(result.text, /upstream/);
}
/** The first bytes a TLS 1.2 client sends; the server then answers with a readable certificate. */
async function clientHello(servername) {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = tls.connect({ host: '127.0.0.1', port: server.address().port, servername, maxVersion: 'TLSv1.2' });
  client.on('error', () => {});
  const [socket] = await once(server, 'connection');
  const [hello] = await once(socket, 'data');
  client.destroy(); socket.destroy(); server.close();
  return hello;
}
async function rawConnection(port) {
  const socket = net.connect(port, '127.0.0.1');
  socket.received = Buffer.alloc(0);
  socket.on('data', part => { socket.received = Buffer.concat([socket.received, part]); });
  socket.on('error', () => {}); socket.on('end', () => { socket.ended = true; }); socket.on('close', () => { socket.ended = true; });
  await once(socket, 'connect');
  return socket;
}
async function until(condition, message, timeout = 20000) {
  for (const end = Date.now() + timeout; !await condition();) {
    if (Date.now() > end) assert.fail(message);
    await delay(100);
  }
}

before(async () => {
  if (skip) return;
  directory = await realpath(await mkdtemp(join(tmpdir(), `${project}-`)));
  const at = (...parts) => join(directory, ...parts);
  for (const name of ['secrets', 'web', 'web/assets', 'downloads', 'lab']) await mkdir(at(name));
  await chmod(at('secrets'), 0o700);
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', at('ca.key'), '-out', at('lab/ca.crt'), '-days', '2', '-subj', '/CN=Disposable sign-in test CA']);
  for (const [key, certificate, hosts] of [
    ['secrets/public_tls_key', 'secrets/public_tls_cert', [apiHost, hotspotHost]],
    ['lab/upstream.key', 'lab/upstream.crt', [...names, ...refusedNames]],
  ]) {
    await writeFile(at('request.ext'), `subjectAltName=${hosts.map(host => `DNS:${host}`).join(',')}\n`);
    await run('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', at(key), '-out', at('request.csr'), '-subj', `/CN=${hosts[0]}`]);
    await run('openssl', ['x509', '-req', '-in', at('request.csr'), '-CA', at('lab/ca.crt'), '-CAkey', at('ca.key'), '-CAcreateserial', '-out', at(certificate), '-days', '2', '-extfile', at('request.ext')]);
    await chmod(at(key), 0o444); await chmod(at(certificate), 0o444);
  }
  ca = await readFile(at('lab/ca.crt'));
  await writeFile(at('secrets/vercel_proxy_token'), token + '\n', { mode: 0o400 });
  await writeFile(at('web/index.html'), '<title>Portal</title><script type="module" src="/assets/app-1a2b.js"></script>');
  await writeFile(at('web/assets/app-1a2b.js'), `/* ${'portal '.repeat(400)} */`);
  await writeFile(at('web/hotspot-build.json'), '{"apiPrefix":"/portal-api"}\n');
  for (const name of ['pasofi-1.2.3.apk', 'pasofi-7.apk', 'pasofi-1.2.3.4.5.apk', 'notes.txt', 'pasofi-1.2.3.apk.bak']) await writeFile(at('downloads', name), apk);
  // Large enough that no buffer on the way can swallow a whole file for a phone that stopped reading.
  await writeFile(at('downloads/pasofi-8.0.0.apk'), randomBytes(16 * 1024 * 1024));
  await writeFile(at('lab/web.conf'), `server { listen 80; default_type text/plain;
    return 200 "uri=$request_uri host=$host for=$http_x_forwarded_for real=$http_x_real_ip proto=$http_x_forwarded_proto token=$http_x_pamofi_proxy_token"; }`);
  await writeFile(at('lab/upstream.conf'), `server { listen 443 ssl; http2 on; ssl_certificate /lab/upstream.crt; ssl_certificate_key /lab/upstream.key;
    default_type text/plain; location = /large.bin { root /lab; } location / { return 200 "upstream name=$ssl_server_name host=$host"; } }`);
  await writeFile(at('lab/large.bin'), randomBytes(16 * 1024 * 1024));
  // A second site, so a second client address for the limits of one address.
  await writeFile(at('lab/second.conf'), 'events { worker_connections 2048; } stream { server { listen 443; proxy_pass on:443; } }');
  // A public address that leads back to the gateway through another machine.
  await writeFile(at('lab/relay.conf'), `events { worker_connections 2048; } stream { resolver 127.0.0.11; log_format hop 'hop'; access_log /dev/stdout hop;
    server { listen 443; set $back looping; proxy_pass $back:443; } }`);

  const env = {
    ...environment, PAMOFI_PUBLIC_HOST: apiHost, PAMOFI_PUBLIC_ORIGIN: 'https://pasofi.test', PAMOFI_SECRETS_DIR: at('secrets'),
    PAMOFI_SERVICES_SUBNET: '10.246.0.0/24', PAMOFI_DATABASE_VOLUME: 'signin-test-not-created', PAMOFI_COMMERCE_ENABLED: 'false',
    PAMOFI_AGENT_COMMISSION_BPS: '0', VOUCHER_DELIVERY_ACTIVE_KEY_ID: 'synthetic', RADIUS_CREDENTIAL_KEY_VERSION: '1',
    PASOFI_HOTSPOT_PUBLIC_HOST: hotspotHost, PASOFI_HOTSPOT_WEB_DIR: at('web'),
  };
  for (const service of ['IDENTITY', 'PREPAID', 'NETWORK', 'NOTIFICATION', 'ASSISTANT', 'WEB']) env[`PAMOFI_${service}_IMAGE`] = 'example.invalid/synthetic:never-pulled';
  const render = async changes => JSON.parse((await run('docker', ['compose', '-p', project, '-f', 'compose.yaml', '-f', 'vercel.compose.yaml',
    '-f', 'hotspot-portal.compose.yaml', 'config', '--format', 'json'], { env: { ...env, ...changes } })).stdout);
  const off = await render({});
  const on = await render({ PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: 'true', PASOFI_APP_DOWNLOADS_DIR: at('downloads') });
  assert.equal(off.services.gateway.environment.PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH, 'false');
  assert.equal(on.services.gateway.environment.PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH, 'true');
  assert.equal(on.services.gateway.image, image);
  assert.equal(on.services.gateway.volumes.find(item => item.target === '/opt/pasofi/app/downloads').read_only, true);
  // 192.0.2.1 never answers, so these containers resolve only each other.
  const gateway = (config, networks, more = { dns: ['192.0.2.1'] }) => ({ ...config.services.gateway, depends_on: undefined, restart: 'no', networks,
    ports: [{ target: 443, host_ip: '127.0.0.1', protocol: 'tcp' }], ...more });
  const helper = (networks, conf, target = '/etc/nginx/conf.d/default.conf') => ({ image, networks, init: true, stop_grace_period: '1s',
    volumes: [{ type: 'bind', source: at('lab'), target: '/lab', read_only: true },
      ...(conf ? [{ type: 'bind', source: at('lab', conf), target, read_only: true }] : [])] });
  const services = {
    on: gateway(on, { lab: {} }), off: gateway(off, { lab: {} }), real: gateway(on, { lab: {} }, {}),
    looping: gateway(on, { loop: { aliases: ['auth.onesa.eu'] } }),
    web: helper({ lab: {}, loop: {} }, 'web.conf'),
    upstream: helper({ lab: { aliases: [...names, ...refusedNames] } }, 'upstream.conf'),
    relay: helper({ loop: { aliases: ['cdn.auth0.com'] } }, 'relay.conf', '/etc/nginx/nginx.conf'),
    second: { ...helper({ lab: {} }, 'second.conf', '/etc/nginx/nginx.conf'), ports: [{ target: 443, host_ip: '127.0.0.1', protocol: 'tcp' }] },
    client: { ...helper({ lab: {}, loop: {} }), entrypoint: ['sleep', '900'], command: [] },
  };
  const secrets = Object.fromEntries(on.services.gateway.secrets.map(({ source }) => [source, on.secrets[source]]));
  composeFile = at('compose.json');
  await writeFile(composeFile, JSON.stringify({ name: project, services, secrets, networks: { lab: {}, loop: {} } }), { mode: 0o600 });
  // The stand-ins for the real hosts start later: nginx must not need them.
  await compose(['up', '-d', '--wait', '--wait-timeout', '60', 'on', 'off', 'looping', 'web', 'client'], { timeout: 90000 });
  for (const service of ['on', 'off', 'looping']) ports[service] = Number((await compose(['port', service, '443'])).stdout.trim().split(':')[1]);
  clientAddress = (await shell('client', 'getent hosts client')).stdout.split(/\s/)[0];
  assert.match(clientAddress, /^[0-9.]+$/);
});
after(async () => {
  if (composeFile) await compose(['down', '--volumes', '--remove-orphans', '--timeout', '1'], { failureAllowed: true });
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('switched off, the rendered configuration is the one from before the switch existed', { skip }, async () => {
  const read = (service, file) => shell(service, `cat /tmp/pamofi-gateway/${file}`).then(result => result.stdout);
  const [offMain, onMain, offSite, onSite] = await Promise.all([read('off', 'nginx.conf'), read('on', 'nginx.conf'), read('off', 'public.conf'), read('on', 'public.conf')]);
  const template = (await readFile(join(here, 'gateway/vercel.conf.template'), 'utf8')).replace(/^__PASOFI_ONESA_SITES_ONLY__.*\n/gm, '');
  const fill = text => text
    .replaceAll('__PAMOFI_PUBLIC_HOST__', apiHost).replaceAll('__PASOFI_HOTSPOT_PUBLIC_HOST__', hotspotHost)
    .replace('__PASOFI_HOTSPOT_REDIRECT_MAP__', `  ${hotspotHost} ${hotspotHost};`).replace('__PASOFI_HOTSPOT_REQUEST_MAP__', `  ${hotspotHost} 1;`)
    .replace('__PAMOFI_PROXY_TOKEN__', token).replace('__PASOFI_HOTSPOT_PORTAL_INCLUDE__', 'include /opt/pasofi/hotspot-portal.conf;');
  const filled = fill(template.replace(/^__PASOFI_APP_DOWNLOADS_ONLY__.*\n/gm, '').replace('__PASOFI_HTTPS_LISTEN__', 'listen 443 ssl;'));
  assert.ok(offSite === filled, 'the server block must be exactly the filled template');
  assert.doesNotMatch(offMain, /\nstream|8443|8444/);
  assert.ok(onMain.startsWith(offMain) && onMain.slice(offMain.length).includes('\nstream {'), 'the switch only adds the stream block');
  assert.ok(onSite === fill(template.replace(/^__PASOFI_APP_DOWNLOADS_ONLY__/gm, '')
    .replace('__PASOFI_HTTPS_LISTEN__', 'listen 127.0.0.1:8443 ssl;\n  port_in_redirect off;')), 'only the listener and the app download lines may differ');
});

test('the names are fixed in the start script and match the preflight list', async () => {
  const script = await readFile(join(here, 'gateway/vercel-entrypoint.sh'), 'utf8');
  assert.deepEqual(names, ['auth.onesa.eu', 'cdn.auth0.com']);
  const map = /map \$ssl_preread_server_name \$pasofi_signin_host \{\n([\s\S]*?)\n {2}\}/.exec(script)[1];
  assert.deepEqual(map.split('\n').map(line => line.trim()), ['default "";', ...names.map(name => `${name} ${name}:443;`)]);
  // Nothing else in the stream block may choose a destination.
  assert.deepEqual([...script.matchAll(/^\s*(?:proxy_pass|pass) (.+);$/gm)].map(match => match[1]), ['$pasofi_next', '$pasofi_signin_host']);
});

test('startup refuses every unclear combination', { skip }, async () => {
  for (const change of [
    ['PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH=yes'], ['PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH=TRUE'],
    ['PASOFI_HOTSPOT_PORTAL=false'],
    ['PASOFI_HOTSPOT_PUBLIC_HOST=cdn.auth0.com'], ['PAMOFI_PUBLIC_HOST=auth.onesa.eu'],
  ]) {
    const refused = await compose(['run', '--rm', '--no-deps', ...change.flatMap(value => ['-e', value]), 'on'], { timeout: 20000, failureAllowed: true });
    assert.equal(refused.status, 1, change.join());
    assert.match(refused.stderr, /gateway startup refused/);
    assert.equal((refused.stdout + refused.stderr).includes(token), false);
  }
});

test('nginx starts and serves PasoFi while no passed name can be resolved', { skip }, async () => {
  const waiting = await rawConnection(ports.on);
  waiting.write(await clientHello(names[0]));
  assert.match(await answer('on', `https://${hotspotHost}/connect`), /^HTTP\/2 200/);
  await until(() => waiting.ended, 'a name that cannot be resolved must end the connection');
  assert.equal(waiting.received.length, 0);
  assert.match(await answer('on', `https://${hotspotHost}/connect`), /^HTTP\/2 200/);
});

test('PasoFi itself answers exactly as with the switch off, and still sees the real client address', { skip }, async () => {
  const forged = ['-H', 'X-PamoFi-Client-IP: 203.0.113.9', '-H', 'X-Forwarded-For: 203.0.113.9', '-H', 'X-Real-IP: 203.0.113.9', '-H', 'Forwarded: for=203.0.113.9'];
  const authorized = ['-H', `X-PamoFi-Proxy-Token: ${token}`, '-H', 'X-PamoFi-Client-IP: 203.0.113.9'];
  const requests = [
    [`https://${hotspotHost}/connect`], [`https://${hotspotHost}/connect`, ['--http1.1']], [`https://${hotspotHost}/assets/app-1a2b.js`, ['--compressed']],
    [`https://${hotspotHost}/portal-api/session`], [`https://${hotspotHost}/portal-api/session`, forged], [`https://${apiHost}/api/session`, forged],
    [`https://${apiHost}/api/session`, authorized], [`https://${apiHost}/health/live`], [`https://${hotspotHost}/unknown`],
    // nginx adds the slash itself; the redirect must not name the loopback port.
    [`https://${apiHost}/api`], [`https://${hotspotHost}/portal-api`],
    [`http://${hotspotHost}/connect?a=1`], [`http://${apiHost}/`], [`http://${hotspotHost}:443/`],
  ];
  for (const [url, args] of requests) assert.equal(await answer('on', url, args), await answer('off', url, args), url);
  assert.match(await answer('on', `https://${hotspotHost}/connect`), /^HTTP\/2 200[\s\S]*<title>Portal/);
  assert.match(await answer('on', `https://${apiHost}/api`), new RegExp(`location: https://${apiHost}/api/\r`));
  assert.match(await answer('on', `http://${hotspotHost}/connect?a=1`), new RegExp(`^HTTP/1.1 308[\\s\\S]*Location: https://${hotspotHost}/connect\\?a=1\r`));
  assert.match(await answer('on', `https://${hotspotHost}/portal-api/session`, forged), new RegExp(` for=${clientAddress} real=${clientAddress} proto=https token=$`));
  assert.match(await answer('on', `https://${apiHost}/api/session`, authorized), / for=203\.0\.113\.9 real=203\.0\.113\.9 proto=https token=$/);
  assert.match(await answer('on', `https://${apiHost}/api/session`, forged), /^HTTP\/2 403/);
  assert.match((await shell('on', 'wget -q -O - http://127.0.0.1:8080/health/live')).stdout, /"status":"ok"/);
});

test('each allowed name reaches its own host with that host\'s certificate', { skip }, async () => {
  await compose(['up', '-d', 'upstream', 'relay'], { timeout: 60000 });
  await until(async () => (await curl('upstream', `https://${names[0]}/`, [], { failureAllowed: true })).status === 0, 'stand-in hosts did not start');
  for (const name of names) {
    // curl verifies the certificate against the name; HTTP/2 is agreed with the real host.
    const response = await curl('on', `https://${name}/`, ['-w', ' http=%{http_version}']);
    assert.equal(response.stdout, `upstream name=${name} host=${name} http=2`);
  }
  assert.match((await visit(ports.on, { servername: 'AUTH.ONESA.EU' })).text, /upstream name=auth\.onesa\.eu/i);
});

test('every other name, and no name, gets PasoFi and never the host it asked for', { skip }, async () => {
  // The stand-in answers for these names as well, so passing one on would be seen.
  assert.match((await curl('upstream', 'https://example.com/')).stdout, /upstream name=example\.com/);
  for (const servername of [...refusedNames, 'cdn.auth0.com.example.com', 'xonesa.eu', 'hotspot.pasofi.mobile.onesa.eu', '']) await assertPasofi(ports.on, { servername });
  // Only the TLS name counts, never the Host header.
  await assertPasofi(ports.on, { servername: hotspotHost, host: 'auth.onesa.eu' });
});

test('a slowly arriving greeting is routed correctly', { skip }, async () => {
  for (const [name, certificateName] of [[names[0], names[0]], ['example.com', hotspotHost]]) {
    const hello = await clientHello(name), socket = await rawConnection(ports.on);
    socket.setNoDelay(true);
    for (const [start, end] of [[0, 3], [3, 60], [60, hello.length]]) { socket.write(hello.subarray(start, end)); await delay(200); }
    await until(() => socket.received.includes(certificateName), `${name} must be answered with the certificate for ${certificateName}`);
    socket.destroy();
  }
});

test('one address can hold 200 passed connections, and PasoFi stays reachable beyond that', { skip }, async () => {
  const hello = await clientHello(names[0]), sockets = [];
  for (let index = 0; index < 230; index++) { const socket = await rawConnection(ports.on); socket.write(hello); sockets.push(socket); }
  await until(() => sockets.every(socket => socket.ended || socket.received.length), 'every connection must be answered or closed');
  const open = sockets.filter(socket => !socket.ended && socket.received.length).length;
  await assertPasofi(ports.on, { servername: hotspotHost });
  for (const socket of sockets) socket.destroy();
  assert.equal(open, 200);
  await until(async () => (await visit(ports.on, { servername: names[0] }).catch(() => ({ text: '' }))).text.includes('upstream'), 'closed connections must free their places');
});

// Everyone at a site can open the sign-in page or download the app while the link is
// weak. The gateway runs with the socket limits from the Compose files.
test('phones that stop reading cannot use up the gateway, from two sites at their limits', { skip }, async () => {
  const gateway = (await compose(['ps', '-q', 'on'])).stdout.trim(), inspect = async () => JSON.parse((await run('docker', ['inspect', gateway])).stdout)[0];
  // The Compose limit is meant for the Onesa sites, which onesa-sites.test.mjs measures. Without
  // them the gateway must still manage with the 512 MB that a running server may have kept.
  assert.equal((await inspect()).HostConfig.Memory, 1024 * 1024 * 1024);
  await run('docker', ['update', '--memory', '512m', '--memory-swap', '1g', gateway]);
  assert.equal((await inspect()).HostConfig.Memory, 512 * 1024 * 1024);
  assert.equal((await shell('on', 'cat /proc/sys/net/ipv4/tcp_wmem')).stdout.trim().split(/\s+/).join(), '4096,16384,524288');
  await compose(['up', '-d', 'second'], { timeout: 60000 });
  const sites = [ports.on, Number((await compose(['port', 'second', '443'])).stdout.trim().split(':')[1])];
  await until(async () => (await visit(sites[1], { servername: hotspotHost }).catch(() => null))?.text.includes('Portal'), 'the second site did not start');
  // The places taken by the test before this one count until nginx has closed them.
  await until(async () => Number((await shell('on', "netstat -tn | grep -cE 'ESTABLISHED|CLOSE_WAIT|FIN_WAIT|LAST_ACK' || true")).stdout) === 0, 'earlier connections must close');
  const sockets = [];
  /** Asks for a file and reads only the status line, like a phone that lost its signal. */
  const stalled = (port, servername, path) => new Promise(resolve => {
    const socket = tls.connect({ host: '127.0.0.1', port, servername, rejectUnauthorized: false });
    const end = status => { socket.pause(); resolve(status); };
    sockets.push(socket);
    socket.on('error', () => end(0)); socket.on('close', () => end(0));
    socket.on('secureConnect', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: ${servername}\r\n\r\n`));
    socket.once('data', part => end(Number(/^HTTP\/1\.1 (\d{3})/.exec(part)?.[1])));
  });
  const count = (statuses, status) => statuses.filter(value => value === status).length;
  try {
    for (const port of sites) {
      const signin = await Promise.all(Array.from({ length: 200 }, () => stalled(port, names[0], '/large.bin')));
      assert.equal(count(signin, 200), 200);
      const downloads = await Promise.all(Array.from({ length: 25 }, () => stalled(port, hotspotHost, '/downloads/pasofi-8.0.0.apk')));
      assert.deepEqual([count(downloads, 200), count(downloads, 429)], [20, 5], 'one site can download the app 20 times at once');
    }
    // Long enough for every waiting connection to fill its buffers.
    await delay(5000);
    const response = await visit(ports.on, { servername: hotspotHost, path: '/connect' });
    assert.match(response.text, /^HTTP\/1\.1 200[\s\S]*<title>Portal/);
    const { State: state, RestartCount: restarts } = await inspect();
    assert.deepEqual([state.Running, state.OOMKilled, restarts], [true, false, 0]);
    assert.match((await shell('on', 'cat /sys/fs/cgroup/memory.events')).stdout, /^oom_kill 0$/m);
    const used = Number((await shell('on', 'cat /sys/fs/cgroup/memory.current')).stdout);
    assert.ok(used < 400 * 1024 * 1024, `the gateway used ${Math.round(used / 1048576)} MB`);
    if (process.env.PASOFI_TEST_SHOW_MEMORY === '1') console.log(`gateway memory with ${sockets.length} stalled connections: ${Math.round(used / 1048576)} MB`);
  } finally { for (const socket of sockets) socket.destroy(); }
  await compose(['rm', '--stop', '--force', 'second']);
  await until(async () => (await visit(ports.on, { servername: names[0] }).catch(() => ({ text: '' }))).text.includes('upstream'), 'closed connections must free their places');
});

test('a name that leads back to this server cannot loop', { skip }, async () => {
  const connections = async () => Number((await shell('looping', 'netstat -tn | grep -c ESTABLISHED || true')).stdout);
  // Directly: the returning connection is answered by PasoFi at once.
  await assertPasofi(ports.looping, { servername: 'auth.onesa.eu' });
  // Through another address: the limit for one address ends it.
  const socket = await rawConnection(ports.looping);
  socket.write(await clientHello('cdn.auth0.com'));
  await until(() => socket.ended, 'an indirect loop must end by itself');
  assert.equal(socket.received.length, 0);
  await assertPasofi(ports.looping, { servername: hotspotHost });
  // The first connection comes from this computer; the relay's own address then uses up its 200.
  const hops = async () => (await compose(['logs', '--no-log-prefix', 'relay'])).stdout.split('\n').filter(line => line === 'hop').length;
  await until(async () => await hops() >= 201, 'the relay must have seen the loop');
  assert.equal(await hops(), 201);
  await until(async () => await connections() < 10, 'the loop must leave no connections behind');
});

test('only complete app files are offered, only on the hotspot host', { skip }, async () => {
  const file = `https://${hotspotHost}/downloads/pasofi-1.2.3.apk`;
  const headers = (await curl('on', file, ['-D', '-', '-o', '/dev/null'])).stdout.toLowerCase();
  assert.match(headers, /^http\/2 200/);
  for (const line of ['content-type: application/vnd.android.package-archive', 'content-disposition: attachment', 'cache-control: public, max-age=31536000, immutable',
    'x-content-type-options: nosniff', 'strict-transport-security: max-age=31536000', `content-length: ${apk.length}`]) {
    assert.equal(headers.split('\r\n').filter(value => value === line).length, 1, line);
  }
  assert.equal(headers.match(/^cache-control:/gm).length, 1);
  assert.doesNotMatch(await answer('on', `https://${hotspotHost}/connect`), /content-disposition/i);
  assert.ok((await curl('on', file)).bytes.equals(apk));
  // A phone on a weak link can continue an interrupted download.
  assert.ok((await curl('on', file, ['-r', '4000-'])).bytes.equals(apk.subarray(4000)));
  const missing = /^HTTP\/2 404(?:(?!\r\n\r\n)[\s\S])*cache-control: no-store(?:(?!\r\n\r\n)[\s\S])*\r\n\r\n\{"error":"not_found"\}$/;
  for (const path of ['', 'pasofi-9.9.9.apk', 'pasofi-7.apk', 'pasofi-1.2.3.4.5.apk', 'notes.txt', 'pasofi-1.2.3.apk.bak', 'pasofi-1.2.3.APK', '../hotspot-web/index.html', '%2e%2e/hotspot-portal.conf', 'pasofi-1.2.3.apk%0a', 'pasofi-1.2.3.apk/']) {
    assert.match(await answer('on', `https://${hotspotHost}/downloads/${path}`, ['--path-as-is']), missing, path);
  }
  assert.match(await answer('on', `https://${apiHost}/downloads/pasofi-1.2.3.apk`), missing, 'API host');
  assert.match(await answer('off', file), missing, 'no downloads folder');
});

test('the logs name no customer, no visited host and no credential', { skip }, async () => {
  const logs = await compose(['logs', '--no-color', '--no-log-prefix', 'on', 'looping']);
  // The port 80 redirect keeps the access log it always had.
  const lines = (logs.stdout + logs.stderr).split('\n').filter(line => !/^\S+ - - \[.*" 308 /.test(line)).join('\n');
  for (const value of [token, clientAddress, 'client:', ...names]) assert.equal(lines.includes(value), false, `unexpected log content: ${lines.slice(-1500)}`);
});

test('the real hosts answer through the gateway with their own certificates, and only for themselves', { skip: skip || process.env.PASOFI_TEST_OFFLINE === '1' }, async () => {
  await compose(['rm', '--stop', '--force', 'upstream', 'relay']);
  await compose(['up', '-d', '--wait', '--wait-timeout', '60', 'real'], { timeout: 90000 });
  const port = Number((await compose(['port', 'real', '443'])).stdout.trim().split(':')[1]);
  for (const servername of names) {
    const result = await visit(port, { servername, trust: tls.rootCertificates, path: servername === 'auth.onesa.eu' ? '/.well-known/openid-configuration' : '/' });
    assert.ok(result.trusted && result.certificate.checkHost(servername), servername);
    assert.match(result.text, /^HTTP\/1\.1 \d{3}/, servername);
    if (servername === 'auth.onesa.eu') assert.match(result.text, /"issuer":"https:\/\/auth\.onesa\.eu\/"/);
    // A host that also answers for other sites on this connection would be free internet
    // for everyone at a hotspot. Vercel does, so a passed name must never move there; the
    // second site is one from the provider that serves the name today.
    for (const host of ['nextjs.org', servername === 'cdn.auth0.com' ? 'aws.amazon.com' : 'www.cloudflare.com']) {
      const other = await visit(port, { servername, host, trust: tls.rootCertificates });
      assert.match(other.text, /^HTTP\/1\.1 4\d\d /, `${servername} must refuse ${host}`);
    }
  }
  for (const servername of ['example.com', 'cloudflare-ech.com', 'sub.auth.onesa.eu', '']) await assertPasofi(port, { servername });
});
