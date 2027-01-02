import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const [on, off, readme, security] = await Promise.all(['known-phones-on.rsc', 'known-phones-off.rsc', 'README.md', '../../commissioning/guest-security.mjs'].map(read));
/** Commands without comments and quoted text. */
const commands = script => script.replace(/^#.*$/gm, '').replace(/"(?:[^"\\]|\\.)*"/g, '""');
const line = (script, start) => script.split('\n').find(text => text.startsWith(start));
const logout = line(on, ':local logout ');

test('both scripts run only at the router the owner named, and check everything first', () => {
  for (const script of [on, off]) {
    assert.match(script, /^:global pasofiRouter$/m);
    assert.match(script, /:if \(\$pasofiRouter != "K0" and \$pasofiRouter != "G0"\) do=\{ :error \(\$stop \. "first say which router this is/);
    assert.match(script, /:typeof \[:find \$name \("-" \. \$pasofiRouter \. "\."\)\]\] != "num"\) do=\{ :error \(\$stop \. "this router is "/);
    assert.match(script, /^:local p \[\/ip hotspot profile find where dns-name="login\.pasofi\.mobile\.onesa\.eu"\]$/m);
    const change = commands(script).search(/ (?:set|remove|add) \$?[a-z[]/), refusals = [...commands(script).matchAll(/:error \(\$stop/g)].map(match => match.index);
    assert.ok(refusals.length >= 4 && refusals.every(index => index < change));
    // The old values are read aloud before the first change.
    assert.ok(commands(script).lastIndexOf(':put ("" . $name') < change);
  }
  assert.ok(commands(on).match(/:error \(\$stop/g).length >= 10);
  for (const check of ['one enabled HotSpot with profile', 'unexpected login-by', 'does not ask RADIUS', 'set the RADIUS timeout to 3s first', 'user profile of its own for free time', 'one Netwatch entry that re-binds RADIUS', 'already has another on-logout script']) assert.ok(on.includes(check), check);
});

test('the router asks by address, keeps HTTPS and the free time, and never offers a plain login', () => {
  assert.match(on, /^\/ip hotspot profile set \$p login-by=mac,https,trial mac-auth-mode=mac-as-username mac-auth-password=""$/m);
  assert.match(off, /^\/ip hotspot profile set \$p login-by=https,trial$/m);
  for (const script of [on, off]) assert.doesNotMatch(script, /http-pap|http-chap|cookie|http,/);
  // The commissioning check knows exactly this method, and no other, beside HTTPS and free time.
  assert.match(security, /'https', 'trial', 'mac'/);
});

test('only phones that are not signed in are forgotten, after a session and when the line is back', () => {
  for (const [, text] of on.matchAll(/host remove \[find where ([^\]]*)\]/g)) assert.match(text, /^(?:mac-address=\\\$a and )?!authorized and !bypassed$/);
  // Ending free time because a bundle signs in is a "user request". Forgetting the phone in that
  // second would break the sign-in and show RouterOS's own page (tried on a virtual router).
  assert.match(logout, /:local a \\\$\\"mac-address\\"; :if \(\\\$cause != \\"user request\\"\) do=\{:delay 1s; \/ip hotspot host remove/);
  assert.match(on, /:foreach u in=\{"default";\$trial\} do=\{ \/ip hotspot user profile set \[find where name=\$u\] on-logout=\$logout \}/);
  // Five connections at a slow router need longer than two minutes to settle: 0, 45, 120, 210 and 300 seconds.
  assert.match(on, /^:local own \(\$mark \. "\\r\\n" \. \$forget\)$/m);
  assert.match(on, /^:foreach s in=\{45;75;90;90\} do=\{ :set own \(\$own \. "\\r\\n:delay " \. \$s \. "s\\r\\n" \. \$forget\) \}$/m);
  // Text from an older version of this script is replaced, and a second run writes nothing.
  assert.match(on, /^:local want \(\[:pick \$up 0 \[:find \(\$up \. \$mark\) \$mark\]\] \. \$own\)$/m);
  assert.match(on, /^:if \(\$up != \$want\) do=\{ \/tool netwatch set \$w up-script=\$want \}$/m);
});

test('undo takes back exactly what was added', () => {
  assert.equal(line(off, ':local logout '), logout);
  assert.ok(on.includes('"\\r\\n# PasoFi known phones"') && off.includes(':find $up "\\r\\n# PasoFi known phones"'));
  assert.match(off, /:foreach u in=\[\/ip hotspot user profile find where on-logout=\$logout\] do=\{ \/ip hotspot user profile set \$u on-logout="" \}/);
  assert.match(off, /up-script=\[:pick \$up 0 \$cut\]/);
});

test('nothing but the three named settings is written, and nobody is cut off', () => {
  for (const script of [on, off]) {
    assert.ok(Buffer.byteLength(script) < 4500);
    assert.match(script, /^[\x20-\x7e\n]+$/);
    const writes = [...commands(script).matchAll(/(\/[a-z][a-z0-9 /-]*?) (add|set|remove|enable|disable|move|reset|flush|import|run|unset)\b/g)].map(match => `${match[1]} ${match[2]}`);
    assert.deepEqual([...new Set(writes)].sort(), ['/ip hotspot profile set', '/ip hotspot user profile set', '/tool netwatch set']);
    assert.doesNotMatch(commands(script), /fetch|\/file|\/system (?!identity get)|device-mode|reboot|firewall|scheduler|:execute|active|export|backup/);
  }
});

test('the steps name both routers and the files that are there', () => {
  for (const text of [':global pasofiRouter "K0"', ':global pasofiRouter "G0"', '/import file-name=known-phones-on.rsc verbose=no', '/import file-name=known-phones-off.rsc verbose=no', 'Nothing changed', 'login-by=https,trial']) assert.ok(readme.includes(text), text);
  // Settings saved on K0 only: on G0 saving hangs the router.
  assert.match(readme, /K0 only/); assert.match(readme, /Never on G0/);
});
