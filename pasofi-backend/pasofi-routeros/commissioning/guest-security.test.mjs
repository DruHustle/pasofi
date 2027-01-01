import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assessGuestSecurity, buildGuestSecurityCollector, parseGuestSecurityTranscript, validatePreloginPolicy } from './guest-security.mjs';

const baseline = JSON.parse(await readFile(new URL('./baseline.example.json', import.meta.url), 'utf8'));
const plan = {
  customer: { bridge: 'fixture-guest', interfaces: ['fixture-radio'] },
  hotspot: { name: 'fixture-hotspot', profile: 'fixture-https', origin: 'https://login.fixture.example.com', certificateName: 'fixture-cert' },
};
const ruleKeys = 'chain action in-interface out-interface in-interface-list out-interface-list src-address dst-address src-address-list dst-address-list protocol src-port dst-port hotspot connection-state connection-mark routing-mark jump-target disabled dynamic invalid'.split(' ');
const row = (keys, values) => ({ ...Object.fromEntries(keys.map(key => [key, ''])), ...values });
const rule = values => row(ruleKeys, { unreviewed: false, ...values });
function fixture() {
  return {
    complete: true,
    meta: { serial: baseline.router.serial, version: baseline.router.version, date: '2026-11-30', time: '12:00:00' },
    tables: {
      hotspots: [row('name interface profile disabled invalid'.split(' '), { name: plan.hotspot.name, interface: plan.customer.bridge, profile: plan.hotspot.profile })],
      profiles: [row('name login-by use-radius radius-accounting radius-interim-update ssl-certificate dns-name trial-uptime-limit trial-uptime-reset'.split(' '), {
        name: plan.hotspot.profile, 'login-by': 'https', 'use-radius': 'true', 'radius-accounting': 'true', 'radius-interim-update': '1m', 'ssl-certificate': 'fixture-cert', 'dns-name': 'login.fixture.example.com',
      })],
      bindings: [], walledHttp: [], walledIp: [],
      ipv4Filter: [
        rule({ chain: 'forward', action: 'accept', 'in-interface': 'fixture-guest', hotspot: 'auth' }),
        rule({ chain: 'forward', action: 'accept', 'out-interface': 'fixture-guest', hotspot: 'auth' }),
        rule({ chain: 'forward', action: 'drop', 'in-interface': 'fixture-guest' }),
        rule({ chain: 'forward', action: 'drop', 'out-interface': 'fixture-guest' }),
      ],
      ipv4Raw: [], ipv4Mangle: [], ipv4Nat: [], ipv6Filter: [], ipv6Raw: [], ipv6Mangle: [],
      bridges: [row('name disabled vlan-filtering'.split(' '), { name: 'fixture-guest', 'vlan-filtering': 'false' })],
      bridgePorts: [row('interface bridge disabled horizon'.split(' '), { interface: 'fixture-radio', bridge: 'fixture-guest' })],
      bridgeVlans: [], interfaceLists: [],
    },
    settings: {
      ipv6: { 'disable-ipv6': 'true', forward: 'true' },
      dns: { 'allow-remote-requests': 'false' }, proxy: { enabled: 'false' }, socks: { enabled: 'false' },
      bridgeSettings: { 'use-ip-firewall': 'false', 'use-ip-firewall-for-vlan': 'false' },
      localUsers: { nondefault: 0 },
    },
  };
}
const report = (snapshot, policy) => assessGuestSecurity(baseline, plan, snapshot, policy);
const has = (result, code, severity) => result.findings.some(finding => finding.code === code && (!severity || finding.severity === severity));
function transcript(snapshot) {
  const prefix = 'PASOFI_GUEST_SECURITY_V1:';
  return [prefix + 'meta:' + JSON.stringify(snapshot.meta),
    ...Object.entries(snapshot.tables).flatMap(([name, rows]) => [prefix + 'begin:' + name, ...rows.map(value => prefix + 'row:' + name + ':' + JSON.stringify(value)), prefix + 'end:' + name]),
    ...Object.entries(snapshot.settings).map(([name, value]) => prefix + 'setting:' + name + ':' + JSON.stringify(value)),
    ...(snapshot.complete ? [prefix + 'complete'] : []), '',
  ].join('\n');
}

test('narrow default-deny evidence is only a configuration candidate, never service qualification', () => {
  const result = report(parseGuestSecurityTranscript(transcript(fixture())));
  assert.equal(result.status, 'configuration-candidate');
  assert.equal(result.customerServiceQualified, false);
  assert.equal(result.liveChangesPerformed, false);
  assert.equal(result.physicalAcceptance, 'pending');
  assert.ok(result.remaining.includes('unpaid-vpn-and-protocol-denial'));
  assert.ok(result.remaining.includes('paid-expiry-revocation-and-outage'));
});

