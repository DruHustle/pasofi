// The real production Compose files of the version under test, rendered once and then fitted into
// the lab: local images, every part in the chosen version, no open port, no way out.
import { execFileSync } from 'node:child_process'; import { existsSync, readFileSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
import { gatewayAddress, lab, names, nets, onesa, online, project, radiusAddress, routerImage, services, sites, state, volume } from './config.mjs';
const production = join(lab, 'src/now/pasofi-backend/infra/production'), here = join(lab, 'src/now');
export function render(want) {
  const v = want.versions, secrets = join(state, 'secrets'), siteIds = JSON.stringify(Object.values(sites).map(s => s.siteId).concat(online));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, COMPOSE_DISABLE_ENV_FILE: '1', PAMOFI_SECRETS_DIR: secrets, PAMOFI_DATABASE_VOLUME: volume, PAMOFI_PUBLIC_HOST: names.api, PAMOFI_PUBLIC_ORIGIN: `https://${names.site}`,
    PASOFI_PUBLIC_ORIGIN_ALIASES: JSON.stringify([`https://${names.hotspot}`]), PAMOFI_SERVICES_SUBNET: `${nets.services}.0/24`, PAMOFI_COMMERCE_ENABLED: 'true', PAMOFI_CASH_CURRENCIES: '["USD"]', PAMOFI_AGENT_COMMISSION_BPS: '500',
    PAMOFI_CASH_CUSTOMER_GO: 'true', PAMOFI_CASH_APPROVED_SITE_IDS_JSON: siteIds, VOUCHER_DELIVERY_ACTIVE_KEY_ID: 'initial', RADIUS_CREDENTIAL_KEY_VERSION: '1', PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED: 'true', PAMOFI_TIME_ONLY_SALES_ENABLED: 'true',
    PAMOFI_RADIUS_QUALIFIED: 'true', PAMOFI_CUSTOMER_NETWORK_ENABLED: 'true', PAMOFI_TIME_ONLY_NETWORK_ENABLED: 'true', PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON: siteIds, PAMOFI_ROUTER_CONTROL_QUALIFIED: 'true', PAMOFI_ROUTER_CONTROL_DIR: join(state, 'router-control'),
    PAMOFI_RADIUS_TUNNEL_IP: radiusAddress, PAMOFI_RADIUS_SECRETS_DIR: join(state, 'radius'), PASOFI_KNOWN_PHONES: want.known, PASOFI_PHONES_PER_BUNDLE: want.phones ?? 'off', PASOFI_HOTSPOT_PUBLIC_HOST: names.hotspot, PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH: 'true', PASOFI_HOTSPOT_WEB_DIR: join(lab, 'build', v.portal, 'portal'),
    PASOFI_ONESA_CLIENT_ID: onesa.clientId, PASOFI_ONESA_AUDIENCE: onesa.audience, PASOFI_ONESA_SESSION_RENEWAL: 'true', PASOFI_ONESA_CUSTOMER_SESSION_DAYS: '30', PASOFI_ONESA_DIRECT_SIGNUP: 'true', PASOFI_ONESA_STAFF_ONBOARDING: 'true',
    PASOFI_ONESA_PUBLIC_JWKS: readFileSync(join(state, 'onesa-jwks.json'), 'utf8'), PASOFI_ONESA_HOTSPOT_REDIRECT_URI: `https://${names.hotspot}/onesa-callback.html`,
    PAMOFI_WEB_IMAGE: `${project}-web:${v.web}` };
  for (const s of services) env[`PAMOFI_${s === 'prepaid-access' ? 'PREPAID' : s.toUpperCase()}_IMAGE`] = `${project}-${s}:${v[s]}`;
  const files = ['compose.yaml', 'vercel.compose.yaml', 'hotspot-portal.compose.yaml', 'cash-sales.compose.yaml', 'onesa-staff.compose.yaml', '../radius-production/compose.yaml', 'router-control.compose.yaml'].flatMap(f => ['-f', join(production, f)]);
  const c = JSON.parse(execFileSync('docker', ['compose', '-p', project, '--profile', '*', ...files, 'config', '--format', 'json'], { env, maxBuffer: 1 << 24 }));
  const part = { 'identity-migrate': 'identity', 'prepaid-access-migrate': 'prepaid-access', 'network-migrate': 'network', 'notification-migrate': 'notification', 'assistant-migrate': 'assistant' };
  for (const [name, s] of Object.entries(c.services)) {
    const version = v[part[name] ?? name] ?? 'now';
    delete s.ports; delete s.build; if (name === 'radius-api') s.image = `${project}-network:${version}`;
    if (version === 'live') for (const m of s.volumes ?? []) if (m.source?.startsWith(here)) m.source = m.source.replace(here, join(lab, 'src/live'));
    if (!name.endsWith('-migrate')) delete s.profiles;
    s.pull_policy = 'never';
    // The lab must be up quickly and then leave the machine alone.
    if (s.healthcheck) Object.assign(s.healthcheck, { interval: '60s', start_period: '60s', start_interval: '1s', timeout: '10s' });
  }
  const s = c.services; s.radius.image = s.radius.image.replace(/^.*@/, 'freeradius/freeradius-server@');
  s.postgres.command.push('-c', 'fsync=off', '-c', 'full_page_writes=off'); s.postgres.mem_limit = '384m'; s.gateway.mem_limit = '256m';
  // Set on the server by files that are not in the repository.
  Object.assign(s.identity.environment, { PASOFI_ONESA_CUSTOMER_CLIENT_ID: onesa.customer.clientId, PASOFI_ONESA_CUSTOMER_CONNECTION: onesa.customer.connection, PASOFI_ONESA_MANAGEMENT_ORIGIN: `https://${onesa.managementHost}` });
  for (const name of ['onesa_signing_key', 'onesa_tls_cert', 'onesa_tls_key']) c.secrets[name] = { file: join(secrets, name) };
  s.onesa = { image: 'node:24.22.1-alpine', init: true, user: 'root', mem_limit: '128m', pids_limit: 60, pull_policy: 'never', restart: 'unless-stopped', command: ['node', '/lab/onesa.mjs'], networks: { public: { aliases: ['auth.onesa.eu'] }, onesa_identity_egress: { aliases: ['auth.onesa.eu', onesa.managementHost] } },
    environment: { LAB_ONESA: JSON.stringify(onesa) }, secrets: ['onesa_signing_key', 'onesa_tls_cert', 'onesa_tls_key', 'pasofi_onesa_client_secret'].map(source => ({ source })),
    volumes: [[join(lab, 'tools/onesa.mjs'), '/lab/onesa.mjs'], [join(here, 'pasofi-backend/local-tools/onesa-signin-lab'), '/fake']].map(([source, target]) => ({ type: 'bind', source, target, read_only: true })) };
  s.gateway.networks.public = { aliases: [names.api, names.hotspot] };
  s.network.extra_hosts = [`${names.login}=${nets.router_control}.${sites.K0.host}`, `${names.g0}=${nets.router_control}.${sites.G0.host}`];
  s.radius.networks.radius_ingress = { ipv4_address: radiusAddress };
  for (const [name, n] of Object.entries(c.networks)) { n.internal = true; delete n.driver_opts; if (nets[name]) n.ipam = { config: [{ subnet: `${nets[name]}.0/24` }] }; }
  s.website = { image: 'node:24.22.1-alpine', init: true, user: 'root', mem_limit: '160m', pids_limit: 100, pull_policy: 'never', restart: 'unless-stopped', working_dir: '/lab', command: ['node', '/lab/website.mjs'], networks: { public: {} },
    environment: { VERCEL: '1', NODEJS_HELPERS: '0', PAMOFI_ORACLE_API_ORIGIN: `https://${names.api}`, PAMOFI_PUBLIC_ORIGIN: `https://${names.site}`, PAMOFI_NATIVE_CUSTOMER_ENABLED: 'true', PAMOFI_NATIVE_CUSTOMER_QUALIFIED: 'true', NODE_EXTRA_CA_CERTS: '/run/secrets/internal_ca' },
    secrets: ['vercel_proxy_token', 'public_tls_cert', 'public_tls_key', 'internal_ca'].map(source => ({ source })),
    volumes: [[join(lab, 'tools/website.mjs'), '/lab/website.mjs'], [join(lab, 'build', v.site, 'main'), '/site'], [join(lab, 'src', v.site, 'pasofi-frontend/web'), '/web']].map(([source, target]) => ({ type: 'bind', source, target, read_only: true })) };
  for (const [key, site] of Object.entries(sites)) s[key === 'K0' ? 'router' : 'router-g0'] = {
    container_name: site.container, image: `${project}-router`, init: true, mem_limit: '1g', pids_limit: 400, pull_policy: 'never', restart: 'no', stop_grace_period: '2s', cap_add: ['NET_ADMIN', 'SYS_ADMIN'], security_opt: ['apparmor=unconfined'], sysctls: { 'net.ipv4.ip_forward': '1' },
    devices: ['/dev/net/tun', '/dev/kvm'].filter(d => d !== '/dev/kvm' || existsSync(d)).map(d => `${d}:${d}`), // without KVM the router is calculated, which is slow
    ...(key === 'K0' ? {} : { profiles: ['site2'] }), command: ['sh', '/lab/router/main.sh'],
    environment: { SITE: key, SITE_NAME: site.identity, LAN: site.lan, GATEWAY: gatewayAddress(), CONTROL: `${nets.router_control}.${site.host}` },
    networks: { public: { ipv4_address: `${nets.public}.${site.host}` }, radius_ingress: { ipv4_address: `${nets.radius_ingress}.${site.host}` }, router_control: { ipv4_address: `${nets.router_control}.${site.host}` } },
    volumes: [{ type: 'bind', source: lab, target: '/lab' }, { type: 'bind', source: routerImage, target: '/chr.zip', read_only: true }] };
  const file = join(state, 'compose.json'); writeFileSync(file, JSON.stringify(c, null, 1), { mode: 0o600 }); return file;
}
export const readState = () => JSON.parse(readFileSync(join(state, 'state.json'), 'utf8'));
