#!/usr/bin/env node
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiresHotspotPackage, validateBaseline } from './baseline.mjs';
import { publicIpv4 } from '../../infra/remote-access/validation.mjs';

const prefix = 'PASOFI_GUEST_SECURITY_V1:';
const ruleFields = ['chain', 'action', 'in-interface', 'out-interface', 'in-interface-list', 'out-interface-list',
  'src-address', 'dst-address', 'src-address-list', 'dst-address-list', 'protocol', 'src-port', 'dst-port',
  'hotspot', 'connection-state', 'connection-mark', 'routing-mark', 'jump-target', 'disabled', 'dynamic', 'invalid'];
const tables = {
  hotspots: ['/ip hotspot', ['name', 'interface', 'profile', 'disabled', 'invalid']],
  profiles: ['/ip hotspot profile', ['name', 'login-by', 'use-radius', 'radius-accounting', 'radius-interim-update', 'ssl-certificate', 'dns-name', 'trial-uptime-limit', 'trial-uptime-reset']],
  bindings: ['/ip hotspot ip-binding', ['server', 'type', 'disabled']],
  walledHttp: ['/ip hotspot walled-garden', ['server', 'action', 'dst-host', 'dst-port', 'disabled', 'dynamic']],
  walledIp: ['/ip hotspot walled-garden ip', ['server', 'action', 'dst-address', 'dst-host', 'protocol', 'dst-port', 'disabled', 'dynamic']],
  ipv4Filter: ['/ip firewall filter', ruleFields],
  ipv4Raw: ['/ip firewall raw', ruleFields],
  ipv4Mangle: ['/ip firewall mangle', ruleFields],
  ipv4Nat: ['/ip firewall nat', [...ruleFields, 'to-addresses', 'to-ports']],
  ipv6Filter: ['/ipv6 firewall filter', ruleFields],
  ipv6Raw: ['/ipv6 firewall raw', ruleFields],
  ipv6Mangle: ['/ipv6 firewall mangle', ruleFields],
  bridges: ['/interface bridge', ['name', 'disabled', 'vlan-filtering']],
  bridgePorts: ['/interface bridge port', ['interface', 'bridge', 'disabled', 'horizon']],
  bridgeVlans: ['/interface bridge vlan', ['bridge', 'tagged', 'untagged', 'vlan-ids', 'disabled', 'dynamic']],
  interfaceLists: ['/interface list member', ['interface', 'list', 'disabled', 'dynamic']],
};
const settings = {
  ipv6: ['/ipv6 settings', ['disable-ipv6', 'forward']],
  dns: ['/ip dns', ['allow-remote-requests']],
  proxy: ['/ip proxy', ['enabled']],
  socks: ['/ip socks', ['enabled']],
  bridgeSettings: ['/interface bridge settings', ['use-ip-firewall', 'use-ip-firewall-for-vlan']],
};
const metadata = ['.id', '.nextid', 'comment', 'bytes', 'packets', 'log', 'log-prefix'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const flag = value => value === true || value === 'true' || value === 'yes' ? true
  : value === false || value === 'false' || value === 'no' || value === '' ? false : null;
const active = row => flag(row.disabled) !== true;
const text = value => typeof value === 'string' ? value : '';
const exactKeys = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const empty = value => value === '' || value === undefined;

// Each firewall row is inspected in memory to detect predicates outside the
// supported subset. Only selected fields and an opaque-predicate flag leave the
// router; comments, content patterns, scripts and customer sessions never do.
function collection(name, menu, fields) {
  const rules = name.startsWith('ipv4') || name.startsWith('ipv6');
  return [
    `:put "${prefix}begin:${name}"`,
    `:foreach pfiSource in=[${menu} print as-value] do={`,
    '  :local pfiRow [:toarray ""]',
    `  :foreach pfiField in={${fields.map(field => `"${field}"`).join(';')}} do={`,
    '    :set ($pfiRow->$pfiField) [:tostr ($pfiSource->$pfiField)]',
    '  }',
    ...(rules ? [
      '  :set ($pfiRow->"unreviewed") false',
      `  :local pfiKnown {${[...fields, ...metadata].map(field => `"${field}"`).join(';')}}`,
      '  :foreach pfiField,pfiValue in=$pfiSource do={',
      '    :if (([:typeof [:find $pfiKnown $pfiField]] != "num") && ([:tostr $pfiValue] != "")) do={ :set ($pfiRow->"unreviewed") true }',
      '  }',
    ] : []),
    `  :put ("${prefix}row:${name}:" . [:serialize to=json value=$pfiRow options=json.no-string-conversion])`,
    '}',
    `:put "${prefix}end:${name}"`,
  ];
}

export function buildGuestSecurityCollector(input) {
  const baseline = validateBaseline(input), router = baseline.router;
  const serialGuard = `:if ([/system routerboard get serial-number] != "${router.serial}") do={ :error "Wrong hardware serial for this private baseline" }`;
  // :serialize existed in 7.13; its required json.no-string-conversion option
  // was added in 7.17: https://download.mikrotik.com/routeros/7.17/CHANGELOG .
  // Do not put newer syntax inside a runtime guard on older firmware: parsing
  // may fail first. This compatibility floor is not an upgrade instruction.
  if (Number(router.version.split('.')[1]) < 17) return ['{', '# READ ONLY. No security snapshot for this unqualified scripting version.', serialGuard,
    ':put "Guest security evidence unavailable: independently qualify collector syntax for this RouterOS version. No security gate is cleared."', '}', ''].join('\n');
  const hotspot = !requiresHotspotPackage(router) || baseline.packages.includes('hotspot');
  return ['{',
    '# READ ONLY. Keep the transcript private; this is not a firewall installer or acceptance result.',
    serialGuard,
    ':local pfiMeta [:toarray ""]',
    ':set ($pfiMeta->"serial") [/system routerboard get serial-number]',
    ':set ($pfiMeta->"version") [/system package get [find where name="routeros"] version]',
    ':set ($pfiMeta->"date") [/system clock get date]',
    ':set ($pfiMeta->"time") [/system clock get time]',
    `:put ("${prefix}meta:" . [:serialize to=json value=$pfiMeta options=json.no-string-conversion])`,
    ...Object.entries(tables).flatMap(([name, [menu, fields]]) => menu.startsWith('/ip hotspot') && !hotspot ? [] : collection(name, menu, fields)),
    ...Object.entries(settings).flatMap(([name, [menu, fields]]) => [
      ':local pfiSetting [:toarray ""]',
      ...fields.map(field => `:do { :set ($pfiSetting->"${field}") [:tostr [${menu} get ${field}]] } on-error={ :set ($pfiSetting->"${field}") "unavailable" }`),
      `:put ("${prefix}setting:${name}:" . [:serialize to=json value=$pfiSetting options=json.no-string-conversion])`,
    ]),
    ...(hotspot ? [
      // Count only. Never collect local usernames, passwords, MACs or sessions.
      ':local pfiUsers [:toarray ""]',
      ':set ($pfiUsers->"nondefault") [:len [/ip hotspot user find where default=no]]',
      `:put ("${prefix}setting:localUsers:" . [:serialize to=json value=$pfiUsers options=json.no-string-conversion])`,
    ] : []),
    `:put "${prefix}complete"`,
    '}', '',
  ].join('\n');
}

export function parseGuestSecurityTranscript(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 2 * 1024 * 1024) throw Error('invalid_security_evidence');
  const snapshot = { tables: {}, settings: {} };
  let current = null, completed = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue; // Router console prompts are not evidence.
    if (completed) throw Error('invalid_security_evidence');
    const body = line.slice(prefix.length);
    if (body.startsWith('meta:')) {
      if (snapshot.meta || current) throw Error('invalid_security_evidence');
      snapshot.meta = JSON.parse(body.slice(5));
    } else if (body.startsWith('begin:')) {
      const name = body.slice(6);
      if (!Object.hasOwn(tables, name) || current || Object.hasOwn(snapshot.tables, name)) throw Error('invalid_security_evidence');
      current = { name, rows: [] };
    } else if (body.startsWith('row:')) {
      const separator = body.indexOf(':', 4), name = body.slice(4, separator);
      if (!current || current.name !== name || current.rows.length >= 4096) throw Error('invalid_security_evidence');
      current.rows.push(JSON.parse(body.slice(separator + 1)));
    } else if (body.startsWith('end:')) {
      if (!current || current.name !== body.slice(4)) throw Error('invalid_security_evidence');
      snapshot.tables[current.name] = current.rows; current = null;
    } else if (body.startsWith('setting:')) {
      const separator = body.indexOf(':', 8), name = body.slice(8, separator);
      if (current || ![...Object.keys(settings), 'localUsers'].includes(name) || Object.hasOwn(snapshot.settings, name)) throw Error('invalid_security_evidence');
      snapshot.settings[name] = JSON.parse(body.slice(separator + 1));
    } else if (body === 'complete' && !current) completed = true;
    else throw Error('invalid_security_evidence');
  }
  snapshot.complete = completed && current === null;
  return snapshot;
}