test('every omitted or unreadable required collection/setting fails closed', () => {
  for (const group of ['tables', 'settings']) for (const name of Object.keys(fixture()[group])) {
    for (const value of [undefined, null, 'unavailable']) {
      const snapshot = fixture(); snapshot[group][name] = value;
      const result = report(snapshot);
      assert.notEqual(result.status, 'configuration-candidate', `${group}.${name}`);
      assert.equal(result.customerServiceQualified, false);
      assert.ok(result.findings.some(item => item.severity === 'unknown'), `${group}.${name}`);
    }
  }
  for (const change of [s => { s.complete = false; }, s => { delete s.meta; }, s => { s.meta.serial = 'OTHERFIXTURE'; }, s => { s.meta.version = '7.26'; },
    s => { delete s.tables.ipv4Filter[0].unreviewed; }, s => { s.tables.ipv4Filter[0].disabled = 'unavailable'; }, s => { delete s.tables.ipv4Filter[0]['connection-state']; }]) {
    const snapshot = fixture(); change(snapshot);
    assert.notEqual(report(snapshot).status, 'configuration-candidate');
  }
  for (const name of ['ipv6', 'dns', 'proxy', 'socks', 'bridgeSettings']) for (const key of Object.keys(fixture().settings[name])) {
    for (const value of ['', 'unknown', 'unavailable', 0, null]) {
      const snapshot = fixture(); snapshot.settings[name][key] = value;
      assert.notEqual(report(snapshot).status, 'configuration-candidate', `${name}.${key}=${value}`);
    }
  }
});

test('partial, duplicated, malformed or mixed collection transcripts cannot appear complete', () => {
  const full = transcript(fixture());
  assert.equal(parseGuestSecurityTranscript(full.replace(/PASOFI_GUEST_SECURITY_V1:complete\n$/, '')).complete, false);
  for (const broken of [full + 'PASOFI_GUEST_SECURITY_V1:complete\n', full.replace('end:ipv4Raw', 'end:ipv6Raw'),
    full.replace('begin:ipv4Raw', 'begin:ipv4Filter'), full.replace('begin:ipv4Raw', 'begin:unknownTable'),
    full.replace('row:hotspots:{', 'row:hotspots:invalid{')]) assert.throws(() => parseGuestSecurityTranscript(broken));
});

test('pre-auth TCP/UDP/QUIC, established connections and arbitrary-port VPN paths cannot pass before the deny', () => {
  for (const values of [{}, { protocol: 'udp', 'dst-port': '443' }, { protocol: 'udp', 'dst-port': '51820' },
    { protocol: 'tcp', 'dst-port': '443' }, { protocol: 'udp', 'dst-port': '53' }, { 'connection-state': 'established,related' }]) {
    const snapshot = fixture();
    snapshot.tables.ipv4Filter.unshift(rule({ chain: 'forward', action: 'accept', 'in-interface': 'fixture-guest', ...values }));
    assert.ok(has(report(snapshot), 'ipv4_preauth_accept', 'unsafe'));
  }
  const ordered = fixture(); ordered.tables.ipv4Filter.push(rule({ chain: 'forward', action: 'accept' }));
  assert.equal(report(ordered).status, 'configuration-candidate', 'later unreachable broad accept does not precede either deny');
  ordered.tables.ipv4Filter.unshift(ordered.tables.ipv4Filter.pop());
  assert.equal(report(ordered).status, 'unsafe', 'moving the same accept before deny changes the result');
});

test('missing, conditional or opaque drops never establish default denial', () => {
  for (const change of [s => { s.tables.ipv4Filter.splice(2, 1); },
    s => { s.tables.ipv4Filter[2]['connection-state'] = 'new'; },
    s => { s.tables.ipv4Filter[2]['src-address'] = '10.1.2.3'; },
    s => { s.tables.ipv4Filter[2].unreviewed = true; },
    s => { s.tables.ipv4Filter[2]['in-interface-list'] = 'fixture-list'; }]) {
    const snapshot = fixture(); change(snapshot);
    assert.ok(has(report(snapshot), 'ipv4_guest_default_deny_missing', 'unsafe'));
  }
  const jumped = fixture(); jumped.tables.ipv4Filter.unshift(rule({ chain: 'forward', action: 'jump', 'jump-target': 'unknown-chain' }));
  assert.ok(has(report(jumped), 'ipv4_forward_opaque', 'unknown'));
});

