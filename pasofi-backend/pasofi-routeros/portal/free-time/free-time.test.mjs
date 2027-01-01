import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const [on, log, off, readme, policy] = await Promise.all(['free-time-on.rsc', 'free-time-log.rsc', 'free-time-off.rsc', 'README.md', '../welcome/trial-policy.rsc'].map(read));
/** Commands without comments and quoted text. */
const commands = script => script.replace(/^#.*$/gm, '').replace(/"(?:[^"\\]|\\.)*"/g, '""');

test('the trial run is the same script with one word changed, and that word stops every change', () => {
  const differ = on.split('\n').map((text, index) => [text, log.split('\n')[index]]).filter(([a, b]) => a !== b);
  assert.deepEqual(differ.slice(1), [[':local change true', ':local change false']]);
  assert.ok(differ.length === 2 && differ[0].every(text => text.startsWith('#')));
  assert.equal(on.split('\n').length, log.split('\n').length);
  // The only write to the free time sits in $write, and the trial run empties it.
  assert.deepEqual(on.match(/trial-uptime-limit=/g).length, 1);
  assert.match(on, /^:local write "\/ip hotspot profile set \\\$p trial-uptime-limit=\\\$want; "$/m);
  assert.match(on, /^:if \(!\$change\) do=\{ :set write ""; :set word "would be ";/m);
});

test('two minutes on a slow line, ten on a fast one, and nothing in between or on a dead line', () => {
  for (const text of [':local slowAvg 300ms; :local slowLoss 10; :local slowWait 3m', ':local fastAvg 150ms; :local fastLoss 3; :local fastWait 10m', ':local want 2m; ', ':local want 10m; ']) assert.ok(on.includes(text), text);
  assert.match(on, /\\\$status=\\"up\\" and \\\$held>=" \. \$fastWait/);
  assert.equal(on.match(/^\/tool netwatch add /gm).length, 3);
  assert.match(on, /thr-avg=\$slowAvg [^\n]*thr-loss-percent=\$slowLoss test-script=\$slow$/m);
  assert.match(on, /thr-avg=\$fastAvg [^\n]*thr-loss-percent=\$fastLoss test-script=\$fast$/m);
});

test('time without any answer is never slow time', () => {
  for (const script of [on, log]) {
    // The third test is down only when nothing comes back in ten seconds. Every other limit is out of reach.
    assert.match(script, /^\/tool netwatch add comment="PasoFi free time: any answer" host=\$probe type=icmp interval=\$every packet-count=10 packet-interval=100ms timeout=10s startup-delay=1m thr-avg=11s thr-max=11s thr-stdev=11s thr-jitter=11s thr-loss-percent=99$/m);
    // The line must answer now, and the waiting time begins with its first answer.
    assert.match(script, /^:local both ":local line \[\/tool netwatch get \[find where comment=\\"PasoFi free time: any answer\\"\]\]; :local back \(\\\$now-\[:totime \(\\\$line->\\"since\\"\)\]\); :if \(\\\$back<\\\$held\) do=\{:set held \\\$back\}; "$/m);
    assert.match(script, /^:local slow \(":local want 2m; " \. \$head \. "slow line\\"\] since\]\]\); " \. \$both \. ":if \(\\\$status=\\"down\\" and \(\\\$line->\\"status\\"\)=\\"up\\" and \\\$held>=" \. \$slowWait/m);
    // The times come from the router's clock. After a power cut it is late, and jumps when the line is back.
    assert.match(script, /^:local tail \(" and \[\/system resource get uptime\]>=" \. \$fastWait \. "\) do=\{/m);
    for (const which of ['Slow', 'Fast']) assert.match(script, new RegExp(`\\. \\$now${which} \\. \\$tail\\)$`, 'm'));
    assert.match(script, /^:local nowSlow \$now; /m); assert.match(script, /:set nowSlow \("\\\$held<" \. \(\$slowWait \+ \$every\)\)/);
  }
});

test('all scripts run only at the router the owner named, and check everything first', () => {
  for (const script of [on, log, off]) {
    assert.match(script, /^:global pasofiRouter$/m);
    assert.match(script, /:error \(\$stop \. "this router is "/);
    assert.match(script, /^:local p \[\/ip hotspot profile find where dns-name="login\.pasofi\.mobile\.onesa\.eu"\]$/m);
    const text = commands(script), change = text.indexOf('/tool netwatch remove'), refusals = [...text.matchAll(/:error \(\$stop/g)].map(match => match.index);
    assert.ok(refusals.length >= 3 && refusals.every(index => index < change));
    assert.ok(script.indexOf(':put ("Before: ') > 0 && script.indexOf(':put ("Before: ') < script.indexOf('/tool netwatch remove'));
  }
});

test('undo removes only these tests and gives the ten minutes of the policy back', () => {
  assert.match(policy, /trial-uptime-limit=10m/);
  assert.match(off, /^\/ip hotspot profile set \$p trial-uptime-limit=10m$/m);
  for (const script of [on, log, off]) for (const [, which] of commands(script.replaceAll('"^PasoFi free time:"', 'TAG')).matchAll(/netwatch remove \[find where ([^\]]*)\]/g)) assert.equal(which, 'comment~TAG');
  for (const comment of on.matchAll(/netwatch add comment="([^"]*)"/g)) assert.match(comment[1], /^PasoFi free time: (?:(?:slow|fast) line|any answer)$/);
});

test('nothing but the tests and the free time is written', () => {
  for (const script of [on, log, off]) {
    assert.ok(Buffer.byteLength(script) < 5000);
    assert.match(script, /^[\x20-\x7e\n]+$/);
    const writes = [...commands(script).matchAll(/(\/[a-z][a-z0-9 /-]*?) (add|set|remove|enable|disable|move|reset|flush|import|run|unset)\b/g)].map(match => `${match[1]} ${match[2]}`);
    for (const write of writes) assert.ok(['/tool netwatch add', '/tool netwatch remove', ...(script === off ? ['/ip hotspot profile set'] : [])].includes(write), write);
    // The routers' device mode refuses these.
    assert.doesNotMatch(script, /\/tool fetch|scheduler|bandwidth-test|\/file|reboot|firewall|:execute/);
  }
});

test('the steps name every script, the order and the posters', () => {
  for (const text of ['free-time-log.rsc', 'free-time-on.rsc', 'free-time-off.rsc', ':global pasofiRouter "K0"', ':global pasofiRouter "G0"', 'poster']) assert.ok(readme.includes(text), text);
  assert.ok(readme.indexOf('/import file-name=free-time-log.rsc') < readme.indexOf('/import file-name=free-time-on.rsc'));
});
