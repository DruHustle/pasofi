import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const defaults = Object.freeze({
  siteLabel: 'Kuwadzana',
  hotspotOrigin: 'https://login.pasofi.mobile.onesa.eu',
  appOrigin: 'https://hotspot.pasofi.mobile.onesa.eu',
  nasId: null,
});

function httpsOrigin(value, field) {
  if (typeof value !== 'string' || value.length > 262 || !/^https:\/\/[a-z0-9.-]+\/?$/.test(value)) {
    throw Error(`${field} must be an exact HTTPS DNS origin without credentials, port, path, query or fragment`);
  }
  const url = new URL(value), labels = url.hostname.split('.');
  if (isIP(url.hostname) || labels.length < 2 || url.hostname.length > 253 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      (value !== url.origin && value !== `${url.origin}/`)) {
    throw Error(`${field} must use a canonical DNS hostname`);
  }
  return url.origin;
}

function siteConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !Object.hasOwn(defaults, key))) {
    throw Error('Site configuration accepts only siteLabel, hotspotOrigin, appOrigin and nasId');
  }
  const config = { ...defaults, ...input };
  if (typeof config.siteLabel !== 'string' || !config.siteLabel.length ||
      [...config.siteLabel].length > 80 || config.siteLabel !== config.siteLabel.trim() ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(config.siteLabel)) {
    throw Error('siteLabel must contain 1–80 printable characters without surrounding whitespace');
  }
  if (config.nasId !== null && (typeof config.nasId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(config.nasId))) {
    throw Error('nasId must be the lowercase UUID of this router in PasoFi network access');
  }
  config.hotspotOrigin = httpsOrigin(config.hotspotOrigin, 'hotspotOrigin');
  config.appOrigin = httpsOrigin(config.appOrigin, 'appOrigin');
  if (config.hotspotOrigin === config.appOrigin) throw Error('HotSpot and customer-app origins must be distinct');
  return config;
}

