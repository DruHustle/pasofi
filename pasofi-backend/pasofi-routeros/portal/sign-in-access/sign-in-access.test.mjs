import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { onesaAppSite, onesaOtherSites, signinPassthroughNames } from '../../../infra/production/vercel-config.mjs';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const [add, remove, readme, gateway, inventory] = await Promise.all(['sign-in-access-add.rsc', 'sign-in-access-remove.rsc', 'README.md',
  '../../../infra/production/gateway/vercel-entrypoint.sh', '../free-access/onesa-hosts.json'].map(read));
const names = [...add.match(/^:local names \{(.+)\}$/m)[1].matchAll(/"([^"]+)"/g)].map(match => match[1]);
const tag = /^:local tag (".+")$/m;
/** Commands without comments and quoted text. */
const commands = script => script.replace(/^#.*$/gm, '').replace(/"(?:[^"\\]|\\.)*"/g, '""');

test('the routers lead exactly the names that the gateway passes on', () => {
  const passed = [...gateway.matchAll(/^ {4}(\S+) \1:443;$/gm)].map(match => match[1]);
  assert.deepEqual(names, ['auth.onesa.eu', 'cdn.auth0.com']);
  assert.deepEqual(names, passed);
  assert.deepEqual(names, signinPassthroughNames);
  assert.deepEqual(JSON.parse(inventory).signInAfterFreeTime.names, names);
  for (const name of names) assert.ok(readme.includes(`| \`${name}\` |`), name);
  // The sites that the gateway answers itself have their own scripts and are never handed on.
  for (const name of [onesaAppSite, ...onesaOtherSites]) assert.ok(!names.includes(name), name);
});

test('every check comes before the first change', () => {
  const change = add.indexOf('/ip dns static add');
  assert.equal(add.split('/ip dns static add').length, 2);
  const checks = [...add.matchAll(/:error \(?"Nothing changed: /g)].map(match => match.index);
  assert.equal(checks.length, 3);
  assert.ok(checks.every(index => index < change));
  assert.ok(add.indexOf(':error ("Not finished: ') > change);
  assert.match(add, /^:local gateway 92\.5\.170\.138$/m);
  assert.match(add, /walled-garden ip find where action=accept protocol=tcp dst-port="443" dst-address=\$gateway disabled=no\]\] = 0\)/);
  assert.match(add, /dns static find where name=\$n comment!=\$tag\]\] != 0\)/);
});

test('the entries are aliases, so the router also answers IPv6 and HTTPS record questions itself', () => {
  assert.match(add, /\/ip dns static add name=\$n type=CNAME cname=\$portal ttl=5m comment=\$tag \}/);
  assert.match(add, /^:local portal "hotspot\.pasofi\.mobile\.onesa\.eu"$/m);
  assert.doesNotMatch(add, /match-subdomain|regexp|cloudflare-ech/);
});

test('undo removes only entries with the shared comment', () => {
  assert.equal(add.match(tag)[1], remove.match(tag)[1]);
  assert.ok(readme.includes(`comment=${add.match(tag)[1]}`));
  assert.deepEqual([...remove.matchAll(/\bremove \[.*$/gm)].map(match => match[0]), ['remove [find where comment=$tag]']);
});

test('nothing but static DNS is changed, and the scripts stay small', () => {
  for (const script of [add, remove]) {
    assert.ok(Buffer.byteLength(script) < 2000);
    assert.match(script, /^[\x20-\x7e\n]+$/);
    const writes = [...commands(script).matchAll(/(\/[a-z][a-z0-9 /-]*?) (add|set|remove|enable|disable|move|reset|flush|import|run)\b/g)].map(match => match[1]);
    assert.deepEqual([...new Set(writes)], ['/ip dns static']);
    assert.doesNotMatch(commands(script), /fetch|\/file|\/system|\/tool|device-mode|reboot|firewall|scheduler|:execute/);
  }
});