export function validatePreloginPolicy(input = { schemaVersion: 1, httpsDestinations: [] }) {
  if (!exactKeys(input, ['schemaVersion', 'httpsDestinations']) || input.schemaVersion !== 1 ||
      !Array.isArray(input.httpsDestinations) || input.httpsDestinations.length > 16 ||
      new Set(input.httpsDestinations).size !== input.httpsDestinations.length ||
      input.httpsDestinations.some(ip => !publicIpv4(ip))) throw Error('invalid_prelogin_policy');
  return new Set(input.httpsDestinations);
}

// This deliberately recognizes a small subset. A jump, opaque predicate,
// interface-list dependency or prior broad accept cannot be guessed safe.
function forwarding(rows, bridge, portals, family, finding) {
  for (const direction of ['from', 'to']) {
    const scope = direction === 'from' ? 'in-interface' : 'out-interface';
    const opposite = direction === 'from' ? 'out-interface' : 'in-interface';
    let denied = false;
    for (const row of rows.filter(active)) {
      if (row.chain !== 'forward') continue;
      // A rule whose other end is this same bridge cannot be this direction's
      // Internet path. Guest-to-guest isolation remains a separate live gate.
      if (row[opposite] === bridge) continue;
      if (text(row[scope]) && row[scope] !== bridge && !row[scope].startsWith('!')) continue;
      if (flag(row.unreviewed) !== false || flag(row.invalid) === true || row['in-interface-list'] || row['out-interface-list']) {
        finding(`${family}_forward_opaque`, 'unknown'); continue;
      }
      const selectors = ruleFields.filter(key => !['chain', 'action', scope, 'disabled', 'dynamic', 'invalid'].includes(key));
      const catchAll = row[scope] === bridge && selectors.every(key => empty(row[key]));
      if (['drop', 'reject'].includes(row.action)) { if (catchAll) { denied = true; break; } continue; }
      if (row.action === 'fasttrack-connection') { finding('guest_fasttrack', 'unsafe'); continue; }
      if (row.action === 'accept') {
        const exactScope = row[scope] === bridge;
        const auth = ['auth', 'auth,from-client', 'from-client,auth', 'auth,to-client', 'to-client,auth'].includes(row.hotspot);
        const address = text(row[direction === 'from' ? 'dst-address' : 'src-address']).replace(/\/32$/, '');
        const portal = family === 'ipv4' && portals.has(address) && row.protocol === 'tcp' &&
          row[direction === 'from' ? 'dst-port' : 'src-port'] === '443' &&
          (direction === 'from' || row['connection-state'] === 'established');
        if (!exactScope || family !== 'ipv4' || (!auth && !portal)) finding(`${family}_preauth_accept`, 'unsafe');
      } else if (!['log', 'passthrough'].includes(row.action)) finding(`${family}_forward_opaque`, 'unknown');
    }
    if (!denied) finding(`${family}_guest_default_deny_missing`, 'unsafe');
  }
}

