// Once: made-up secrets, certificates of the lab's own authority, RADIUS material.
import { execFileSync } from 'node:child_process'; import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
import { lab, names, nets, onesa, radiusAddress, sites, state } from './config.mjs';
export async function prepare() {
  if (existsSync(join(state, 'prepared'))) return;
  const infra = join(lab, 'src/now/pasofi-backend/infra'), secrets = join(state, 'secrets'), tls = join(state, 'tls');
  const node = (file, ...args) => execFileSync(process.execPath, [join(infra, 'production', file), ...args], { stdio: 'pipe' });
  node('generate-secrets.mjs', '--directory', secrets, '--new-install-only'); node('generate-vercel-secret.mjs', '--directory', secrets, '--add-vercel-proxy');
  mkdirSync(tls, { recursive: true });
  const openssl = (...args) => execFileSync('openssl', args, { cwd: tls, stdio: 'pipe' });
  // Complete, because new versions of Python refuse an authority whose certificate does not say what it is for.
  writeFileSync(join(tls, 'ca.cnf'), '[req]\ndistinguished_name=name\nx509_extensions=authority\n[name]\n[authority]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '365', '-subj', '/CN=PasoFi router lab authority', '-config', 'ca.cnf');
  const leaf = (name, dns) => {
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${dns[0]}`);
    writeFileSync(join(tls, `${name}.ext`), `subjectAltName=${dns.map(d => 'DNS:' + d).join(',')}\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n`);
    openssl('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${name}.crt`, '-days', '300', '-extfile', `${name}.ext`);
  };
  const put = (from, to) => { copyFileSync(from, to); chmodSync(to, 0o444); };
  leaf('public', [names.site, names.api, names.hotspot]); leaf('internal', ['identity', 'prepaid', 'network', 'notification', 'assistant'].map(n => `${n}.internal`)); leaf('router', [names.login, names.g0]);
  leaf('onesa', ['auth.onesa.eu', onesa.managementHost]);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 }), secretFile = (name, text) => writeFileSync(join(secrets, name), text, { mode: 0o444 });
  secretFile('onesa_signing_key', privateKey.export({ type: 'pkcs8', format: 'pem' })); secretFile('pasofi_onesa_client_secret', randomBytes(48).toString('hex') + '\n');
  writeFileSync(join(state, 'onesa-jwks.json'), JSON.stringify({ keys: [{ ...createPublicKey(privateKey).export({ format: 'jwk' }), kid: 'lab', alg: 'RS256', use: 'sig' }] }));
  put(join(tls, 'ca.crt'), join(secrets, 'internal_ca'));
  for (const kind of ['public', 'internal', 'onesa']) { put(join(tls, `${kind}.crt`), join(secrets, `${kind}_tls_cert`)); put(join(tls, `${kind}.key`), join(secrets, `${kind}_tls_key`)); }
  const { prepare: radius } = await import(join(infra, 'radius-production/prepare.mjs'));
  await radius({ serverTunnelIp: radiusAddress, nases: Object.values(sites).map(s => ({ nasId: s.nasId, siteId: s.siteId, clientName: s.client, siteName: s.name, routerTunnelIp: `${nets.radius_ingress}.${s.host}`, loginUrl: `https://${names.login}/login` })) }, join(state, 'radius'));
  const control = join(state, 'router-control'); mkdirSync(join(control, 'ca'), { recursive: true });
  const rows = Object.entries(sites).map(([key, s]) => {
    const password = randomBytes(24).toString('base64url'), dir = join(state, 'router', key); mkdirSync(dir, { recursive: true });
    for (const f of ['ca.crt', 'router.crt', 'router.key']) put(join(tls, f), join(dir, f));
    writeFileSync(join(dir, 'control-password'), password); writeFileSync(join(dir, 'radius-secret'), readFileSync(join(state, 'radius', `nas-${s.client}.secret`), 'utf8').trim());
    put(join(tls, 'ca.crt'), join(control, 'ca', `${s.nasId}.pem`));
    return { nasId: s.nasId, url: `https://${key === 'K0' ? names.login : names.g0}/rest/`, username: 'pasofi-control', password, caFile: `/run/pamofi/routeros-ca/${s.nasId}.pem` };
  });
  writeFileSync(join(control, 'routers.json'), JSON.stringify(rows), { mode: 0o444 });
  writeFileSync(join(state, 'prepared'), new Date().toISOString());
}
