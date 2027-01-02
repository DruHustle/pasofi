#!/usr/bin/env node
// Print the guard batch of a site in service, for /etc/pamofi/site01/guard.nft:
//   node guard-batch.mjs 01 > guard.nft
// It is the file oracle-firewall.nft.review of plan.mjs. Keys, endpoint and route inventories do not
// occur in it, so placeholders do here. It prints only the batch that the site's guard script is pinned to.
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {buildPlan} from './plan.mjs';

const sites = {
  '01': {port: 51821, serverTunnelIp: '10.77.254.1', routerTunnelIp: '10.77.254.2'},
  '02': {port: 51823, serverTunnelIp: '10.77.254.4', routerTunnelIp: '10.77.254.5'},
};
const site = process.argv[2];
if (!Object.hasOwn(sites, site ?? '') || process.argv.length !== 3) { console.error('Usage: node guard-batch.mjs 01|02 > guard.nft'); process.exit(2); }
const key = byte => Buffer.alloc(32, byte).toString('base64');
const text = buildPlan({...sites[site], serverInterface: `pfi-site${site}`, serverEndpoint: '1.1.1.1', serverPublicKey: key(1), routerPublicKey: key(2),
  routerNetworks: ['192.168.88.0/24'], serverNetworks: ['172.20.0.0/16']})['oracle-firewall.nft.review'];
const pinned = (await readFile(new URL(`./site${site}-firewall.sh`, import.meta.url), 'utf8')).match(/^readonly nft_sha256=(\w{64})$/m)?.[1];
if (createHash('sha256').update(text).digest('hex') !== pinned) { console.error(`site${site}-firewall.sh is pinned to another batch.`); process.exit(1); }
process.stdout.write(text);
