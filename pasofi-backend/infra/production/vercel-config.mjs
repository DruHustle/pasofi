import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { X509Certificate, createPrivateKey } from 'node:crypto';

// The only names the gateway hands on for customers without internet access.
// They are written out in gateway/vercel-entrypoint.sh; a test keeps both equal.
// No name that Vercel serves: it answers for all its sites on one connection.
export const signinPassthroughNames = ['auth.onesa.eu', 'cdn.auth0.com'];
// The names this gateway answers itself for customers without a bundle: with its own
// certificates, and only ever for the site of that name. The start script writes them
// out again, with the host that serves each; a test keeps both equal. Never a wildcard,
// a staging name, or an internal page such as portainer or it-infrastructure.
export const onesaAppSite = 'pasofi.mobile.onesa.eu';
export const onesaOtherSites = [
  'onesa.eu', 'www.onesa.eu', 'portal.onesa.eu', 'account.onesa.eu', 'docs.onesa.eu', 'mobile.onesa.eu',
  'farmer.onesa.eu', 'factory.onesa.eu', 'drone.onesa.eu', 'robot.onesa.eu', 'logistics.onesa.eu', 'platform.onesa.eu',
  'security.onesa.eu', 'mobile-api.onesa.eu', 'farmer-api.onesa.eu', 'factory-api.onesa.eu', 'drone-api.onesa.eu',
  'robot-api.onesa.eu', 'logistics-api.onesa.eu', 'platform-api.onesa.eu', 'portal-api.onesa.eu', 'security-api.onesa.eu',
];
const appFile = /^pasofi-[0-9]+(?:\.[0-9]+){1,3}\.apk$/;

const dnsHostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const allowedHostname = value => dnsHostname.test(value) && !value.endsWith('.local') && !value.endsWith('.localhost');

export function splitOrigins(environment) {
  const host = environment.PAMOFI_PUBLIC_HOST;
  let hostUrl;
  try { hostUrl = new URL('https://' + host); } catch { /* rejected below */ }
  if (typeof host !== 'string' || host.length + 8 > 253 || isIP(host) ||
      !hostUrl || hostUrl.hostname !== host ||
      !allowedHostname(host)) {
    throw Error('Set a canonical DNS hostname for PAMOFI_PUBLIC_HOST.');
  }
  const value = environment.PAMOFI_PUBLIC_ORIGIN;
  let browser;
  try { browser = new URL(value); } catch { throw Error('Set the exact HTTPS frontend origin.'); }
  if (typeof value !== 'string' || value.length > 253 || browser.protocol !== 'https:' || browser.origin !== value ||
      browser.username || browser.password || browser.pathname !== '/' || browser.search || browser.hash ||
      isIP(browser.hostname) || browser.port || browser.hostname.length > 253 ||
      !allowedHostname(browser.hostname) || value === 'https://' + host) {
    throw Error('The frontend must use a canonical HTTPS DNS origin distinct from the Oracle API hostname.');
  }
  return { oracleOrigin: 'https://' + host, browserOrigin: value, host };
}

export async function protectedDirectory(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw Error('Use an absolute existing protected secret directory.');
  const original = resolve(value), metadata = await lstat(original);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && metadata.uid !== process.getuid())) {
    throw Error('The secret directory must be owned by this operator and private (0700).');
  }
  const directory = await realpath(original);
  const repository = await realpath(fileURLToPath(new URL('../../../', import.meta.url)));
  if (directory === repository || directory.startsWith(repository + '/')) throw Error('Keep the secret directory outside the repository.');
  return directory;
}

export async function protectedFile(directory, name, maximum = 65536, privateOnly = false) {
  const path = join(directory, name), metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 ||
      (metadata.mode & 0o022) !== 0 || (privateOnly && (metadata.mode & 0o077) !== 0) || metadata.size < 1 || metadata.size > maximum ||
      (typeof process.getuid === 'function' && metadata.uid !== process.getuid())) {
    throw Error('Secret/certificate file has unsafe ownership, type, links, mode or size.');
  }
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = await handle.stat();
    if (current.ino !== metadata.ino || current.dev !== metadata.dev || current.size !== metadata.size) throw Error('Secret file changed during inspection.');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

/** App files customers can download; anything else in the folder is a mistake. */
async function inspectAppDownloads(folder) {
  if (!isAbsolute(folder) || !(await lstat(folder)).isDirectory()) throw Error('Use the absolute folder that holds the Android app.');
  const files = (await readdir(folder)).sort();
  for (const name of files) {
    const metadata = await lstat(join(folder, name));
    // nginx reads the files as an unprivileged user, so they must be public.
    if (!appFile.test(name) || !metadata.isFile() || !metadata.size || (metadata.mode & 0o004) === 0) throw Error('The downloads folder may hold only readable pasofi-<version>.apk files.');
  }
  return files;
}

