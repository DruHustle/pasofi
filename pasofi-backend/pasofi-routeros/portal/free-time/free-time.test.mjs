import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const names = ['free-time-on.rsc', 'free-time-log.rsc', 'free-time-off.rsc', 'speed-server-access.rsc', 'speed-server-access-off.rsc'];
const [on, log, off, access, accessOff, readme, policy, server] = await Promise.all([...names, 'README.md', '../welcome/trial-policy.rsc', '../../../infra/free-time/free-time-server.py'].map(read));
/** Commands without comments and quoted text. */
const commands = script => script.replace(/^#.*$/gm, '').replace(/"(?:[^"\\]|\\.)*"/g, '""');
/** A RouterOS text in quotes as the router keeps it. */
const unquote = text => text.replace(/\\(["$\\])/g, '$1');
const line = (script, start) => script.split('\n').find(text => text.startsWith(start));

/** What the test of the router does with an answer: its condition, read from the script and computed here. */
function decides(script, code, uptimeMinutes) {
  const [, low, high, calm] = /:local low (\d+); :local high (\d+); :local calm (\d+)m$/m.exec(script).map(Number);
  const ask = unquote(line(script, ':local ask ').replace(/" \. \$(low|high|calm) \. "/g, (_, name) => `<${name}>`));
  assert.match(ask, /:local m \(\[:tonum \$"http-status-code"\] - 900\); :if \(\$m >= <low> and \$m <= <high> and \[\/system resource get uptime\] >= <calm>\) do=\{"\)$/);
  const minutes = code - 900;
  return minutes >= low && minutes <= high && uptimeMinutes >= calm ? minutes : null;
}

test('the log-only script is the same file with one word changed, and that word stops every change', () => {
  const differ = on.split('\n').map((text, index) => [text, log.split('\n')[index]]).filter(([a, b]) => a !== b);
  assert.deepEqual(differ.slice(1), [[':local change true', ':local change false']]);
  assert.ok(differ.length === 2 && differ[0].every(text => text.startsWith('#')));
  assert.equal(on.split('\n').length, log.split('\n').length);
  // The only write to the free time sits in $set, and the log-only script puts another text there.
  assert.equal(on.match(/trial-uptime-limit=/g).length, 1);
  assert.match(line(on, ':local set '), /trial-uptime-limit=/);
  assert.match(on, /^:if \(!\$change\) do=\{ :set set ":local w /m);
});

test('only the answers 902 to 910 change something, each to its own number of minutes', () => {
  for (let minutes = 2; minutes <= 10; minutes++) assert.equal(decides(on, 900 + minutes, 60), minutes);
  for (const code of [0, 200, 204, 302, 404, 503, 900, 901, 911, 950, 99999]) assert.equal(decides(on, code, 60), null, code);
  const set = unquote(line(on, ':local set '));
  assert.ok(set.includes(':if ($old != ($m * 1m)) do={/ip hotspot profile set $p trial-uptime-limit=($m * 1m);'), 'writes only another value');
});

test('nothing changes in the first ten minutes after a restart', () => {
  assert.equal(decides(on, 905, 9.9), null);
  assert.equal(decides(on, 905, 10), 5);
});

test('one question a minute to the speed server of this site, and the server answers the same numbers', () => {
  for (const script of [on, log]) {
    assert.match(script, /^:local servers \{"K0"=10\.77\.254\.1;"G0"=10\.77\.254\.4\}$/m);
    assert.match(script, /^:local port 8110; :local every 1m; :local low 2; :local high 10; :local calm 10m$/m);
    const added = script.match(/^\/tool netwatch add comment="[^"]*"/gm);
    assert.deepEqual(added, ['/tool netwatch add comment="PasoFi speed server: try"', '/tool netwatch add comment="PasoFi free time: ask the speed server"']);
    assert.match(line(script, added[1]), /host=\$server port=\$port type=http-get interval=\$every timeout=10s thr-http-time=10s startup-delay=1m test-script=\(\$ask \. \$set\)$/);
    // The first one only tries whether the port answers, and is gone again whatever the answer is.
    const tried = script.indexOf(added[0]), removed = script.indexOf('/tool netwatch remove [find where comment="PasoFi speed server: try"]', tried);
    assert.ok(tried < removed && removed < script.indexOf('does not answer this router'));
  }
  assert.match(server, /^ {4}low=2, high=10, /m);
  assert.match(server, /900 \+ m if m else 503/);
});

test('all scripts run only at the router the owner named, and check everything first', () => {
  for (const [name, script, change] of [[names[0], on, '/tool netwatch remove [find where comment~""]'], [names[1], log, '/tool netwatch remove [find where comment~""]'], [names[2], off, '/tool netwatch remove'], [names[3], access, 'remove [find'], [names[4], accessOff, '/ip firewall filter remove']]) {
    assert.match(script, /^:global pasofiRouter$/m);
    assert.match(script, /:error \(\$stop \. "this router is "/);
    const text = commands(script), first = text.indexOf(change), refusals = [...text.matchAll(/:error \(\$stop/g)].map(match => match.index);
    assert.ok(first > 0 && refusals.length >= 3 && refusals.every(index => index < first), name);
    assert.ok(text.indexOf(':put (""') > 0 && script.indexOf(':put ("Before: ') < script.lastIndexOf(':put ("Done: '), name);
  }
  for (const script of [on, log, off]) assert.match(script, /^:local p \[\/ip hotspot profile find where dns-name="login\.pasofi\.mobile\.onesa\.eu"\]$/m);
});

test('every script also removes the three entries of the earlier version, and undo gives ten minutes back', () => {
  assert.match(policy, /trial-uptime-limit=10m/);
  assert.match(off, /^:if \(\[\/ip hotspot profile get \$p trial-uptime-limit\] != 10m\) do=\{ \/ip hotspot profile set \$p trial-uptime-limit=10m \}$/m);
  for (const script of [on, log, off]) assert.match(script, /^\/tool netwatch remove \[find where comment~"\^PasoFi free time:"\]$/m);
  const earlier = ['PasoFi free time: any answer', 'PasoFi free time: slow line', 'PasoFi free time: fast line'];
  for (const comment of [...earlier, 'PasoFi free time: ask the speed server']) assert.match(comment, /^PasoFi free time:/);
});

test('the router may ask the speed server, and guests may not borrow its address', () => {
  assert.match(access, /^:local ours \(\{"K0"=10\.77\.254\.2;"G0"=10\.77\.254\.5\}->\$pasofiRouter\)$/m);
  assert.match(access, /^:local server \(\{"K0"=10\.77\.254\.1;"G0"=10\.77\.254\.4\}->\$pasofiRouter\)$/m);
  assert.deepEqual(access.match(/^add .*$/gm), [
    'add chain=output action=accept out-interface=$link src-address=$ours dst-address=$server protocol=tcp dst-port=8110 comment="PasoFi speed server: question"',
    'add chain=input action=accept in-interface=$link src-address=$server dst-address=$ours protocol=tcp src-port=8110 connection-state=established,related comment="PasoFi speed server: answers"',
    'add chain=forward action=drop out-interface=$link dst-address=$server protocol=tcp dst-port=8110 comment="PasoFi speed server: not for guests"',
    'add chain=pre-hs-input action=reject reject-with=tcp-reset protocol=tcp dst-port=64874 hotspot=auth comment="PasoFi speed server: no guest proxy"',
  ]);
  // Before the deny rules of infra/site-link/plan.mjs, which G0 must have.
  assert.match(access, /^:foreach c in=\{"output";"input";"forward";"pre-hs-input"\} do=\{$/m);
  assert.match(access, /^:if \(\$mine != \$top\) do=\{ move \$mine destination=\$top \}$/m);
  assert.match(access, /^:if \(\$pasofiRouter = "G0" and \(\$out = 0 or \$in = 0\)\) do=\{ :error \(\$stop \. /m);
  for (const script of [access, accessOff]) for (const [, which] of script.matchAll(/^(?:\/ip firewall filter )?remove (.*)$/gm)) assert.equal(which, '[find where comment~"^PasoFi speed server:"]');
  // Without its rules the router would go on asking in vain and keep its last number.
  assert.match(accessOff, /\/tool netwatch find where comment~"\^PasoFi free time:" and port=8110\]\] != 0\) do=\{ :error \(\$stop/);
});

test('nothing but the question, the free time and the own rules is written', () => {
  const allowed = { [names[2]]: ['/ip hotspot profile set', '/tool netwatch remove'], [names[3]]: [], [names[4]]: ['/ip firewall filter remove'] };
  for (const [index, script] of [on, log, off, access, accessOff].entries()) {
    assert.ok(Buffer.byteLength(script) < 4000, names[index]);
    assert.match(script, /^[\x20-\x7e\n]+$/);
    const writes = [...commands(script).matchAll(/(\/[a-z][a-z0-9 /-]*?) (add|set|remove|enable|disable|move|reset|flush|import|run|unset)\b/g)].map(match => `${match[1]} ${match[2]}`);
    for (const write of writes) assert.ok((allowed[names[index]] ?? ['/tool netwatch add', '/tool netwatch remove']).includes(write), `${names[index]}: ${write}`);
    // The routers' device mode refuses these.
    assert.doesNotMatch(script, /\/tool fetch|scheduler|bandwidth-test|\/file|reboot|:execute/);
  }
  for (const script of [on, log, off]) assert.doesNotMatch(script, /firewall/);
});

test('the steps name every script, the order, the posters and every message', () => {
  for (const text of [...names, ':global pasofiRouter "K0"', ':global pasofiRouter "G0"', 'poster', 'pasofi-free-time']) assert.ok(readme.includes(text), text);
  const order = ['infra/free-time/install.sh', '#update-a-running-guard', '/import file-name=speed-server-access.rsc', '/import file-name=free-time-log.rsc', '/import file-name=free-time-on.rsc'].map(text => readme.indexOf(text));
  assert.ok(order.every((place, index) => place > 0 && (!index || place > order[index - 1])), String(order));
  // Every refusal of a script stands in the table of messages.
  const refusals = [on, log, off, access, accessOff].flatMap(script => [...script.matchAll(/:error \(\$stop \. (.*)\) \}$/gm)].map(match => match[1]));
  assert.ok(new Set(refusals).size >= 9);
  for (const refusal of refusals) for (const [, part] of refusal.matchAll(/"([^"]*)"/g)) assert.ok(part.trim().length < 5 || readme.includes(part.trim()), `README.md does not explain: ${refusal}`);
});
