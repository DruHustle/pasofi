import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { onesaAppSite, onesaOtherSites, signinPassthroughNames } from '../../../infra/production/vercel-config.mjs';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const [app, others, remove, signin, readme, inventoryText] = await Promise.all(['onesa-access-add.rsc', 'onesa-access-add-others.rsc',
  'onesa-access-remove.rsc', '../sign-in-access/sign-in-access-add.rsc', 'README.md', '../free-access/onesa-hosts.json'].map(read));
const inventory = JSON.parse(inventoryText);
const quoted = text => [...text.matchAll(/"([^"]+)"/g)].map(match => match[1]);
const list = (script, name) => quoted(script.match(new RegExp(`^:local ${name} \\{(.+)\\}$`, 'm'))[1]);
const tag = script => script.match(/^:local tag "(.+)"$/m)[1];
/** Commands without comments and quoted text. */
const commands = script => script.replace(/^#.*$/gm, '').replace(/"(?:[^"\\]|\\.)*"/g, '""');

test('step 1 leads only the PasoFi site to the gateway, step 2 exactly the other names the gateway answers', () => {
  assert.deepEqual(list(app, 'names'), [onesaAppSite]);
  assert.deepEqual(list(others, 'names'), onesaOtherSites);
  const all = [onesaAppSite, ...onesaOtherSites];
  assert.equal(new Set(all).size, 23);
  for (const name of all) assert.ok(readme.includes(`\`${name}\``), name);
  assert.deepEqual(inventory.sitesWithoutBundle.steps.map(step => step.names), [[onesaAppSite], onesaOtherSites]);
});

test('no name is a pattern, an internal page, a name the router or the sign-in entries answer, or the portal itself', () => {
  const kept = [...signinPassthroughNames, 'hotspot.pasofi.mobile.onesa.eu', 'login.pasofi.mobile.onesa.eu', 'wifi.pasofi.mobile.onesa.eu', 'api.pasofi.mobile.onesa.eu'];
  for (const name of [...list(app, 'names'), ...list(others, 'names')]) {
    assert.match(name, /^(?:[a-z-]+\.)*onesa\.eu$/);
    assert.doesNotMatch(name, /portainer|infrastructure|collector|staging|preview|dev|test/);
    assert.ok(!kept.includes(name), name);
  }
});

test('both steps are the same script apart from the names, their comment and the first line', () => {
  const body = script => script.replace(/^# PasoFi without a bundle, step .+$/m, '').replace(/^:local (?:tag|names) .+$/gm, '');
  assert.equal(body(app), body(others));
});

test('every check comes before the first change, and a failed run leaves none of its entries', () => {
  for (const add of [app, others]) {
    const change = add.indexOf('/ip dns static add');
    assert.equal(add.split('/ip dns static add').length, 2);
    const checks = [...add.matchAll(/:error \(?"Nothing changed: /g)].map(match => match.index);
    assert.equal(checks.length, 3);
    assert.ok(checks.every(index => index < change));
    assert.match(add, /^:local gateway 92\.5\.170\.138$/m);
    assert.match(add, /walled-garden ip find where action=accept protocol=tcp dst-port="443" dst-address=\$gateway disabled=no\]\] = 0\)/);
    assert.match(add, /dns static find where name=\$n comment!=\$tag\]\] != 0\)/);
    const undo = add.indexOf('/ip dns static remove [find where comment=$tag]; :error ("Undone: ');
    assert.ok(undo > change);
  }
});

test('the entries are aliases, so the router also answers IPv6 and HTTPS record questions itself', () => {
  for (const add of [app, others]) {
    assert.match(add, /\/ip dns static add name=\$n type=CNAME cname=\$portal ttl=5m comment=\$tag \}/);
    assert.match(add, /^:local portal "hotspot\.pasofi\.mobile\.onesa\.eu"$/m);
    assert.doesNotMatch(add, /match-subdomain|regexp|cloudflare-ech|\*/);
  }
});

test('undo removes only the entries of these two steps, never the sign-in entries', () => {
  assert.deepEqual(list(remove, 'tags'), [tag(app), tag(others)]);
  assert.equal(new Set([tag(app), tag(others), tag(signin)]).size, 3);
  assert.deepEqual([...remove.matchAll(/\bremove \[[^\]]*\]/g)].map(match => match[0]), ['remove [find where comment=$tag]']);
  // The two commands the owner copies from the page.
  const shown = readme.match(/print where comment~"(.+)"/)[1];
  for (const comment of [tag(app), tag(others)]) assert.ok(comment.includes(shown));
  assert.ok(!tag(signin).includes(shown));
  assert.ok(readme.includes(`/ip dns static remove [find where comment="${tag(others)}"]`));
  for (const step of inventory.sitesWithoutBundle.steps) assert.ok(readme.includes(`\`${step.routerScript}\``));
});

test('nothing but static DNS is changed, and the scripts stay small', () => {
  for (const script of [app, others, remove]) {
    assert.ok(Buffer.byteLength(script) < 2000);
    assert.match(script, /^[\x20-\x7e\n]+$/);
    const writes = [...commands(script).matchAll(/(\/[a-z][a-z0-9 /-]*?) (add|set|remove|enable|disable|move|reset|flush|import|run)\b/g)].map(match => match[1]);
    assert.deepEqual([...new Set(writes)], ['/ip dns static']);
    assert.doesNotMatch(commands(script), /fetch|\/file|\/system|\/tool|device-mode|reboot|firewall|scheduler|:execute/);
  }
});