/** The gateway completes one word of the capabilities answer for the installed app (gateway/
 * onesa-app.conf.template). It replaces the first match in the text, so the service must
 * write that word exactly once and exactly like this; otherwise the app stops working. */
export async function inspectAppCapability(folder = fileURLToPath(new URL('../../services/prepaid-access-service/src', import.meta.url))) {
  const found = [];
  for (const name of (await readdir(folder)).filter(file => file.endsWith('.ts'))) {
    for (const line of (await readFile(join(folder, name), 'utf8')).split('\n')) {
      for (const match of line.matchAll(/\bmobileCookies\b[^,}]*|\bnativeCustomerApiVersion\b/gi)) found.push([name, match[0], /app\.get\('\/v1\/capabilities'/.test(line)].join());
    }
  }
  if (found.join() !== 'commerce.ts,mobileCookies:false,true') throw Error('The capabilities answer changed: the installed app would refuse the direct PasoFi route.');
}

/** The sites this gateway answers itself: one private folder, one certificate per group. */
async function inspectOnesaSites(value, served) {
  if (served.some(name => name === onesaAppSite || onesaOtherSites.includes(name))) throw Error('An Onesa site must not be the API or hotspot hostname.');
  await inspectAppCapability();
  const folder = await protectedDirectory(value), files = await readdir(folder), groups = {};
  for (const [group, names] of [['app', [onesaAppSite]], ['others', onesaOtherSites]]) {
    // Without files the gateway leaves the group out; anything else must be complete.
    if (!files.includes(`${group}.crt`) && !files.includes(`${group}.key`)) { groups[group] = 'off: no certificate'; continue; }
    const certificate = new X509Certificate(await protectedFile(folder, `${group}.crt`, 1048576));
    const key = createPrivateKey(await protectedFile(folder, `${group}.key`)), now = Date.now();
    // Exactly the names of the group. A browser may reuse a connection for every name that its
    // certificate covers, so a further name or a wildcard would lead requests to the wrong place.
    const covered = (certificate.subjectAltName ?? '').split(', ').sort().join();
    if (covered !== names.map(name => 'DNS:' + name).sort().join() || !certificate.checkPrivateKey(key) ||
        Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) {
      throw Error(`The certificate of the Onesa sites group ${group} must cover exactly its names, match its key and be valid now.`);
    }
    groups[group] = { names: names.length, certificateExpires: new Date(certificate.validTo).toISOString() };
  }
  if (Object.values(groups).every(group => typeof group === 'string')) throw Error('Issue a certificate for at least one group of Onesa sites first.');
  return groups;
}