test('IPv6 and FastTrack evidence must be explicit; enabled alternate paths cannot inherit IPv4 authorization', () => {
  const ipv6 = fixture(); ipv6.settings.ipv6['disable-ipv6'] = 'false';
  assert.ok(has(report(ipv6), 'ipv6_guest_default_deny_missing', 'unsafe'));
  ipv6.tables.ipv6Filter = [rule({ chain: 'forward', action: 'drop', 'in-interface': 'fixture-guest' }), rule({ chain: 'forward', action: 'drop', 'out-interface': 'fixture-guest' })];
  assert.ok(has(report(ipv6), 'ipv6_local_and_downstream_paths', 'unknown'));
  for (const table of ['ipv4Filter', 'ipv4Mangle']) {
    const fast = fixture(); fast.tables[table].unshift(rule({ chain: 'forward', action: 'fasttrack-connection', 'in-interface': 'fixture-guest' }));
    assert.notEqual(report(fast).status, 'configuration-candidate');
    assert.ok(has(report(fast), 'fasttrack_requires_exclusion_review', 'unknown'));
  }
  const raw = fixture(); raw.tables.ipv4Raw.push(rule({ chain: 'prerouting', action: 'notrack' }));
  assert.ok(has(report(raw), 'untracked_guest_path_requires_review', 'unsafe'));
});

test('walled-garden allowance is exact approved IPv4 TCP443 only; wildcards, ranges and other ports cannot pass', () => {
  // Public literals are synthetic values for offline matching only. No network calls occur.
  const policy = { schemaVersion: 1, httpsDestinations: ['8.8.4.4'] };
  const scoped = fixture();
  scoped.tables.walledIp.push(row('server action dst-address dst-host protocol dst-port disabled dynamic'.split(' '), { server: plan.hotspot.name, action: 'accept', 'dst-address': '8.8.4.4/32', protocol: 'tcp', 'dst-port': '443' }));
  scoped.tables.ipv4Filter.unshift(rule({ chain: 'forward', action: 'accept', 'in-interface': 'fixture-guest', 'dst-address': '8.8.4.4/32', protocol: 'tcp', 'dst-port': '443' }));
  scoped.tables.ipv4Filter.unshift(rule({ chain: 'forward', action: 'accept', 'out-interface': 'fixture-guest', 'src-address': '8.8.4.4', protocol: 'tcp', 'src-port': '443', 'connection-state': 'established' }));
  assert.equal(report(scoped, policy).status, 'configuration-candidate');
  assert.equal(report(scoped).status, 'unsafe', 'no approved policy means no implicit Internet exception');
  for (const [key, value] of [['dst-address', '0.0.0.0/0'], ['dst-address', '8.8.4.0/24'], ['dst-host', '*.example.com'], ['protocol', 'udp'], ['dst-port', '443,53'], ['dst-port', '']]) {
    const changed = structuredClone(scoped); changed.tables.walledIp[0][key] = value;
    assert.ok(has(report(changed, policy), 'broad_ip_walled_garden', 'unsafe'));
  }
  const http = fixture(); http.tables.walledHttp.push(row('server action dst-host dst-port disabled dynamic'.split(' '), { action: 'allow', 'dst-host': '*' }));
  assert.ok(has(report(http), 'broad_hostname_walled_garden', 'unsafe'));
  for (const invalid of [{ schemaVersion: 1, httpsDestinations: ['0.0.0.0/0'] }, { schemaVersion: 1, httpsDestinations: ['10.1.2.3'] },
    { schemaVersion: 1, httpsDestinations: ['100.64.0.1'] }, { schemaVersion: 1, httpsDestinations: ['8.8.4.4'], trustAnyCdn: true }]) assert.throws(() => validatePreloginPolicy(invalid));
});

test('MAC trial, bypass bindings and local accounts remain visible policy exceptions, never silently removed or qualified', () => {
  const snapshot = fixture(); snapshot.tables.profiles[0]['login-by'] = 'https,trial';
  snapshot.tables.profiles[0]['trial-uptime-limit'] = '10m'; snapshot.tables.profiles[0]['trial-uptime-reset'] = '1d';
  snapshot.tables.bindings = [row('server type disabled'.split(' '), { server: plan.hotspot.name, type: 'bypassed' })];
  snapshot.settings.localUsers.nondefault = 1;
  const before = structuredClone(snapshot), result = report(snapshot);
  for (const code of ['repeatable_mac_trial', 'mac_or_ip_bypass_binding', 'local_hotspot_users']) assert.ok(has(result, code, 'policy-exception'));
  assert.equal(result.status, 'review-required'); assert.equal(result.customerServiceQualified, false);
  assert.deepEqual(snapshot, before);
  // Known phones (portal/known-phones): allowed beside HTTPS, and always named in the report.
  const known = fixture(); known.tables.profiles[0]['login-by'] = 'mac,https,trial';
  assert.ok(has(report(known), 'sign_in_by_wifi_address', 'policy-exception'));
  assert.ok(!has(report(known), 'paid_authentication_contract', 'unsafe'));
  const alone = fixture(); alone.tables.profiles[0]['login-by'] = 'mac';
  assert.ok(has(report(alone), 'paid_authentication_contract', 'unsafe'));
  const local = fixture(); local.tables.profiles[0]['login-by'] = 'mac,https'; local.tables.profiles[0]['use-radius'] = 'false';
  assert.ok(has(report(local), 'paid_authentication_contract', 'unsafe'), 'a router may never decide by itself');
  for (const method of ['http-pap', 'http-chap', 'cookie', 'mac-cookie']) {
    const altered = fixture(); altered.tables.profiles[0]['login-by'] = 'https,' + method;
    assert.ok(has(report(altered), 'paid_authentication_contract', 'unsafe'));
  }
});

