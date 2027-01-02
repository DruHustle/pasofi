// Runs inside the prepaid-access container: an agent sells one bundle for cash on paper, with the service's own code and an open cash shift.
// Like tools/voucher.mjs, which sells without a payment; a refund needs a cash sale. Prints CODE SALE.
import { readFileSync } from 'node:fs'; import { createRequire } from 'node:module'; import { randomUUID } from 'node:crypto';
const root = process.cwd(), pg = createRequire(root + '/package.json')('pg'), { sellVoucher } = await import('file://' + root + '/dist/vouchers.js');
const { password, agent, siteId, bundle } = JSON.parse(process.env.LAB_INPUT), pool = new pg.Pool({ host: 'postgres', database: 'pamofi_prepaid_access', user: 'pamofi_bootstrap', password, max: 1 });
process.env.VOUCHER_DELIVERY_KEYS_JSON = readFileSync('/run/secrets/voucher_delivery_keys_json', 'utf8').trim();
const keys = (await import('file://' + root + '/dist/delivery-crypto.js')).loadDeliveryKeys(), terms = (await pool.query('SELECT price_minor,currency FROM bundle_versions WHERE id=$1', [bundle])).rows[0];
await pool.query('INSERT INTO agent_stock(agent_id,bundle_id,quantity) VALUES($1,$2,1) ON CONFLICT(agent_id,bundle_id) DO UPDATE SET quantity=agent_stock.quantity+1', [agent, bundle]);
const sale = await sellVoucher(pool, agent, siteId, bundle, randomUUID(), keys, { allowanceVersion: 2, siteInventory: true, delivery: 'paper', payment: { method: 'cash', confirmed: true, amountMinor: terms.price_minor, currency: terms.currency } });
console.log(sale.code, sale.saleId); await pool.end();
