import {allowanceSaleAvailable,allowanceType,assertAllowanceContract,assertAllowanceSale,quoteAllowance,type AllowanceContractVersion} from './allowances.js';
import {createHash, randomInt, randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {seal, unseal, type DeliveryKeys} from './delivery-crypto.js';
import {phonesField} from './own-phone.js';
import {VoucherError} from './vouchers.js';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
type CashSiteQualifier = (siteId:string) => boolean;
type SaleSite = {site_id:string;site_name:string};
export const referenceHash = (code: string) => createHash('sha256').update(code).digest();
export function referenceStatus(row: Record<string, any>) {
 return row.sale_id ? 'ready' : row.cancelled_at ? 'cancelled' : row.expires_at.getTime() <= Date.now() ? 'expired' : 'pending';
}
export function referenceQuote(row: Record<string, any>,version:AllowanceContractVersion=1,sale?:SaleSite) {
 return row.bundle_id ? {bundleId: row.bundle_id, siteId: row.site_id??sale?.site_id??null, siteName: row.site_name??sale?.site_name??null, priceMinor: row.price_minor, currency: row.currency, ...quoteAllowance(row,version), validitySeconds: row.validity_seconds, ...phonesField(row)} : null;
}
export async function lookupCashReference(pool: Pool, code: string, siteId: string, agentId: string | null,qualified:CashSiteQualifier,version:AllowanceContractVersion=1) {
 // The agent uses this read to decide whether to collect cash. It does not
 // reserve stock. The sale transaction rechecks these conditions under lock.
 const {rows} = await pool.query(`
  SELECT p.sale_id, p.cancelled_at, p.expires_at, p.bundle_id, l.id AS site_id, COALESCE(p.site_name,a.site_name,l.name) AS site_name,
         p.price_minor, p.currency, p.allowance_type, p.byte_limit, p.validity_seconds, GREATEST(p.phones,b.phones) AS phones,
         l.enabled, b.published, s.id AS shift_id, i.quantity,
         ROW(p.price_minor,p.currency,p.allowance_type,p.byte_limit,p.validity_seconds)
         IS NOT DISTINCT FROM ROW(b.price_minor,b.currency,b.allowance_type,b.byte_limit,b.validity_seconds) AS current_terms
    FROM receipt_pairings p
    JOIN sales_locations l ON l.id=$2 AND (p.site_id IS NULL OR p.site_id=l.id)
    JOIN bundle_versions b ON b.id=p.bundle_id
    LEFT JOIN agent_sales a ON a.id=p.sale_id
    LEFT JOIN cash_shifts s ON s.agent_id=$3 AND s.site_id=l.id AND s.currency=p.currency AND s.closed_at IS NULL AND NOT s.refund_only
    LEFT JOIN agent_stock i ON i.agent_id=$3 AND i.bundle_id=p.bundle_id
   WHERE p.code_hash=$1 AND (p.sale_id IS NULL OR a.site_id=l.id)`, [referenceHash(code),siteId,agentId]);
 const row=rows[0];
 if(!row)return null;
 assertAllowanceContract(row,version);
 const status=referenceStatus(row);
 if(agentId && status==='pending') {
  assertAllowanceSale(row,version,siteId);
  if(!row.enabled)throw new VoucherError('site_unavailable');
  if(!qualified(siteId))throw new VoucherError('cash_site_not_accepted');
  if(!row.published)throw new VoucherError('bundle_unavailable');
  if(!row.current_terms)throw new VoucherError('pairing_terms_mismatch');
  if(!row.shift_id)throw new VoucherError('shift_required');
  if(!row.quantity)throw new VoucherError('out_of_stock');
 }
 return {status,expiresAt:row.expires_at,quote:referenceQuote(row,version)};
}

export async function createCashReference(pool: Pool, customerId: string, requestKey: string, bundleId: string, siteId: string|null, keys: DeliveryKeys,qualified:CashSiteQualifier,version:AllowanceContractVersion=1) {
 const client = await pool.connect();
 try {
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`cash-reference:${customerId}:${requestKey}`]);
  let row = (await client.query('SELECT * FROM receipt_pairings WHERE customer_id=$1 AND request_key=$2', [customerId, requestKey])).rows[0];
  const replayed = !!row;
  if(row)assertAllowanceContract(row,version);
  if (row && (row.bundle_id !== bundleId || row.site_id !== siteId)) throw new VoucherError('idempotency_conflict');
  if (!row) {
   const item = (await client.query(`SELECT b.*,l.name AS site_name FROM bundle_versions b
    LEFT JOIN sales_locations l ON l.id=$2 AND l.enabled
    WHERE b.id=$1 AND b.published AND ($2::uuid IS NULL OR l.id IS NOT NULL)`, [bundleId, siteId])).rows[0];
   if (!item) throw new VoucherError('site_or_bundle_unavailable');
   assertAllowanceSale(item,version,siteId??undefined);
   if(siteId===null){
    const locations=await client.query<{id:string}>('SELECT id FROM sales_locations WHERE enabled');
    if(!locations.rows.some(location=>qualified(location.id)&&allowanceSaleAvailable(item,location.id)))throw new VoucherError('site_or_bundle_unavailable');
   }
   const id = randomUUID(), code = Array.from({length: 10}, () => alphabet[randomInt(alphabet.length)]).join(''), encrypted = seal(code, keys, `pairing:${id}`);
   row = (await client.query(`INSERT INTO receipt_pairings(id,customer_id,request_key,code_hash,key_id,code_cipher,code_iv,code_tag,expires_at,bundle_id,site_id,site_name,price_minor,currency,byte_limit,validity_seconds,allowance_type)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '5 minutes',$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
    [id,customerId,requestKey,referenceHash(code),encrypted.keyId,encrypted.cipher,encrypted.iv,encrypted.tag,bundleId,siteId,item.site_name,item.price_minor,item.currency,item.byte_limit,item.validity_seconds,allowanceType(item)])).rows[0];
  }
  const code = unseal({keyId:row.key_id,iv:row.code_iv,cipher:row.code_cipher,tag:row.code_tag}, keys, `pairing:${row.id}`);
  const sale = row.sale_id && row.site_id===null
   ? (await client.query<SaleSite>('SELECT site_id,site_name FROM agent_sales WHERE id=$1',[row.sale_id])).rows[0] : undefined;
  await client.query('COMMIT');
  return {pairing: {id: row.id, code, expiresAt: row.expires_at, status: referenceStatus(row), quote: referenceQuote(row,version,sale)}, replayed};
 } catch (error) { await client.query('ROLLBACK'); throw error; }
 finally { client.release(); }
}

export async function cancelCashReference(pool: Pool, customerId: string, id: string,version:AllowanceContractVersion=1) {
 const client = await pool.connect();
 try {
  await client.query('BEGIN');
  const row = (await client.query('SELECT * FROM receipt_pairings WHERE id=$1 AND customer_id=$2 FOR UPDATE', [id, customerId])).rows[0];
  if (!row) { await client.query('COMMIT'); return null; }
  assertAllowanceContract(row,version);
  if (row.sale_id) throw new VoucherError('pairing_already_paid');
  await client.query('UPDATE receipt_pairings SET cancelled_at=COALESCE(cancelled_at,now()) WHERE id=$1', [id]);
  await client.query('COMMIT');
  return {status: 'cancelled'};
 } catch (error) { await client.query('ROLLBACK'); throw error; }
 finally { client.release(); }
}
