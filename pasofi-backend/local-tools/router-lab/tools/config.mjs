// Fixed values of the router lab. Everything here is made up.
import { readFileSync } from 'node:fs'; import { dirname, join } from 'node:path'; import { fileURLToPath } from 'node:url';
export const lab = join(dirname(fileURLToPath(import.meta.url)), '..'), state = join(lab, 'state'), results = join(lab, 'results'), project = 'pasofi-routerlab', volume = `${project}-database`;
export const services = ['identity', 'prepaid-access', 'network', 'notification', 'assistant'];
// What can run in the version under test ("now") or the live one ("live"), each by itself.
export const parts = {
  identity: 'service', 'prepaid-access': 'service', network: 'service', notification: 'service', assistant: 'service',
  'radius-api': 'the RADIUS authority (radius-server.js), runs the image of "network"', 'internal-gateway': 'internal.conf', gateway: 'the public gateway files',
  radius: 'default.conf and rest.conf of FreeRADIUS', web: 'nginx in front of the services', portal: 'the Wi-Fi page (hotspot.pasofi.mobile.onesa.eu)', site: 'the main website with its relay',
  pages: 'the pages on the router', settings: 'the router settings of known-phones (now: on, live: off)' };
// PasoFi's router scripts ask for a router called K0 or G0, so the two made-up ones have these names.
export const sites = {
  K0: { name: 'Lab One', siteId: '00000000-0000-4000-8000-000000000001', nasId: '00000000-0000-4000-8000-00000000000a', client: 'lab_one_k0', identity: 'Router.Lab-K0.Hotspot', container: `${project}-router`, host: 50, lan: '10.231.0' },
  G0: { name: 'Lab Two', siteId: '00000000-0000-4000-8000-000000000002', nasId: '00000000-0000-4000-8000-00000000000b', client: 'lab_two_g0', identity: 'Router.Lab-G0.Hotspot', container: `${project}-router-g0`, host: 51, lan: '10.232.0' } };
export const online = '0a11e000-0000-4000-8000-000000000001' /* reserved by migration 046 */, agent = '00000000-0000-4000-8000-0000000000a1';
export const nets = { services: '10.233.1', public: '10.233.2', radius_ingress: '10.233.3', router_control: '10.233.4' };
export const radiusAddress = `${nets.radius_ingress}.10`;
// The address that PasoFi's own router scripts name as the gateway, read from there. In the lab it exists only inside the router containers.
export const gatewayAddress = () => /:local gateway (\d+\.\d+\.\d+\.\d+)/.exec(readFileSync(join(lab, 'src/now/pasofi-backend/pasofi-routeros/portal/sign-in-access/sign-in-access-add.rsc'), 'utf8'))[1];
// The same for the addresses of the tunnels in which PasoFi measures a site's line.
export const tunnelAddresses = () => [...new Set(readFileSync(join(lab, 'src/now/pasofi-backend/pasofi-routeros/portal/free-time/speed-server-access.rsc'), 'utf8').match(/\b\d+\.\d+\.\d+\.\d+\b/g))];
export const names = { site: 'pasofi.mobile.onesa.eu', api: 'api.pasofi.mobile.onesa.eu', hotspot: 'hotspot.pasofi.mobile.onesa.eu', login: 'login.pasofi.mobile.onesa.eu', g0: 'login-g0.pasofi.mobile.onesa.eu' /* only for router control */ };
// MikroTik's free test router for this machine's processor, fetched by get-router.sh.
export const routerVersion = '7.25.1', routerImage = join(lab, 'download', `chr-${routerVersion}${process.arch === 'arm64' ? '-arm64' : ''}.img.zip`);
export const onesa = { clientId: 'pasofi_onesa_router_lab', audience: 'https://api.pasofi.mobile.onesa.eu', recordIssuer: 'https://portal.onesa.eu/api/v1/identity', managementHost: 'lab-tenant.auth0.com',
  customer: { clientId: 'pasofi_customer_router_lab', connection: 'pasofi-customers' }, redirectUris: ['https://pasofi.mobile.onesa.eu/onesa-callback.html', 'https://hotspot.pasofi.mobile.onesa.eu/onesa-callback.html', 'https://pasofi.mobile.onesa.eu/native/onesa-callback.html'] };
export const staff = { admin: { subject: 'a1d2e3f4-0000-4000-8000-00000000ad01', id: '00000000-0000-4000-8000-0000000000ad' }, agent: { subject: 'a9e17000-0000-4000-8000-00000000a901', id: agent } }; // the personas of fake-onesa.mjs