// Escape the RouterOS template marker as well as HTML metacharacters. Encoding
// the dollar here prevents a site label from injecting a $(...) portal token.
const htmlText = value => value.replace(/[&<>"'$]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '$': '&#36;' })[char]);

async function renderPages(config) {
  const pages = {};
  // The reconnect link names the router's sign-in host and, when configured, its
  // PasoFi hotspot id (never a device address), so the customer app picks the
  // matching hotspot without asking, even where sites share one sign-in host.
  // The bundle and voucher links carry the same id: on an iPhone they open in
  // Safari, which then knows where this phone joined (see docs/IPHONE_WIFI.md).
  const nas = config.nasId ? `?nas=${config.nasId}` : '';
  const origins = { [defaults.hotspotOrigin]: config.hotspotOrigin, [defaults.appOrigin]: config.appOrigin,
    [`via=${new URL(defaults.hotspotOrigin).hostname}`]: `via=${new URL(config.hotspotOrigin).hostname}${config.nasId ? `&amp;nas=${config.nasId}` : ''}`,
    'connect#bundles"': `connect#bundles${nas}"`, 'connect#voucher"': `connect#voucher${nas}"` };
  // The router tells browsers to keep styles and scripts for a year. Their address in
  // the pages therefore ends with a mark of their contents, so a changed file is loaded
  // at once. The router itself ignores the mark.
  const marked = {};
  // The scripts are static; login.html and status.html pass them their values.
  for (const name of ['pasofi.css', 'place.js', 'login.js', 'status.js', 'login.html', 'status.html', 'alogin.html', 'logout.html', 'rlogin.html', 'api.json']) {
    let template = await readFile(new URL(name, import.meta.url), 'utf8');
    // The lines with a comment stay here. Phones do not need them, and a router page is small.
    if (name.endsWith('.js')) template = template.replace(/^\/\/.*\n/gm, '');
    // One replacement pass prevents a selected origin that resembles a default
    // origin from being replaced a second time.
    const contents = template.replace(/https:\/\/(?:login|hotspot)\.pasofi\.mobile\.onesa\.eu|via=login\.pasofi\.mobile\.onesa\.eu|connect#(?:bundles|voucher)"/g, origin => origins[origin])
      .replaceAll('<span class="place">Kuwadzana</span>', `<span class="place">${htmlText(config.siteLabel)}</span>`)
      .replace(/(?<=(?:href|src)=")\/(pasofi\.css|place\.js|login\.js|status\.js)(?=")/g, (_, file) => marked[file]);
    if (/\.(?:css|js)$/.test(name)) marked[name] = `/${name}?v=${createHash('sha256').update(contents).digest('hex').slice(0, 8)}`;
    if (Buffer.byteLength(contents) > 4000) throw Error(`${name} exceeds bounded RouterOS upload size`);
    pages[name] = contents;
  }
  pages['fstatus.html'] = pages['rlogin.html'];
  pages['flogout.html'] = pages['rlogin.html'];
  pages['flogin.html'] = pages['login.html'];
  return pages;
}

export async function buildPages(site = {}) {
  return renderPages(siteConfig(site));
}

// Keep HTML template dollars literal when RouterOS imports the file.
export function routerString(value) {
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('\r', '\\r').replaceAll('\n', '\\n').replace(/[^\x00-\x7f]/gu, char => encodeURIComponent(char).replaceAll('%', '\\')) + '"';
}
function writePage(name, contents) {
  return [`:local page ${routerString(contents)}`,
    `:local path ($target . "/${name}")`,
    ':if ([:len [/file find where name=$path]] = 0) do={ /file add name=$path type=file }',
    '/file set [find name=$path] contents=$page',
    ':if ([/file get [find name=$path] contents] != $page) do={ :error "Portal file verification failed; profile unchanged" }'];
}
// "/file copy" of a whole portal folder crashes RouterOS's file service: the
// command returns at once, the last file is missing and within half a minute
// the log shows "service malfunction". K0 (hEX, 7.25.1) did that on 28 November,
// 22 December and twice on 25 December 2026, and a virtual router with K0's
// files does it every time. So one script copies file by file with a pause after
// each. It never overwrites: "/file copy" refuses a name that exists, and a
// repeated run copies only what is missing. RouterOS creates the folders. A busy
// router can briefly answer "no such item" for a file it has just listed, so each
// copy gets four tries. A later script checks the result without writing.
function copyFiles() {
  return [
    ':if ([:len [/ip hotspot profile find where html-directory=$target]] != 0) do={ :error "A HotSpot profile already uses the new folder; nothing changed" }',
    ':if ([:len [/file find where name=($source . "/login.html")]] != 1) do={ :error "Source portal missing" }',
    ':local have ({})',
    ':local copied 0',
    ':local prefix ($target . "/")',
    ':foreach f in=[/file find where name~("^" . $prefix)] do={ :local n [/file get $f name]; :set ($have->[:pick $n [:len $prefix] [:len $n]]) true }',
    ':set prefix ($source . "/")',
    ':foreach f in=[/file find where name~("^" . $prefix) type!="directory"] do={ :local n [/file get $f name]; :local rel [:pick $n [:len $prefix] [:len $n]]',
    ':if ([:typeof ($have->$rel)] = "nothing") do={ :local tries 1; :put ("Copying " . $rel)',
    ':while ($tries > 0 and $tries < 5) do={ :do { /file copy $n name=($target . "/" . $rel); :set tries 0 } on-error={ :set tries ($tries + 1); :put "The router was busy"; :delay 3s } }',
    ':if ($tries > 0) do={ :error ("Stopped at " . $rel . "; the live pages are unchanged. Wait a minute, then run this script again: it continues where it stopped") }',
    ':set copied ($copied + 1); :delay 2s }',
    '}',
  ];
}
// Every /file query walks the whole file table, and G0 (32 MB, about 200 files)
// ran out of memory on 25 December 2026 while the check asked once per file. So the check
// asks twice: once for each folder.
// Pages this release rewrites may already differ in size on a repeated run.
function checkCopy(pages, { written = false } = {}) {
  return [
    `:local pages {${Object.keys(pages).map(routerString).join(';')}}`,
    ':local have ({})',
    ':local prefix ($target . "/")',
    ':foreach f in=[/file find where name~("^" . $prefix)] do={ :local n [/file get $f name]; :set ($have->[:pick $n [:len $prefix] [:len $n]]) [:tostr [/file get $f size]] }',
    ...(written ? [':foreach n in=$pages do={ :if ([:typeof ($have->$n)] = "nothing") do={ :error ("Missing page " . $n . "; profile unchanged") } }'] : []),
    ':set prefix ($source . "/")',
    ':foreach f in=[/file find where name~("^" . $prefix) type!="directory"] do={ :local n [/file get $f name]; :local rel [:pick $n [:len $prefix] [:len $n]]; :local size ($have->$rel)',
    ':if ([:typeof $size] = "nothing") do={ :error ("Missing copied file " . $rel . "; profile unchanged. Run the copy script again, then this one") }',
    ':if ([:typeof [:find $pages $rel]] != "num") do={ :if ($size != [:tostr [/file get $f size]]) do={ :error ("Incomplete copy of " . $rel . "; profile unchanged. Remove " . $target . "/" . $rel . ", run the copy script again, then this one") } }',
    '}',
  ];
}
function checkNames(...values) {
  for (const value of values) if (typeof value !== 'string' || !/^[A-Za-z0-9_./-]{1,100}$/.test(value)) throw Error('Invalid router name or directory');
}
function checkDirectories(source, target) {
  checkNames(source, target);
  for (const directory of [source, target]) if (directory.split('/').some(part => !part || part === '.' || part === '..')) throw Error('Use a concrete router directory without traversal');
  if (source === target || source.startsWith(`${target}/`) || target.startsWith(`${source}/`)) throw Error('Separate source and target directories are required');
}
// For a named folder and profile. The installer never copies: run buildCopy's
// script first.
export function buildCopy({ source, target }) {
  checkDirectories(source, target);
  return ['{', `:local source ${routerString(source)}`, `:local target ${routerString(target)}`, ...copyFiles(),
    ':put ("Copied " . $copied . " files. Now import the installer")', '}'].join('\n') + '\n';
}
export async function buildInstall({ source, target, profile, site = {} }) {
  checkNames(profile);
  checkDirectories(source, target);
  const config = siteConfig(site), pages = await renderPages(config);
  const commands = [
    '{',
    `:local source ${routerString(source)}`,
    `:local target ${routerString(target)}`,
    `:local profile ${routerString(profile)}`,
    ':if ([:len [/ip hotspot profile find where name=$profile]] != 1) do={ :error "Expected one HotSpot profile" }',
    ':if ([/ip hotspot profile get [find name=$profile] html-directory] != $source) do={ :error "Portal directory changed; inspect before retrying" }',
    ':if ([:len [:tostr [/ip hotspot profile get [find name=$profile] html-directory-override]]] != 0) do={ :error "A separate portal override is active; inspect it before installing" }',
    `:if ([/ip hotspot profile get [find name=$profile] dns-name] != ${routerString(new URL(config.hotspotOrigin).hostname)}) do={ :error "Unexpected HTTPS hostname" }`,
    ':if ([:len [/file find where name=($source . "/login.html")]] != 1) do={ :error "Source portal missing" }',
    ':if ([:len [/ip hotspot profile find where html-directory=$target]] != 0) do={ :error "A HotSpot profile already uses the target; nothing changed" }',
    ':if ([:len [/file find where name=$target]] != 1) do={ :error "Run the copy script first; nothing changed" }',
    ...checkCopy(pages),
  ];
  for (const [name, contents] of Object.entries(pages)) commands.push(...writePage(name, contents));
  commands.push(
    '/ip hotspot profile set [find name=$profile] html-directory=$target',
    ':if ([/ip hotspot profile get [find name=$profile] html-directory] != $target) do={ :error "Portal directory did not switch" }',
    ':put "PasoFi voucher portal installed."', '}');
  return commands.join('\n') + '\n';
}

// A release installer finds the one HotSpot profile serving this site's login
// name, so it works whichever dated PasoFi folder is live. The new folder is the
// live folder's base name plus -pasofi-RELEASE; the live folder is never changed.
function findLiveProfile(hostname, release) {
  return [
    `:local hosts [/ip hotspot profile find where dns-name=${routerString(hostname)}]`,
    ':if ([:len $hosts] != 1) do={ :error "Expected exactly one HotSpot profile for the PasoFi login name; nothing changed" }',
    ':local profile [/ip hotspot profile get [:pick $hosts 0] name]',
    ':local source [/ip hotspot profile get [:pick $hosts 0] html-directory]',
    ':if ([:len $source] = 0) do={ :error "The profile has no portal directory; nothing changed" }',
    ':if ([:len [:tostr [/ip hotspot profile get [:pick $hosts 0] html-directory-override]]] != 0) do={ :error "A separate portal override is active; inspect it before installing" }',
    ':local base $source',
    ':local cut [:find $base "-pasofi-"]',
    ':if ([:typeof $cut] = "num") do={ :set base [:pick $base 0 $cut] }',
    `:local target ($base . ${routerString(`-pasofi-${release}`)})`,
    ':if ($target = $source) do={ :error "These pages are already live; nothing changed" }',
  ];
}
const rollbackNote = ':put ("Profile " . $profile . " uses " . $source . ". Roll back with: /ip hotspot profile set [find name=\\"" . $profile . "\\"] html-directory=\\"" . $source . "\\"")';
const switchProfile = [
  '/ip hotspot profile set [find name=$profile] html-directory=$target',
  ':if ([/ip hotspot profile get [find name=$profile] html-directory] != $target) do={ :error "Portal directory did not switch" }',
  ':put "PasoFi voucher portal installed."',
];

// Small routers (G0, a hAP lite) crash on one large import, so a release is
// written as pieces of at most maxBytes, imported one at a time. Part 1 only
// copies the live folder's files and part 2 only checks the copy; each
// middle part rewrites and verifies its own pages; the last part checks
// everything again and switches the profile.
export async function buildRelease({ release, site, maxBytes = 6144 }) {
  if (typeof release !== 'string' || !/^[0-9]{8}[a-z]?$/.test(release)) throw Error('release must be a date such as 20261221, optionally with one letter');
  // The routers share one login name, so an installer cannot notice that it was
  // built for the other site. Never let a release fall back to a default label.
  for (const field of ['siteLabel', 'nasId']) if (!site || typeof site !== 'object' || typeof site[field] !== 'string') {
    throw Error(`A release needs a site configuration that names this router's ${field}`);
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 2048 || maxBytes > 65536) throw Error('maxBytes must be 2048–65536');
  const config = siteConfig(site), pages = await renderPages(config);
  const find = findLiveProfile(new URL(config.hotspotOrigin).hostname, release);
  const groups = [];
  const size = lines => Buffer.byteLength(lines.join('\n')) + 400;
  for (const [name, contents] of Object.entries(pages)) {
    const lines = writePage(name, contents), last = groups.at(-1);
    if (last && size([...find, ...last.lines, ...lines]) <= maxBytes) { last.names.push(name); last.lines.push(...lines); }
    else groups.push({ names: [name], lines });
  }
  const total = groups.length + 3;
  const script = lines => ['{', ...find, ...lines, '}'].join('\n') + '\n';
  const needsCopy = ':if ([:len [/file find where name=$target]] != 1) do={ :error "Run part 1 first; nothing changed" }';
  const pieces = [
    script([...copyFiles(), `:put ("PasoFi pages part 1 of ${total}: copied " . $copied . " files. Now import part 2")`]),
    script([needsCopy, ...checkCopy(pages), `:put ${routerString(`PasoFi pages part 2 of ${total}: every file is copied`)}`]),
    ...groups.map(({ names, lines }, index) => script([needsCopy, ...lines,
      `:put ${routerString(`PasoFi pages part ${index + 3} of ${total} written: ${names.join(', ')}`)}`])),
    script([
      ':if ([:len [/file find where name=$target]] != 1) do={ :error "Run the earlier parts first; profile unchanged" }',
      ...checkCopy(pages, { written: true }), rollbackNote, ...switchProfile,
    ]),
  ];
  for (const [index, piece] of pieces.entries()) if (Buffer.byteLength(piece) > maxBytes) throw Error(`Part ${index + 1} exceeds ${maxBytes} bytes`);
  return { pieces };
}
async function readSite(siteFile) {
  if (!siteFile) return {};
  const raw = await readFile(siteFile, 'utf8');
  if (Buffer.byteLength(raw) > 16384) throw Error('Site configuration exceeds 16 KiB');
  return JSON.parse(raw);
}
async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--release') {
    const [, release, directory, siteFile, extra] = args;
    if (!directory || !siteFile || extra) throw Error('Usage: node build-install.mjs --release YYYYMMDD OUTPUT_DIRECTORY SITE_CONFIG.json');
    const site = await readSite(siteFile), { pieces } = await buildRelease({ release, site }), single = 'single-pages';
    await mkdir(join(directory, single), { recursive: true, mode: 0o700 });
    const step = index => ({ 0: '-copy', 1: '-check', [pieces.length - 1]: '-switch' })[index] ?? '';
    const files = pieces.map((piece, index) => [`pasofi-pages-${release}-part${index + 1}-of-${pieces.length}${step(index)}.rsc`, piece]);
    // For a router that is too small for the page parts: its owner uploads these one by one.
    for (const [name, contents] of Object.entries(await buildPages(site))) files.push([join(single, name), contents]);
    for (const [name, contents] of files) await writeFile(join(directory, name), contents, { mode: 0o600, flag: 'wx' });
    console.log(`Prepared ${pieces.length} pieces in ${directory}; no router settings changed. Import them one at a time, each after the prompt returns. ${join(directory, single)} holds the same pages as single files, for G0.`);
    return;
  }
  const [source, target, profile, output, siteFile, extra] = args;
  if (!output || extra) throw Error('Usage: node build-install.mjs SOURCE_DIRECTORY NEW_DIRECTORY PROFILE OUTPUT.rsc [SITE_CONFIG.json]\n   or: node build-install.mjs --release YYYYMMDD OUTPUT_DIRECTORY SITE_CONFIG.json');
  const install = await buildInstall({ source, target, profile, site: await readSite(siteFile) }), copy = `${output.replace(/\.rsc$/, '')}-copy.rsc`;
  await writeFile(output, install, { mode: 0o600, flag: 'wx' });
  await writeFile(copy, buildCopy({ source, target }), { mode: 0o600, flag: 'wx' });
  console.log(`Prepared a site-specific welcome installer; no router settings changed. Import ${copy} first, then ${output}.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error instanceof SyntaxError ? 'Invalid site configuration JSON' : error.message); process.exitCode = 1; });
}
