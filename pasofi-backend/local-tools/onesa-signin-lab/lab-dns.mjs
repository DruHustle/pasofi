// Preloaded into the lab's identity service (node --import). The identity
// service only sends Management API calls to an https://*.auth0.com origin, so
// the lab names its fake tenant that way and resolves exactly that one name to
// loopback. Every other name resolves normally.
import dns from 'node:dns';

const host = process.env.PASOFI_ONESA_LAB_LOOPBACK_HOST;
if (!host || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.auth0\.com$/.test(host)) throw Error('PASOFI_ONESA_LAB_LOOPBACK_HOST must name the lab tenant');
const lookup = dns.lookup;
dns.lookup = function labLookup(hostname, options, callback) {
  if (hostname !== host) return lookup.apply(this, arguments);
  if (typeof options === 'function') { callback = options; options = {}; }
  if (typeof options === 'number') options = { family: options };
  if (options?.all) return process.nextTick(callback, null, [{ address: '127.0.0.1', family: 4 }]);
  process.nextTick(callback, null, '127.0.0.1', 4);
};