export function assessGuestSecurity(baselineInput, plan, snapshot, policy) {
  const baseline = validateBaseline(baselineInput), portals = validatePreloginPolicy(policy);
  const findings = new Map();
  const finding = (code, severity) => findings.set(code, { code, severity });
  const missing = name => finding(`evidence_${name}_missing`, 'unknown');
  const rows = {};
  if (!object(snapshot) || snapshot.complete !== true) missing('complete');
  if (!object(snapshot?.meta) || snapshot.meta.serial !== baseline.router.serial || snapshot.meta.version !== baseline.router.version) missing('router_identity');
  for (const [name, [, fields]] of Object.entries(tables)) {
    const input = snapshot?.tables?.[name], rule = name.startsWith('ipv4') || name.startsWith('ipv6');
    if (!Array.isArray(input) || input.length > 4096 || input.some(row => !exactKeys(row, [...fields, ...(rule ? ['unreviewed'] : [])]) ||
      fields.some(field => typeof row[field] !== 'string' || row[field] === 'unavailable') ||
      fields.filter(field => ['disabled', 'dynamic', 'invalid'].includes(field)).some(field => flag(row[field]) === null) ||
      rule && typeof row.unreviewed !== 'boolean')) { missing(name); rows[name] = []; }
    else rows[name] = input;
  }
  const values = {};
  for (const [name, [, fields]] of Object.entries(settings)) {
    const input = snapshot?.settings?.[name];
    if (!exactKeys(input, fields) || fields.some(field => input[field] === '' || flag(input[field]) === null)) { missing(name); values[name] = {}; }
    else values[name] = input;
  }
  if (!object(plan?.customer) || typeof plan.customer.bridge !== 'string' || !Array.isArray(plan.customer.interfaces) ||
      !object(plan?.hotspot) || typeof plan.hotspot.name !== 'string' || typeof plan.hotspot.profile !== 'string') throw Error('invalid_security_plan');
  const bridge = plan.customer.bridge, hotspot = plan.hotspot;
  const servers = rows.hotspots.filter(row => row.name === hotspot.name);
  if (servers.length !== 1 || servers[0].interface !== bridge || servers[0].profile !== hotspot.profile || !active(servers[0]) || flag(servers[0].invalid) !== false) finding('guest_hotspot_not_active', 'unsafe');
  const profiles = rows.profiles.filter(row => row.name === hotspot.profile);
  if (profiles.length !== 1) missing('selected_profile');
  else {
    const p = profiles[0], methods = p['login-by'].split(',');
    if (!methods.includes('https') || new Set(methods).size !== methods.length || methods.some(method => !['https', 'trial', 'mac'].includes(method)) ||
        flag(p['use-radius']) !== true || flag(p['radius-accounting']) !== true || !['1m', '00:01:00', '60s'].includes(p['radius-interim-update']) ||
        p['ssl-certificate'] !== hotspot.certificateName || p['dns-name'] !== new URL(hotspot.origin).hostname) finding('paid_authentication_contract', 'unsafe');
    if (methods.includes('trial')) finding('repeatable_mac_trial', 'policy-exception');
    // Known phones: RADIUS decides by the Wi-Fi address alone. A running bundle comes back by itself,
    // a disconnected or the next unused one after a tap by whoever holds that address.
    if (methods.includes('mac')) finding('sign_in_by_wifi_address', 'policy-exception');
  }
  const local = snapshot?.settings?.localUsers;
  if (!exactKeys(local, ['nondefault']) || !Number.isSafeInteger(local.nondefault) || local.nondefault < 0) missing('local_users');
  else if (local.nondefault > 0) finding('local_hotspot_users', 'policy-exception');
  const selected = row => active(row) && ['', 'all', hotspot.name].includes(row.server);
  if (rows.bindings.some(row => selected(row) && row.type === 'bypassed')) finding('mac_or_ip_bypass_binding', 'policy-exception');
  if (rows.bindings.some(row => selected(row) && !['bypassed', 'blocked', 'regular'].includes(row.type))) finding('binding_type_requires_review', 'unknown');
  for (const row of rows.walledHttp.filter(selected)) {
    if (flag(row.dynamic) === true) finding('dynamic_walled_garden_requires_review', 'unknown');
    else if (row.action === 'allow') finding(!row['dst-host'] || /[*?:]/.test(row['dst-host']) ? 'broad_hostname_walled_garden' : 'hostname_walled_garden', !row['dst-host'] || /[*?:]/.test(row['dst-host']) ? 'unsafe' : 'unknown');
    else if (row.action !== 'deny') finding('http_walled_garden_requires_review', 'unknown');
  }
  for (const row of rows.walledIp.filter(selected)) {
    if (row.action === 'drop' || row.action === 'reject' || row.action === 'deny') continue;
    if (row.action !== 'accept' && row.action !== 'allow') { finding('ip_walled_garden_requires_review', 'unknown'); continue; }
    if (!portals.has(row['dst-address'].replace(/\/32$/, '')) || row.protocol !== 'tcp' || row['dst-port'] !== '443' || row['dst-host']) finding('broad_ip_walled_garden', 'unsafe');
  }
  for (const table of ['ipv4Filter', 'ipv4Mangle']) if (rows[table].some(row => active(row) && row.action === 'fasttrack-connection')) finding('fasttrack_requires_exclusion_review', 'unknown');
  for (const table of ['ipv4Raw', 'ipv4Mangle', 'ipv6Raw', 'ipv6Mangle']) {
    if (rows[table].some(row => active(row) && row.action === 'notrack')) finding('untracked_guest_path_requires_review', 'unsafe');
    else if (rows[table].some(active)) finding(`${table}_requires_review`, 'unknown');
  }
  if (rows.ipv4Nat.some(active)) finding('nat_path_requires_review', 'unknown');
  forwarding(rows.ipv4Filter, bridge, portals, 'ipv4', finding);
  if (flag(values.ipv6['disable-ipv6']) !== true) {
    forwarding(rows.ipv6Filter, bridge, new Set(), 'ipv6', finding);
    finding('ipv6_local_and_downstream_paths', 'unknown');
  }
  if (flag(values.dns['allow-remote-requests']) !== false) finding('preauth_dns_recursion_requires_review', 'unknown');
  if (flag(values.proxy.enabled) !== false || flag(values.socks.enabled) !== false) finding('router_proxy_requires_review', 'unknown');
  const bridges = rows.bridges.filter(row => row.name === bridge);
  const members = rows.bridgePorts.filter(row => active(row) && row.bridge === bridge);
  if (bridges.length !== 1 || !active(bridges[0]) || members.length !== plan.customer.interfaces.length ||
      new Set(members.map(row => row.interface)).size !== members.length || members.some(row => !plan.customer.interfaces.includes(row.interface))) finding('guest_topology_mismatch', 'unsafe');
  if (bridges.length === 1 && flag(bridges[0]['vlan-filtering']) !== false || rows.bridgeVlans.some(row => active(row) && row.bridge === bridge) ||
      rows.interfaceLists.some(row => active(row) && [bridge, ...plan.customer.interfaces].includes(row.interface))) finding('vlan_or_interface_list_requires_review', 'unknown');
  const result = [...findings.values()].sort((a, b) => a.code.localeCompare(b.code));
  return {
    schemaVersion: 1,
    status: result.some(item => item.severity === 'unsafe') ? 'unsafe' : result.length ? 'review-required' : 'configuration-candidate',
    customerServiceQualified: false,
    liveChangesPerformed: false,
    physicalAcceptance: 'pending',
    findings: result,
    remaining: ['fresh-site-and-recovery-evidence', 'private-and-peer-isolation', 'prelogin-dns-and-owned-https-destinations',
      'unpaid-vpn-and-protocol-denial', 'paid-expiry-revocation-and-outage', 'router-syntax-and-actual-traffic'],
  };
}