test('recursive DNS, proxy and uninspected VLAN or bridge membership cannot be waved through', () => {
  const dns = fixture(); dns.settings.dns['allow-remote-requests'] = 'true';
  assert.ok(has(report(dns), 'preauth_dns_recursion_requires_review', 'unknown'));
  const proxy = fixture(); proxy.settings.proxy.enabled = 'true';
  assert.ok(has(report(proxy), 'router_proxy_requires_review', 'unknown'));
  const topology = fixture(); topology.tables.bridgePorts.push(row('interface bridge disabled horizon'.split(' '), { interface: baseline.router.wanPort, bridge: 'fixture-guest' }));
  assert.ok(has(report(topology), 'guest_topology_mismatch', 'unsafe'));
  const vlan = fixture(); vlan.tables.bridgeVlans.push(row('bridge tagged untagged vlan-ids disabled dynamic'.split(' '), { bridge: 'fixture-guest', tagged: 'fixture-uplink', 'vlan-ids': '20' }));
  assert.ok(has(report(vlan), 'vlan_or_interface_list_requires_review', 'unknown'));
});

test('collector is serial-pinned read-only field selection with no credentials, MACs, sessions or automatic activation', () => {
  const collector = buildGuestSecurityCollector(baseline);
  assert.match(collector, /Wrong hardware serial/);
  assert.doesNotMatch(collector, /\/(?:[^\n\[\]]*?)[ \t](?:add|set|remove|enable|disable|reset|reboot|fetch|import|export|copy|update)(?:[ \t\r\n\]]|$)/);
  assert.doesNotMatch(collector, /private-key|password|secret=|mac-address|\/ip hotspot active|\/ip hotspot cookie|use-doh-server|\/ip dhcp-server lease/);
  const customerMenu = collector.split('\n').filter(line => line.includes('/ip hotspot user'));
  assert.deepEqual(customerMenu, [':set ($pfiUsers->"nondefault") [:len [/ip hotspot user find where default=no]]']);
  for (const marker of ['begin:ipv4Raw', 'begin:ipv4Mangle', 'begin:ipv6Filter', 'begin:bindings', 'begin:walledIp', 'begin:bridgeVlans', 'setting:dns:', '->"unreviewed"']) assert.ok(collector.includes(marker));
  const noPackage = structuredClone(baseline); noPackage.packages = ['routeros', 'wireless'];
  assert.doesNotMatch(buildGuestSecurityCollector(noPackage), /\/ip hotspot\b/);
  for (const version of ['7.9', '7.13', '7.16.2']) {
    const legacy = structuredClone(baseline); legacy.router.version = version;
    const pending = buildGuestSecurityCollector(legacy);
    assert.match(pending, /independently qualify collector syntax/);
    assert.doesNotMatch(pending, /:serialize|PASOFI_GUEST_SECURITY_V1:complete/);
    assert.notEqual(report(parseGuestSecurityTranscript(pending)).status, 'configuration-candidate');
  }
  for (const version of ['7.17', '7.18.2', '7.19.5', '7.25.1']) {
    const supported = structuredClone(baseline); supported.router.version = version;
    const generated = buildGuestSecurityCollector(supported);
    assert.match(generated, /:serialize to=json value=\$pfiRow options=json.no-string-conversion/);
    assert.match(generated, /PASOFI_GUEST_SECURITY_V1:complete/);
    assert.doesNotMatch(generated, /independently qualify collector syntax/);
  }
});

test('CLI errors and reports never echo private evidence or malformed input values', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pasofi-security-'));
  try {
    const marker = 'PRIVATE-CUSTOMER-AND-ROUTER-DATA-DO-NOT-PRINT';
    const input = join(directory, 'malformed.json'); await writeFile(input, marker, { mode: 0o600 });
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./guest-security.mjs', import.meta.url)), input, input, input], { encoding: 'utf8' });
    assert.equal(result.status, 2); assert.equal(result.stdout, ''); assert.ok(!result.stderr.includes(marker)); assert.ok(!result.stderr.includes(directory));
    const snapshot = fixture(); snapshot.tables.ipv4Filter[0]['src-address'] = marker;
    assert.ok(!JSON.stringify(report(snapshot)).includes(marker));
    assert.ok(!JSON.stringify(report(snapshot)).includes(baseline.router.serial));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
