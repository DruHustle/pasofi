// The router lab's one tool. ./lab without a word lists the commands.
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
import { agent, lab, onesa, parts, project, routerImage, services, sites, staff, state, volume } from './tools/config.mjs';
import { prepare } from './tools/prepare.mjs'; import { readState, render } from './tools/render.mjs';
const help = `./lab start [live]              start everything; "live": all parts in the live version
./lab stop [people|all]        stop everything, people and bundles stay; "people": forget them too;
                               "all": also secrets and the prepared router
./lab status                   what runs, in which version, who is online
./lab voucher [BUNDLE] [COUNT] a voucher code (default lab-day). "./lab bundles" lists them
./lab phone N new|off|on|probe|online|trial|page|load BYTES|address XX|leave|get URL...
./lab guest N BUNDLE           phone N joins, redeems a fresh voucher and signs in, without a browser
./lab guest N connect|state|disconnect|forget|redeem CODE|join CODE|api METHOD PATH [JSON]
./lab crowd FIRST LAST [BUNDLE]   the same for many phones (30 at most)
./lab online FIRST LAST [SECONDS]   waits until these phones are online without any page, tells how long each took
./lab dropout N [SECONDS]      phone N loses the Wi-Fi (default 20 s), joins again, waits until online
./lab power cut|off|on         the router's electricity
./lab line up|down|MS [LOSS]   the site's internet line: gone, or slower by MS, losing LOSS %
./lab known off|learn|on       PASOFI_KNOWN_PHONES at PasoFi
./lab phones off|learn|on      PASOFI_PHONES_PER_BUNDLE at PasoFi
./lab set PART... now|live     version under test or live one, for one or more parts or "all"; ./lab parts
./lab freetime SECONDS         length of the free time (600 is the normal one)
./lab who | hosts | log [N]    signed-in phones, all phones, the router's log
./lab ros "COMMAND"            any RouterOS command
./lab sql prepaid|network|identity "SQL"     ./lab known-phones
./lab mail [ADDRESS]           mails of the made-up sign-in (verification links)
./lab logs SERVICE [N]         output of one service, e.g. radius-api, prepaid-access, radius
./lab site2 start|stop         a second router at a second site; then SITE=G0 ./lab phone 1 new ...`;
const [, , cmd, ...args] = process.argv, here = sites[process.env.SITE ?? 'K0'];
const die = text => { console.error(text); process.exit(1); };
const file = join(state, 'compose.json'), env = { ...process.env, COMPOSE_DISABLE_ENV_FILE: '1' };
const compose = (a, opts = {}) => execFileSync('docker', ['compose', '--progress', 'quiet', '-p', project, '-f', file, ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const docker = (a, opts = {}) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });
const show = a => { const r = spawnSync('docker', a, { stdio: 'inherit' }); if (r.status) process.exitCode = r.status; return r.status; };
const inRouter = (...a) => show(['exec', here.container, ...a]);
const save = s => writeFileSync(join(state, 'state.json'), JSON.stringify(s, null, 1));
const running = name => { try { return docker(['inspect', '-f', '{{.State.Running}}', name]).trim() === 'true'; } catch { return false; } };
const wait = s => new Promise(r => setTimeout(r, s * 1000));
const secret = name => readFileSync(join(state, 'secrets', name), 'utf8').trim();
const db = { prepaid: 'pamofi_prepaid_access', network: 'pamofi_network', identity: 'pamofi_identity', notification: 'pamofi_notification', assistant: 'pamofi_assistant' };
const sql = (name, text, ...flags) => docker(['exec', '-i', '-e', 'PGPASSWORD', `${project}-postgres-1`, 'psql', '-h', '127.0.0.1', '-U', 'pamofi_bootstrap', '-d', db[name] ?? die('prepaid, network, identity, notification or assistant'), '-v', 'ON_ERROR_STOP=1', ...flags], { input: text, env: { ...env, PGPASSWORD: secret('postgres_password') } });
const since = Date.now(), clock = () => `${((Date.now() - since) / 1000).toFixed(0).padStart(4)} s `, say = t => console.log(clock() + t);
async function healthy(names, limit = 120) {
  for (const end = Date.now() + limit * 1000; ;) {
    const rows = compose(['ps', '-a', '--format', 'json', ...names]).trim().split('\n').filter(Boolean).map(l => JSON.parse(l)), bad = rows.filter(r => r.State !== 'running' || r.Health && r.Health !== 'healthy');
    if (rows.length >= names.length && !bad.length) return;
    if (Date.now() > end) die('not ready: ' + bad.map(r => `${r.Service} ${r.State} ${r.Health}`).join(', ') + '  (./lab logs SERVICE)');
    await wait(1);
  }
}
// Images that are not made by images.sh: databases, nginx and so on, in the version that production names.
async function pull() {
  const images = [...new Set(Object.values(JSON.parse(readFileSync(file, 'utf8')).services).map(s => s.image))].filter(i => spawnSync('docker', ['image', 'inspect', i], { stdio: 'ignore' }).status);
  const own = images.filter(i => i.startsWith(project)); if (own.length) die(`missing: ${own.join(', ')}. First run ./images.sh`);
  const fetch = i => new Promise(done => spawn('docker', ['pull', '--quiet', i], { stdio: 'inherit' }).on('exit', code => done(code === 0)));
  await Promise.all(images.map(async i => { for (let n = 1; !await fetch(i); n++) { if (n === 3) die(`cannot fetch ${i}`); await wait(n * 5); } }));
}
const migrate = names => { for (const n of names) { try { compose(['run', '--rm', '--no-deps', '-T', `${n}-migrate`]); } catch (e) { die(`migration of ${n} failed: ${String(e.stderr).slice(-600)}`); } } };
const runtime = ['internal-gateway', ...services, 'radius-api', 'radius', 'web', 'gateway', 'website', 'onesa'];
// A release meets bundles that are on sale already, and its migrations change them. So a new database first gets the ledger's tables
// of the live version and the bundles, and only then the migrations of the version under test.
function catalogue() {
  if (/bundle_versions/.test(sql('prepaid', "SELECT to_regclass('bundle_versions')"))) return;
  try { compose(['run', '--rm', '--no-deps', '-T', '-v', `${join(lab, 'src/live/pasofi-backend/services/prepaid-access-service/migrations')}:/app/migrations:ro`, 'prepaid-access-migrate']); } catch (e) { die(`the ledger of the live version failed: ${String(e.stderr).slice(-600)}`); }
  sql('prepaid', `UPDATE bundle_versions SET published=true WHERE id LIKE 'unlimited-%';
   INSERT INTO bundle_versions(id,price_minor,currency,byte_limit,validity_seconds,published,allowance_type) VALUES
    ('mini',50,'USD',2000000000,259200,true,'metered'),('flex',100,'USD',5000000000,604800,true,'metered'),('week',300,'USD',20000000000,604800,true,'metered'),('fortnight',500,'USD',35000000000,1209600,true,'metered'),('three-week-v1',800,'USD',55000000000,1814400,true,'metered'),('month-80gb-v1',1000,'USD',80000000000,2592000,true,'metered'),
    ('lab-day',50,'USD',500000000,86400,true,'metered'),('lab-3mb',50,'USD',3000000,86400,true,'metered'),('lab-2min',50,'USD',500000000,120,true,'metered'),('lab-5min',50,'USD',500000000,300,true,'metered'),
    ('lab-unlimited-day',50,'USD',NULL,86400,true,'time_only'),('lab-unlimited-2min',50,'USD',NULL,120,true,'time_only') ON CONFLICT DO NOTHING;`);
  // A live version that already sells several phones per bundle has set the numbers before these bundles were here.
  const numbers = join(lab, 'src/live/pasofi-backend/services/prepaid-access-service/migrations/056_phones_per_bundle.sql');
  if (existsSync(numbers)) sql('prepaid', /UPDATE bundle_versions b SET phones=[\s\S]*?;/.exec(readFileSync(numbers, 'utf8'))[0]);
}
function seed() {
  const all = Object.values(sites);
  sql('prepaid', all.map(s => `INSERT INTO sales_locations(id,name,enabled) VALUES('${s.siteId}','${s.name}',true) ON CONFLICT DO NOTHING;`).join('\n'));
  sql('network', all.map(s => `INSERT INTO radius_nas(id,site_id,client_name,enabled,site_name,login_url) VALUES('${s.nasId}','${s.siteId}','${s.client}',true,'${s.name}','https://login.pasofi.mobile.onesa.eu/login') ON CONFLICT DO NOTHING;`).join('\n'));
  sql('prepaid', ['agent_inventory', 'agent_stock'].map(t => `INSERT INTO ${t}(agent_id,bundle_id,quantity) SELECT '${agent}',id,100 FROM bundle_versions WHERE published ON CONFLICT DO NOTHING;`).join('\n'));
  sql('identity', Object.entries(staff).map(([role, p]) => `INSERT INTO staff_users(id,email,display_name,password_hash,status,role,site_ids) VALUES('${p.id}','${role}@lab.pasofi.test','Lab ${role}','onesa-lab-managed-only','approved','${role}',ARRAY[${role === 'admin' ? '' : all.map(s => `'${s.siteId}'`)}]::uuid[]) ON CONFLICT DO NOTHING;
   INSERT INTO staff_onesa_bindings(issuer,subject,staff_id) VALUES('${onesa.recordIssuer}','${p.subject}','${p.id}') ON CONFLICT DO NOTHING;`).join('\n'));
}
async function routerReady(site, limit = 500) {
  const s = sites[site];
  for (const end = Date.now() + limit * 1000; spawnSync('docker', ['exec', s.container, 'test', '-f', '/run/ready']).status;) { if (Date.now() > end || !running(s.container)) die('the router did not start, see: docker logs ' + s.container); await wait(1); }
}
function routerVersion(site, which, v) { const t = docker(['exec', sites[site].container, 'sh', '/lab/router/version.sh', which, v]).trim(); if (!/Done|pasofi-/.test(t)) die(t); return t; }
function vouchers(bundle, count = 1) {
  return docker(['exec', '-i', '-e', 'LAB_INPUT', `${project}-prepaid-access-1`, 'node', '--input-type=module'], { input: readFileSync(join(lab, 'tools/voucher.mjs')), env: { ...env, LAB_INPUT: JSON.stringify({ password: secret('postgres_password'), agent, siteId: here.siteId, bundle, count }) } }).trim().split('\n');
}
const commands = {
  async start(which) {
    if (running(`${project}-gateway-1`) && running(sites.K0.container)) { console.log('The lab is already running.'); return commands.status(); }
    if (['now', 'live'].some(v => !existsSync(join(lab, 'build', v, 'pages-G0')))) die('First run ./build.sh');
    if (!existsSync(routerImage)) die('First run ./get-router.sh');
    mkdirSync(state, { recursive: true }); await prepare();
    const old = existsSync(join(state, 'state.json')) ? readState() : null;
    const want = which ? { known: which === 'live' ? 'off' : 'on', phones: which === 'live' ? 'off' : 'on', versions: Object.fromEntries(Object.keys(parts).map(p => [p, which])) } : old ?? { known: 'on', phones: 'on', versions: Object.fromEntries(Object.keys(parts).map(p => [p, 'now'])) };
    save(want); render(want); await pull(); docker(['volume', 'create', '--label', 'eu.onesa.product=pasofi-router-lab', volume]);
    compose(['up', '-d', '--no-deps', 'postgres', 'router']); say('database and router are starting'); await healthy(['postgres']);
    catalogue(); migrate(services); say('migrations done'); seed();
    compose(['up', '-d', '--no-deps', ...runtime]); await healthy(runtime); say('services, FreeRADIUS, gateways and websites are ready');
    await routerReady('K0'); say('router is up'); for (const w of ['pages', 'settings']) say(routerVersion('K0', w, want.versions[w]));
    commands.status(); say('READY');
  },
  stop(all) {
    if (!existsSync(file)) return console.log('The lab was never started.');
    compose(['--profile', '*', 'down', '--timeout', '5']); console.log('stopped');
    if (all) { spawnSync('docker', ['volume', 'rm', volume], { stdio: 'ignore' }); console.log('people and bundles are forgotten'); }
    if (all === 'all') { rmSync(state, { recursive: true, force: true }); console.log('secrets and the prepared router are gone too; the next start takes longer'); }
  },
  status() {
    const s = readState(), old = Object.entries(s.versions).filter(([, v]) => v === 'live').map(([p]) => p);
    console.log(`known phones: ${s.known}, phones per bundle: ${s.phones ?? 'off'}.  Versions: ${old.length === 0 ? 'everything under test' : old.length === Object.keys(parts).length ? 'everything live' : 'under test, but live: ' + old.join(', ')}  (under test ${readFileSync(join(lab, 'src/now/.commit'), 'utf8').slice(0, 8)}, live ${readFileSync(join(lab, 'src/live/.commit'), 'utf8').slice(0, 8)})`);
    console.log(compose(['ps', '-a', '--format', '{{.Service}}: {{.Status}}']).trim().split('\n').join('\n')); if (running(here.container)) { console.log('signed in at the router:'); inRouter('sh', '-c', '. /lab/router/lib.sh; act'); }
    process.stdout.write('router control (K0 a, G0 b; 200 is good): ' + docker(['exec', '-i', `${project}-network-1`, 'node'], { input: readFileSync(join(lab, 'tools/rest-check.js')) }).trim().replaceAll('\n', ', ') + '\n');
  },
  parts() { for (const [p, t] of Object.entries(parts)) console.log(`${p.padEnd(17)} ${readState().versions[p].padEnd(5)} ${t}`); },
  bundles() { process.stdout.write(sql('prepaid', "SELECT id, coalesce(byte_limit::text,'unlimited') AS bytes, validity_seconds AS seconds, price_minor AS cents FROM bundle_versions WHERE published ORDER BY id LIKE 'lab%' DESC, id;")); },
  voucher(bundle = 'lab-day', count = '1') { console.log(vouchers(bundle, Number(count)).join('\n')); },
  phone(n, ...a) { if (!(n >= 1 && n <= 250)) die('phone 1 to 250'); inRouter('sh', '/lab/router/phone.sh', n, ...a); },
  guest(n, what = 'lab-day', ...a) {
    const actions = ['open', 'enter', 'others', 'connect', 'state', 'disconnect', 'forget', 'redeem', 'join', 'api'];
    if (actions.includes(what)) return inRouter('python3', '/lab/router/guest.py', n, what, ...a);
    const [code] = vouchers(what); inRouter('sh', '-c', `[ -e /var/run/netns/p${n} ] || sh /lab/router/phone.sh ${n} new; python3 /lab/router/guest.py ${n} join ${code}`);
  },
  async crowd(first, last, bundle = 'lab-day') {
    const list = []; for (let n = Number(first); n <= Number(last); n++) list.push(n); if (!list.length || list.length > 30) die('1 to 30 phones');
    const codes = vouchers(bundle, list.length); let next = 0;
    await Promise.all([1, 2, 3, 4].map(async () => { while (next < list.length) { const i = next++; await new Promise(r => { const p = spawn('docker', ['exec', here.container, 'sh', '-c', `sh /lab/router/phone.sh ${list[i]} new; rm -f /run/guest-p${list[i]}.json; python3 /lab/router/guest.py ${list[i]} join ${codes[i]}`], { stdio: 'inherit' }); p.on('exit', r); }); } }));
    say(`${list.length} phones done`);
  },
  online(first, last, seconds = '100') { inRouter('sh', '-c', `for n in $(seq ${Number(first)} ${Number(last)}); do sh /lab/router/phone.sh $n online ${Number(seconds)} & done; wait`); },
  dropout(n, seconds = '20') { inRouter('sh', '-c', `sh /lab/router/phone.sh ${n} off; sleep ${seconds}; sh /lab/router/phone.sh ${n} on; sh /lab/router/phone.sh ${n} online 60`); },
  power(how) { if (!['cut', 'off', 'on'].includes(how)) die('cut, off or on'); inRouter('sh', '/lab/router/boot.sh', how); },
  line(...a) { inRouter('sh', '/lab/router/line.sh', ...a); },
  async known(mode) { if (!['off', 'learn', 'on'].includes(mode)) die('off, learn or on'); const s = readState(); s.known = mode; save(s); render(s); compose(['up', '-d', '--no-deps', 'radius-api']); await healthy(['radius-api']); say(`PASOFI_KNOWN_PHONES=${mode}`); },
  async phones(mode) { if (!['off', 'learn', 'on'].includes(mode)) die('off, learn or on'); const s = readState(); s.phones = mode; save(s); render(s); compose(['up', '-d', '--no-deps', 'prepaid-access']); await healthy(['prepaid-access']); say(`PASOFI_PHONES_PER_BUNDLE=${mode}`); },
  async set(...a) {
    const v = a.pop(), names = a.includes('all') ? Object.keys(parts) : a; if (!['now', 'live'].includes(v) || !names.length || names.some(p => !parts[p])) die('./lab set PART... now|live   parts: all ' + Object.keys(parts).join(' '));
    const s = readState(); for (const p of names) s.versions[p] = v; if (names.includes('settings') && a.includes('all')) s.known = v === 'now' ? 'on' : 'off'; save(s); render(s);
    if (v === 'now') migrate(names.filter(n => services.includes(n)));
    const map = { portal: 'gateway', site: 'website' }, touched = [...new Set(names.filter(n => !['pages', 'settings'].includes(n)).map(n => map[n] ?? n))]; if (a.includes('all') && !touched.includes('radius-api')) touched.push('radius-api');
    if (touched.length) { compose(['up', '-d', '--no-deps', ...touched]); await healthy(touched); say(`${touched.join(', ')}: ${v}`); }
    for (const site of Object.keys(sites)) if (running(sites[site].container)) for (const w of ['pages', 'settings']) if (names.includes(w)) say(`${site} ${routerVersion(site, w, v)}`);
  },
  // The release tool runs every migration of the new version before it replaces the first service.
  'migrate-now'() { const s = readState(); render({ ...s, versions: { ...s.versions, ...Object.fromEntries(services.map(n => [n, 'now'])) } }); migrate(services); render(s); say('all migrations of the version under test are done, nothing was replaced'); },
  freetime(seconds) { const t = Number(seconds); if (!(t >= 10 && t <= 3600)) die('10 to 3600 seconds'); inRouter('sh', '-c', `. /lab/router/lib.sh; ros "/ip hotspot profile set [find name=pfi-guest20] trial-uptime-limit=${t}s; /ip hotspot user profile set [find name=pasofi-welcome] session-timeout=${t}s"; ros ":put (\\"free time \\" . [/ip hotspot profile get [find name=pfi-guest20] trial-uptime-limit])"`); },
  who() { inRouter('sh', '-c', '. /lab/router/lib.sh; act'); }, hosts() { inRouter('sh', '-c', '. /lab/router/lib.sh; hosts'); },
  log(n = '25') { inRouter('sh', '-c', `. /lab/router/lib.sh; hslog ${Number(n)}`); }, ros(text) { inRouter('sh', '-c', '. /lab/router/lib.sh; ros "$1"', 'sh', text); },
  sql(name, text) { process.stdout.write(sql(name, text)); },
  'known-phones'() { process.stdout.write(sql('network', "SELECT left(encode(phone_hash,'hex'),8) AS phone, left(customer_id::text,8) AS customer, right(site_id::text,1) AS site, connected_at FROM known_phones ORDER BY connected_at;")); },
  mail(to = '') { show(['exec', `${project}-onesa-1`, 'node', '-e', `process.env.NODE_TLS_REJECT_UNAUTHORIZED='0';fetch('https://127.0.0.1/lab/mailbox?to=${encodeURIComponent(to)}').then(async r=>console.log(r.status,await r.text()))`]); },
  logs(name, n = '60') { show(['logs', '--tail', n, { router: sites.K0.container, 'router-g0': sites.G0.container }[name] ?? `${project}-${name}-1`]); },
  async site2(how) {
    if (how === 'stop') { compose(['--profile', 'site2', 'rm', '-sf', 'router-g0']); return console.log('the second router is gone'); }
    const s = readState(); render(s); compose(['--profile', 'site2', 'up', '-d', '--no-deps', 'router-g0']); say('second router is starting'); await routerReady('G0'); for (const w of ['pages', 'settings']) say('G0 ' + routerVersion('G0', w, s.versions[w]));
  },
};
if (!commands[cmd]) { console.log(help); process.exit(cmd ? 1 : 0); }
try { await commands[cmd](...args); } catch (e) { die(String(e.stderr || e.message).slice(-1500)); }