async function privateInput(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > limit || (st.mode & 0o077) || typeof process.getuid === 'function' && st.uid !== process.getuid()) throw Error('private_security_input_required');
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await file.read(bytes, length, bytes.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length > limit) throw Error('private_security_input_required');
    return bytes.subarray(0, length).toString('utf8');
  } finally { await file.close(); }
}
async function main() {
  const [baselinePath, planPath, evidencePath, policyPath, extra] = process.argv.slice(2);
  if (!baselinePath || !planPath || !evidencePath || extra) throw Error('security_usage');
  const baseline = JSON.parse(await privateInput(baselinePath, 65536));
  const plan = JSON.parse(await privateInput(planPath, 65536));
  const { validatePlan } = await import('./prepare.mjs');
  await validatePlan(baseline, plan);
  const snapshot = parseGuestSecurityTranscript(await privateInput(evidencePath, 2 * 1024 * 1024));
  const policy = policyPath ? JSON.parse(await privateInput(policyPath, 16384)) : undefined;
  const report = assessGuestSecurity(baseline, plan, snapshot, policy);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exitCode = report.status === 'unsafe' ? 1 : report.status === 'review-required' ? 2 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => {
  // Never echo input values, parser messages, paths, router records or secrets.
  console.error('Guest security preflight could not validate its private inputs. Read GUEST_ACCESS_SECURITY.md; qualification remains pending.');
  process.exitCode = 2;
});
