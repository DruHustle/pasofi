// Runs inside the prepaid-access container: sells vouchers with the service's own code.
import { readFileSync } from 'node:fs'; import { createRequire } from 'node:module'; import { randomUUID } from 'node:crypto';
const root = process.cwd();
const pg = createRequire(root + '/package.json')('pg'), { sellVoucher } = await import('file://' + root + '/dist/vouchers.js');
const { password, agent, siteId, bundle, count } = JSON.parse(process.env.LAB_INPUT);
const pool = new pg.Pool({ host: 'postgres', database: 'pamofi_prepaid_access', user: 'pamofi_bootstrap', password, max: 1 });
process.env.VOUCHER_DELIVERY_KEYS_JSON = readFileSync('/run/secrets/voucher_delivery_keys_json', 'utf8').trim();
const { loadDeliveryKeys } = await import('file://' + root + '/dist/delivery-crypto.js'), keys = loadDeliveryKeys(); // the key id comes from the container's own setting
for (let i = 0; i < count; i++) {
  await pool.query('INSERT INTO agent_inventory(agent_id,bundle_id,quantity) VALUES($1,$2,1) ON CONFLICT(agent_id,bundle_id) DO UPDATE SET quantity=agent_inventory.quantity+1', [agent, bundle]);
  console.log((await sellVoucher(pool, agent, siteId, bundle, randomUUID(), keys, { allowanceVersion: 2 })).code);
}
await pool.end();