export async function inspectVercelConfiguration(environment = process.env) {
  const origins = splitOrigins(environment);
  const directory = await protectedDirectory(environment.PAMOFI_SECRETS_DIR);
  const token = await protectedFile(directory, 'vercel_proxy_token', 65, true);
  if (!/^[0-9a-f]{64}\n?$/.test(token)) throw Error('The Vercel proxy token must be exactly 64 lowercase hexadecimal characters.');
  const certificate = new X509Certificate(await protectedFile(directory, 'public_tls_cert', 1048576));
  const key = createPrivateKey(await protectedFile(directory, 'public_tls_key', 65536));
  const now = Date.now();
  if (!certificate.checkHost(origins.host, { wildcards: false }) || !certificate.checkPrivateKey(key) ||
      Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) {
    throw Error('The public certificate/key must match the exact Oracle hostname and be within its validity period.');
  }
  let hotspotPortal;
  const hotspotCallback = environment.PASOFI_ONESA_HOTSPOT_REDIRECT_URI;
  if (hotspotCallback && environment.PASOFI_HOTSPOT_PORTAL !== 'true') throw Error('The hotspot callback requires the dedicated gateway.');
  const passthrough = environment.PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH || 'false';
  if (!['true', 'false'].includes(passthrough)) throw Error('Invalid sign-in pass-through flag.');
  const onesaSites = environment.PASOFI_HOTSPOT_ONESA_SITES || 'false';
  if (!['true', 'false'].includes(onesaSites)) throw Error('Invalid Onesa sites flag.');
  if ((passthrough === 'true' || onesaSites === 'true' || environment.PASOFI_APP_DOWNLOADS_DIR) && environment.PASOFI_HOTSPOT_PORTAL !== 'true') throw Error('Sign-in pass-through, Onesa sites and app downloads require the hotspot portal.');
  if (environment.PASOFI_HOTSPOT_PORTAL !== undefined && environment.PASOFI_HOTSPOT_PORTAL !== 'false') {
    if (environment.PASOFI_HOTSPOT_PORTAL !== 'true') throw Error('Invalid hotspot portal activation flag.');
    const value = environment.PASOFI_HOTSPOT_PUBLIC_ORIGIN;
    const portal = new URL(value);
    const aliases = JSON.parse(environment.PASOFI_PUBLIC_ORIGIN_ALIASES || '[]');
    const dedicatedEntries = Array.isArray(aliases) ? aliases.filter(alias => alias === 'https://hotspot.pasofi.mobile.onesa.eu').length : 0;
    if (portal.protocol !== 'https:' || portal.origin !== value || portal.port || !allowedHostname(portal.hostname) ||
        environment.PASOFI_HOTSPOT_PUBLIC_HOST !== portal.hostname ||
        !Array.isArray(aliases) || dedicatedEntries > 1 || aliases.length - dedicatedEntries > 3 || !aliases.includes(value) ||
        !certificate.checkHost(portal.hostname, { wildcards: false })) throw Error('Qualify the exact portal origin, aliases and certificate.');
    for (const alias of aliases) {
      const url = new URL(alias);
      if (url.protocol !== 'https:' || url.origin !== alias) throw Error('Invalid public origin alias.');
    }
    const assets = environment.PASOFI_HOTSPOT_WEB_DIR;
    if (!assets || !isAbsolute(assets) || !(await lstat(assets)).isDirectory()) throw Error('Use the absolute qualified hotspot build directory.');
    if (await readFile(join(assets, 'hotspot-build.json'), 'utf8') !== '{"apiPrefix":"/portal-api"}\n' ||
        !(await readFile(join(assets, 'index.html'), 'utf8')).includes('/assets/')) throw Error('Build the matching hotspot frontend.');
    hotspotPortal = { origin: value, apiPrefix: '/portal-api', status: 'prepared-only' };
    if (passthrough === 'true') {
      // A browser may reuse an open PasoFi connection for any other name that has the
      // same address and is covered by its certificate. That request would never reach
      // the real host, so the gateway certificate must not cover a passed name.
      if (signinPassthroughNames.some(name => certificate.checkHost(name))) throw Error('The gateway certificate must not cover a name that is passed through.');
      hotspotPortal.signinPassthrough = signinPassthroughNames;
    }
    if (onesaSites === 'true') {
      // The services accept changes only from an origin they know.
      if (![origins.browserOrigin, ...aliases].includes('https://' + onesaAppSite)) throw Error('The PasoFi website must be the public origin or one of its aliases.');
      hotspotPortal.onesaSites = await inspectOnesaSites(environment.PASOFI_ONESA_SITES_TLS_DIR, [origins.host, portal.hostname]);
    }
    if (environment.PASOFI_APP_DOWNLOADS_DIR) hotspotPortal.appDownloads = await inspectAppDownloads(environment.PASOFI_APP_DOWNLOADS_DIR);
    if (hotspotCallback) {
      if (hotspotCallback !== value + '/onesa-callback.html' || value === origins.browserOrigin ||
          (environment.PASOFI_ONESA_MODE || 'managed') !== 'managed' ||
          (environment.PASOFI_ONESA_ISSUER || 'https://auth.onesa.eu/') !== 'https://auth.onesa.eu/' ||
          !(await readFile(join(assets, 'hotspot-onesa-callback.html'), 'utf8')).includes('data-api-prefix="/portal-api"') ||
          !(await lstat(join(assets, 'onesa-callback.js'))).isFile()) throw Error('Qualify the dedicated hosted Onesa callback and build.');
      hotspotPortal.customerCallback = hotspotCallback;
    }
  }
  return {
    status: 'prepared-only', browserOrigin: origins.browserOrigin, oracleOrigin: origins.oracleOrigin,
    certificateExpires: new Date(certificate.validTo).toISOString(),
    checks: ['separate-https-origins', 'private-secret-directory', 'proxy-token-format', 'matching-current-certificate-and-key'],
    remaining: ['public-dns-and-certificate-chain', 'vercel-protected-environment', 'live-proxy-cookie-origin-and-client-ip-acceptance'],
    ...(hotspotPortal ? { hotspotPortal } : {}),
  };
}
