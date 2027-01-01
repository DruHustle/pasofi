import {allowanceType,assertAllowanceContract,assertAllowanceSale,type AllowanceContractVersion} from './allowances.js';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {loadDeliveryKeys,seal,unseal,type DeliveryKeys} from './delivery-crypto.js';
import {phonesMode} from './grants.js';
import {issueCashInvoice,normalizeInvoiceDelivery} from './invoices.js';
import {paymentOnItsWay} from './ended-bundle.js';
const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** `newerCode`: the customer's newest code still opens everything, so the pages can ask for that one. */
export class VoucherError extends Error { constructor(public readonly code:string,public readonly extra:{newerCode?:true}={}){ super(code); } }
async function tx<T>(pool:Pool, fn:(client:PoolClient)=>Promise<T>):Promise<T> {
  const client=await pool.connect();
  try { await client.query('BEGIN'); const result=await fn(client); await client.query('COMMIT'); return result; }
  catch(error){await client.query('ROLLBACK');throw error;} finally{client.release();}
}
export function normalized(value:string):string { return value.toUpperCase().replace(/[-\s]/g,''); }
export function digest(value:string):Buffer { return createHash('sha256').update(value).digest(); }
export const voucherCodePattern=/^[A-HJ-NP-Z2-9]{16}$/;
function decrypt(row:{id:string;sale_id:string|null;ecocash_credit_id:string|null;bench_issue_id?:string|null;key_id:string;code_iv:Buffer;code_cipher:Buffer;code_tag:Buffer},keys:DeliveryKeys):string {
 const source=row.sale_id ?? (row.bench_issue_id ? `bench:${row.bench_issue_id}` : `ecocash:${row.ecocash_credit_id}`);
 return unseal({keyId:row.key_id,iv:row.code_iv,cipher:row.code_cipher,tag:row.code_tag},keys,`${source}:${row.id}`);
}
/** Customer SMS text: the PasoFi brand and the published bundle name, never the versioned internal id. */
export function voucherSmsMessage(bundleId:string,code:string,demo=false,phones=1){
 const name=bundleId.replace(/(?:-[0-9]+(?:gb|mb))?-v[0-9]+$/i, '').replaceAll('-',' ').toUpperCase();
 return `PasoFi ${demo?'demo ':''}${name} voucher: ${code}. Redeem on PasoFi Wi-Fi. ${phones>1&&phonesMode()==='on'?`Same code on up to ${phones} phones. `:''}Keep this code private.`;
}
export function newCode(length=16){return Array.from({length},()=>alphabet[randomInt(alphabet.length)]).join('');}
export function format(code:string){return code.match(/.{4}/g)!.join('-');}
// A pre-printed card supplies its own code; every other source draws a new one.
async function makeVoucher(client:PoolClient,source:{saleId:string}|{creditId:string}|{benchId:string},parentId:string|null,key:DeliveryKeys,preset?:string){
  const saleId='saleId' in source?source.saleId:null, creditId='creditId' in source?source.creditId:null;
  const benchId='benchId' in source?source.benchId:null;
 const origin=saleId ?? (benchId ? `bench:${benchId}` : `ecocash:${creditId}`);
 const code=preset??newCode(), id=randomUUID(), encrypted=seal(code,key,`${origin}:${id}`);
  await client.query(`INSERT INTO issued_vouchers (id,sale_id,parent_id,code_hash,code_cipher,code_iv,code_tag,key_id,state,ecocash_credit_id,bench_issue_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'valid',$9,$10)`,[id,saleId,parentId,digest(code),encrypted.cipher,encrypted.iv,encrypted.tag,encrypted.keyId,creditId,benchId]);
  return {id,code:format(code)};
}
// Operator CLI only. Repeating an issue ID recovers the same voucher.
export async function issueBenchVoucher(pool:Pool, id:string, siteId:string, keys:DeliveryKeys) {
 return tx(pool,async client=>{
  await client.query('INSERT INTO bench_voucher_issues(id,site_id) SELECT $1,id FROM sales_locations WHERE id=$2 AND enabled AND kind=\'physical\' ON CONFLICT(id) DO NOTHING',[id,siteId]);
  const issue=(await client.query("SELECT site_id,issued_at + interval '2 hours' > clock_timestamp() AS usable FROM bench_voucher_issues WHERE id=$1 FOR UPDATE",[id])).rows[0];
  if(!issue || issue.site_id!==siteId || !issue.usable)throw new VoucherError('bench_issue_unavailable');
  const prior=(await client.query('SELECT * FROM issued_vouchers WHERE bench_issue_id=$1',[id])).rows[0];
  if(prior && prior.state!=='valid')throw new VoucherError('bench_issue_used');
  return prior ? format(decrypt(prior,keys)) : (await makeVoucher(client,{benchId:id},null,keys)).code;
 });
}
// The credit writer holds the credit lock and writes its delivery event in the same transaction.
export async function createEcoCashVoucher(client:PoolClient,creditId:string,keys:DeliveryKeys):Promise<string>{
 const credit=(await client.query('SELECT allowance_type FROM ecocash_credits WHERE id=$1 FOR UPDATE',[creditId])).rows[0];
 if(!credit)throw new VoucherError('credit_unavailable');
 if(allowanceType(credit)!=='metered')throw new VoucherError('time_only_ecocash_unsupported');
 return (await makeVoucher(client,{creditId},null,keys)).id;
}
// These domain functions are called only after the commerce boundary resolves
// the current MFA-verified staff role and enforces its approved site scope.
export type SaleOptions={allowanceVersion?:AllowanceContractVersion;replayOnly?:boolean;siteInventory?:boolean;commissionBps?:number;siteName?:string;delivery?:'receipt'|'sms'|'both'|'paper'|'card';pairingCode?:string;phone?:string;cardCode?:string;simulation?:boolean;payment?:unknown;invoiceDelivery?:unknown};
export async function sellVoucher(pool:Pool, agentId:string, siteId:string, bundleId:string, requestKey:string, deliveryKey:DeliveryKeys,options:SaleOptions={}) {
 const commissionBps=options.commissionBps??0,delivery=options.delivery??'receipt',version=options.allowanceVersion??1;
 // A paper handoff is a deliberate, separately persisted sale intent. Keep
 // the paired-private receipt default and reject mixed delivery authorities.
 const card=delivery==='card'?normalized(options.cardCode??''):null;
 if(!['receipt','sms','both','paper','card'].includes(delivery)||((delivery==='paper'||delivery==='card')&&(!options.siteInventory||options.pairingCode!==undefined||options.phone!==undefined))||(card!==null&&!voucherCodePattern.test(card))||(card===null&&options.cardCode!==undefined))throw new VoucherError('invalid_delivery');
 const payment=options.payment&&typeof options.payment==='object'&&!Array.isArray(options.payment)?options.payment as Record<string,unknown>:null;
 // Only a card sale names its card; other intents keep their original fingerprints.
 const intent={siteId,bundleId,delivery,pairingCode:options.pairingCode??null,phone:options.phone??null,...(card?{card:digest(card).toString('hex')}:{})};
 const legacyFingerprint=digest(JSON.stringify(intent));
 const invoiceDelivery=normalizeInvoiceDelivery(options.invoiceDelivery);
 const fingerprint=digest(JSON.stringify({...intent,payment:payment?{method:payment.method,confirmed:payment.confirmed,amountMinor:payment.amountMinor,currency:payment.currency}:null,...(invoiceDelivery.channel==='download'?{}:{invoiceDelivery})}));
 return tx(pool,async client=>{
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${agentId}:${requestKey}`]);
  const previous=await client.query('SELECT * FROM agent_sales WHERE agent_id=$1 AND idempotency_key=$2',[agentId,requestKey]);
  if(previous.rowCount){
    const sale=previous.rows[0];assertAllowanceContract(sale,version);
    const baseFingerprint=sale.payment_method==='cash'?fingerprint:legacyFingerprint,expectedFingerprint=allowanceType(sale)==='time_only'?digest('allowance:time_only:'+baseFingerprint.toString('hex')):baseFingerprint;
    if(sale.site_id!==siteId || sale.bundle_id!==bundleId || (sale.request_hash&&!sale.request_hash.equals(expectedFingerprint))) throw new VoucherError('idempotency_conflict');
    if((await client.query("SELECT id FROM cash_refunds WHERE sale_id=$1 AND state IN ('approved','paying','paid')",[sale.id])).rowCount)return {saleId:sale.id,voucherId:null,code:'',replayed:true};
    const voucher=await client.query("SELECT * FROM issued_vouchers WHERE sale_id=$1 AND state IN ('valid','redeemed')",[sale.id]);
    if(!voucher.rowCount) throw new VoucherError('delivery_unavailable');
    return {saleId:sale.id,voucherId:voucher.rows[0].id,code:format(decrypt(voucher.rows[0],deliveryKey)),replayed:true};
  }
  if(options.replayOnly)throw new VoucherError('sale_not_recorded');
  if(!Number.isInteger(commissionBps)||commissionBps<0||commissionBps>10000)throw new VoucherError('invalid_commission');
  // Serialize a new sale with a location pause. The boundary's earlier read
  // cannot prevent a concurrent status change. Holding a shared row lock until
  // commit means a confirmed pause blocks subsequent sales, while replay above
  // still recovers already-paid receipts, including after a location is paused.
  let siteName=options.siteName??'';
  if(options.siteInventory){
   const location=(await client.query<{name:string;enabled:boolean}>('SELECT name,enabled FROM sales_locations WHERE id=$1 FOR SHARE',[siteId])).rows[0];
   if(!location?.enabled)throw new VoucherError('cash_sale_site_unavailable');
   siteName=location.name;
  }
  // The authenticated agent attests receipt of cash; this is not evidence from
  // a payment provider. Validate only after replay so older committed requests
  // remain recoverable without inventing cash evidence for historical sales.
  if(options.siteInventory&&(!payment||payment.method!=='cash'||payment.confirmed!==true))throw new VoucherError('cash_confirmation_required');
  // A withdrawal and a new sale must agree on which committed first. Paid
  // retries above still recover the original invoice after withdrawal.
  const product=await client.query('SELECT price_minor,currency,byte_limit::text,validity_seconds,allowance_type FROM bundle_versions WHERE id=$1 AND published=true FOR SHARE',[bundleId]);
  if(!product.rowCount) throw new VoucherError('bundle_unavailable');
  assertAllowanceSale(product.rows[0],version,siteId);
  // The scanned card must be unsold, still printable and for this bundle. Its
  // row lock makes a concurrent second scan or an administrator void wait.
  let cardId:string|null=null,phones=1;
  if(card){
   const found=(await client.query(`SELECT c.id,c.state,b.bundle_id,b.agent_id,b.phones FROM voucher_cards c JOIN voucher_card_batches b ON b.id=c.batch_id
     WHERE c.code_hash=$1 FOR UPDATE OF c`,[digest(card)])).rows[0];
   if(!found)throw new VoucherError('card_not_found');
   if(found.state==='sold')throw new VoucherError('card_already_sold');
   if(found.state!=='printed')throw new VoucherError('card_void');
   if(found.agent_id&&found.agent_id!==agentId)throw new VoucherError('card_other_agent');
   if(found.bundle_id!==bundleId)throw new VoucherError('card_bundle_mismatch');
   cardId=found.id;phones=found.phones;
  }
  if(options.siteInventory&&(!Number.isSafeInteger(payment!.amountMinor)||payment!.amountMinor!==product.rows[0].price_minor||payment!.currency!==product.rows[0].currency))throw new VoucherError('cash_amount_mismatch');
  let shiftId:string|null=null;
  if(options.siteInventory){
   const shift=(await client.query('SELECT id FROM cash_shifts WHERE agent_id=$1 AND site_id=$2 AND currency=$3 AND closed_at IS NULL AND NOT refund_only FOR UPDATE',[agentId,siteId,product.rows[0].currency])).rows[0];
   if(!shift)throw new VoucherError('shift_required');shiftId=shift.id;
  }
  const stock=options.siteInventory?
   await client.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2 FOR UPDATE',[agentId,bundleId]):
   await client.query('SELECT quantity FROM agent_inventory WHERE agent_id=$1 AND bundle_id=$2 FOR UPDATE',[agentId,bundleId]);
  if(!stock.rowCount || stock.rows[0].quantity<1) throw new VoucherError('out_of_stock');
  let pairedCustomer:string|null=null,pairingId:string|null=null;
  if(options.pairingCode){
   const pairing=await client.query('SELECT * FROM receipt_pairings WHERE code_hash=$1 AND expires_at>clock_timestamp() AND sale_id IS NULL AND cancelled_at IS NULL FOR UPDATE',[digest(normalized(options.pairingCode))]);
   if(!pairing.rowCount)throw new VoucherError('pairing_unavailable');
   const reference=pairing.rows[0],terms=product.rows[0];
   if(reference.expires_at.getTime()<=Date.now())throw new VoucherError('pairing_unavailable');
   if(reference.bundle_id!==bundleId||(reference.site_id!==null&&reference.site_id!==siteId)||reference.price_minor!==terms.price_minor||reference.currency!==terms.currency||String(reference.byte_limit)!==String(terms.byte_limit)||reference.validity_seconds!==terms.validity_seconds||allowanceType(reference)!==allowanceType(terms))throw new VoucherError('pairing_terms_mismatch');
   pairedCustomer=reference.customer_id;pairingId=reference.id;phones=reference.phones;
  }
  if(options.siteInventory&&['receipt','both'].includes(delivery)&&!pairingId)throw new VoucherError('pairing_required');
  if(options.siteInventory&&['sms','both'].includes(delivery)&&(!options.phone||!/^263[0-9]{9}$/.test(options.phone)))throw new VoucherError('invalid_phone');
  const item=product.rows[0], saleId=randomUUID();
  const baseFingerprint=options.siteInventory?fingerprint:legacyFingerprint,saleFingerprint=allowanceType(item)==='time_only'?digest('allowance:time_only:'+baseFingerprint.toString('hex')):baseFingerprint;
  await client.query(`INSERT INTO agent_sales (id,agent_id,site_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,start_by,site_name,commission_bps,commission_minor,delivery,simulation,request_hash,payment_method,cash_received_minor,cash_confirmed_at,shift_id,allowance_type,phones)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '30 days',$10,$11,$12,$13,$14,$15,$16,$17,CASE WHEN $16='cash' THEN now() ELSE NULL END,$18,$19,$20)`,[saleId,agentId,siteId,requestKey,bundleId,item.price_minor,item.currency,item.byte_limit,item.validity_seconds,siteName,commissionBps,Math.floor(item.price_minor*commissionBps/10000),delivery,options.simulation??true,saleFingerprint,options.siteInventory?'cash':null,options.siteInventory?item.price_minor:null,shiftId,allowanceType(item),phones]);
  if(options.siteInventory)await client.query('UPDATE agent_stock SET quantity=quantity-1 WHERE agent_id=$1 AND bundle_id=$2',[agentId,bundleId]);
  else await client.query('UPDATE agent_inventory SET quantity=quantity-1 WHERE agent_id=$1 AND bundle_id=$2',[agentId,bundleId]);
  if(options.siteInventory){
   const details=seal(JSON.stringify({phone:options.phone??null}),deliveryKey,`sale:${saleId}`);
   await client.query('INSERT INTO agent_sale_deliveries(sale_id,channel,key_id,payload_cipher,payload_iv,payload_tag,paired_customer_id) VALUES($1,$2,$3,$4,$5,$6,$7)',[saleId,delivery,details.keyId,details.cipher,details.iv,details.tag,pairedCustomer]);
   if(pairingId)await client.query('UPDATE receipt_pairings SET sale_id=$2 WHERE id=$1',[pairingId,saleId]);
  }
  const voucher=await makeVoucher(client,{saleId},null,deliveryKey,card??undefined);
  if(cardId)await client.query("UPDATE voucher_cards SET state='sold',sale_id=$2,sold_at=now() WHERE id=$1",[cardId,saleId]);
  if(options.siteInventory)await issueCashInvoice(client,saleId,invoiceDelivery,deliveryKey);
  await client.query("INSERT INTO event_outbox (id,event_type,event_version,aggregate_id,aggregate_version,correlation_id,payload) VALUES ($1,'agent.sale.created',1,$2,1,$3,$4)",[randomUUID(),saleId,randomUUID(),JSON.stringify({deliveryReference:saleId})]);
  return {saleId,voucherId:voucher.id,code:voucher.code,replayed:false};
 });
}
function voucherHash(raw:string):Buffer{
 const code=normalized(raw);
 if(code.length!==16 || [...code].some(c=>!alphabet.includes(c))) throw new VoucherError('invalid_or_used');
 return digest(code);
}
// The locked voucher with the terms of its sale, or why this code has no value.
async function lockVoucher(client:PoolClient,codeHash:Buffer,demo:boolean):Promise<Record<string,any>>{
 const result=await client.query(`SELECT v.*,s.bundle_id,s.allowance_type,s.byte_limit::text AS allowance,s.validity_seconds,s.phones,s.sold_at,s.start_by,s.start_by>=now() AS usable,d.paired_customer_id
   FROM issued_vouchers v JOIN agent_sales s ON s.id=v.sale_id LEFT JOIN agent_sale_deliveries d ON d.sale_id=s.id WHERE v.code_hash=$1 FOR UPDATE OF v`,[codeHash]);
 let v=result.rows[0];
 if(!v && demo) {
   // Reversal also locks the credit before the voucher. Once acquired, its state and
   // the voucher state must remain eligible until the entitlement write commits.
   const credit=(await client.query(`SELECT c.id FROM ecocash_credits c JOIN issued_vouchers v ON v.ecocash_credit_id=c.id
     WHERE v.code_hash=$1 AND c.environment='simulation' AND c.state='issued' FOR UPDATE OF c`,[codeHash])).rows[0];
   if(credit) v=(await client.query(`SELECT v.*,c.bundle_id,c.allowance_type,c.byte_limit::text AS allowance,c.validity_seconds,
     (SELECT b.phones FROM bundle_versions b WHERE b.id=c.bundle_id) AS phones,c.paid_at AS sold_at,c.start_by,c.start_by>=clock_timestamp() AS usable
     FROM issued_vouchers v JOIN ecocash_credits c ON c.id=v.ecocash_credit_id WHERE c.id=$1 AND v.code_hash=$2 FOR UPDATE OF v`,[credit.id,codeHash])).rows[0];
 }
 if(!v) v=(await client.query(`SELECT v.*, 'bench-qa'::text AS bundle_id, 'metered' AS allowance_type,
     '8388608' AS allowance, 600 AS validity_seconds, 1 AS phones, b.issued_at AS sold_at,
     b.issued_at + interval '2 hours' AS start_by, b.issued_at + interval '2 hours' > clock_timestamp() AS usable
     FROM issued_vouchers v JOIN bench_voucher_issues b ON b.id=v.bench_issue_id
     WHERE v.code_hash=$1 FOR UPDATE OF v`,[codeHash])).rows[0];
 if(!v){
  // A pre-printed card has no value until an agent records its cash sale.
  const card=(await client.query('SELECT state FROM voucher_cards WHERE code_hash=$1',[codeHash])).rows[0];
  throw new VoucherError(card?.state==='printed'?'card_not_activated':'invalid_or_used');
 }
 if(v.sale_id && (await client.query("SELECT id FROM cash_refunds WHERE sale_id=$1 AND state IN ('approved','paying','paid')",[v.sale_id])).rowCount)throw new VoucherError('voucher_refunded');
 return v;
}
/**
 * `endOthers` ends the guest's other windows that a code opened, so that whoever knows an older code
 * does not use this bundle too. It runs for a new code only, last before the bundle is written: when
 * it throws, the code keeps its worth.
 */
export async function redeemVoucher(pool:Pool, customerId:string, raw:string, demo=false,version:AllowanceContractVersion=1,endOthers?:()=>Promise<void>) {
 const codeHash=voucherHash(raw);
 return tx(pool,async client=>{
  const v=await lockVoucher(client,codeHash,demo);
  if(v.paired_customer_id&&v.paired_customer_id!==customerId)throw new VoucherError('invalid_or_used');
  assertAllowanceContract(v,version);
  if(v.state==='redeemed' && v.redeemed_by===customerId){
    const prior=await client.query('SELECT id FROM purchase_entitlements WHERE source_voucher_id=$1',[v.id]);
    if(!prior.rowCount) throw new VoucherError('unavailable');
    return {entitlementId:prior.rows[0].id,replayed:true};
  }
  if(v.state!=='valid' || !v.usable) throw new VoucherError('invalid_or_used');
  if(endOthers){await lockGuestWindows(client,customerId);await endOthers();}
  const entitlementId=randomUUID();
  await client.query(`INSERT INTO purchase_entitlements (id,order_id,source_voucher_id,customer_id,bundle_id,byte_limit,validity_seconds,purchased_at,start_by,allowance_type,phones)
    VALUES ($1,NULL,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[entitlementId,v.id,customerId,v.bundle_id,v.allowance,v.validity_seconds,v.sold_at,v.start_by,allowanceType(v),v.phones]);
  await client.query("UPDATE issued_vouchers SET state='redeemed',redeemed_by=$2 WHERE id=$1",[v.id,customerId]);
  return {entitlementId,replayed:false};
 });
}
/** SQL: this bundle can still be used, now or later. */
const unfinished=(e:string)=>`${e}.revoked_at IS NULL AND NOT (${e}.allowance_type='metered' AND ${e}.consumed_bytes>=${e}.byte_limit)
     AND CASE WHEN ${e}.activated_at IS NULL THEN ${e}.start_by>=now() ELSE ${e}.activated_at+make_interval(secs=>${e}.validity_seconds)>now() END`;
/** What a customer still has: bundles left to use, and money or cash codes that become one. */
async function possessions(client:Pool|PoolClient,customerId:string):Promise<{usable:boolean;boughtUsable:boolean;paying:boolean;cashCode:boolean}>{
 return (await client.query(`WITH own AS (
   SELECT e.source_voucher_id IS NULL AS bought,${unfinished('e')} AS usable
    FROM purchase_entitlements e WHERE e.customer_id=$1)
  SELECT COALESCE(bool_or(usable),false) AS usable,COALESCE(bool_or(bought AND usable),false) AS "boughtUsable",
   -- Money that is on its way, or that somebody at PasoFi still has to look at.
   ${paymentOnItsWay} OR EXISTS(SELECT 1 FROM provider_payment_attempts a JOIN purchase_orders o ON o.id=a.order_id
    WHERE o.customer_id=$1 AND o.status='awaiting_payment' AND o.expired_unused_at IS NULL AND (a.state='review'
     OR (a.state NOT IN ('failed','reversed') AND a.provider NOT IN ('stripe','stripe_test','ecocash_manual','ecocash_manual_test')))) AS paying,
   -- An agent may be taking cash for this code, or has taken it and the bundle is not redeemed yet.
   EXISTS(SELECT 1 FROM receipt_pairings p WHERE p.customer_id=$1 AND CASE WHEN p.sale_id IS NULL THEN p.cancelled_at IS NULL AND p.expires_at>now()
    ELSE EXISTS(SELECT 1 FROM issued_vouchers v JOIN agent_sales s ON s.id=v.sale_id WHERE v.sale_id=p.sale_id AND v.state='valid' AND s.start_by>=now()) END) AS "cashCode"
  FROM own`,[customerId])).rows[0];
}
/**
 * Until this transaction ends, nobody finds out whether a code may open this guest. A new payment
 * and a new voucher take this lock before they end the guest's other windows, so a window opened
 * just then either ends with them or sees the payment. Take it last: a payment holds its order by
 * then and a voucher its own row, and nobody who holds this lock waits for one of those.
 */
export const lockGuestWindows=(client:PoolClient,customerId:string)=>client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['guest-windows:'+customerId]);
/**
 * The voucher as a way back: the guest who holds this code, or null when this customer redeems it
 * like any other. A guest holds a code after redeeming it, and from the sale on when the agent sold
 * it for the guest's own cash code. Nothing is written here. `customerId` is null when a request is
 * repeated whose first answer got lost: it opened the guest and ended the window's own session.
 *
 * `windowInUse`: this window has something of its own left to use, which would be out of reach
 * afterwards. `boughtMore`: the guest also has a bundle left that was not paid with a code, or a
 * payment for one, and a code must never open more than codes paid for. `firstUsedAt`: when the
 * code's bundle was first connected, or null. `phones`: how many may use it at once.
 *
 * `newerCode`: several phones may use one bundle, and the guest has redeemed a newer code that is not
 * finished. Whoever still knows this older one must not get that bundle too; the newest code opens all.
 */
export async function voucherHolder(pool:Pool,customerId:string|null,raw:string,demo=false,version:AllowanceContractVersion=1):Promise<{guestId:string;windowInUse:boolean;boughtMore:boolean;newerCode:boolean;phones:number;firstUsedAt:Date|null}|null>{
 const codeHash=voucherHash(raw);
 return tx(pool,async client=>{
  const v=await lockVoucher(client,codeHash,demo);
  assertAllowanceContract(v,version);
  if(v.state==='valid'&&!v.usable)throw new VoucherError('voucher_expired');
  const guestId:string|null=v.state==='redeemed'?v.redeemed_by:v.state==='valid'?v.paired_customer_id??null:null;
  if(!guestId||guestId===customerId)return null;
  let firstUsedAt:Date|null=null,phones:number=v.phones,newerCode=false;
  if(v.state==='redeemed'){
   const bundle=(await client.query(`SELECT e.revoked_at,e.activated_at,e.phones,EXISTS(SELECT 1 FROM purchase_entitlements n WHERE n.customer_id=e.customer_id AND n.source_voucher_id IS NOT NULL AND n.added_at>e.added_at AND ${unfinished('n')}) AS newer,
     e.activated_at IS NULL AND e.start_by<now() AS expired,
     CASE WHEN e.activated_at IS NULL THEN NULL
      WHEN e.allowance_type='metered' AND e.consumed_bytes>=e.byte_limit
       THEN (SELECT LEAST(max(g.last_accounting_at),e.activated_at+make_interval(secs=>e.validity_seconds)) FROM access_grants g WHERE g.entitlement_id=e.id)
      ELSE e.activated_at+make_interval(secs=>e.validity_seconds) END<now()-interval '1 day' AS used_up
    FROM purchase_entitlements e WHERE e.source_voucher_id=$1`,[v.id])).rows[0];
   if(!bundle)throw new VoucherError('unavailable');
   if(bundle.revoked_at)throw new VoucherError('invalid_or_used');
   if(bundle.used_up)throw new VoucherError('voucher_used_up');
   if(bundle.expired)throw new VoucherError('voucher_expired');
   firstUsedAt=bundle.activated_at;phones=bundle.phones;newerCode=bundle.newer&&phonesMode()==='on';
  }
  await lockGuestWindows(client,guestId);
  const window=customerId&&await possessions(client,customerId),guest=await possessions(client,guestId);
  return {guestId,windowInUse:!!window&&(window.usable||window.paying||window.cashCode),boughtMore:guest.boughtUsable||guest.paying,newerCode,phones,firstUsedAt};
 });
}
export async function replaceVoucher(pool:Pool, saleId:string, key:DeliveryKeys){
 return tx(pool,async client=>{
  const sale=await client.query('SELECT id,start_by>=now() AS usable FROM agent_sales WHERE id=$1 FOR UPDATE',[saleId]);
  if(!sale.rowCount || !sale.rows[0].usable) throw new VoucherError('replacement_unavailable');
  const current=await client.query("SELECT id,state FROM issued_vouchers WHERE sale_id=$1 AND state IN ('valid','redeemed') FOR UPDATE",[saleId]);
  if(!current.rowCount || current.rows[0].state!=='valid') throw new VoucherError('replacement_unavailable');
  await client.query("UPDATE issued_vouchers SET state='revoked' WHERE id=$1",[current.rows[0].id]);
  return makeVoucher(client,{saleId},current.rows[0].id,key);
 });
}

export async function readVoucher(pool:Pool|PoolClient,saleId:string,keys:DeliveryKeys,voucherId?:string){
 const rows=await pool.query(`SELECT v.*,r.state AS refund_state FROM issued_vouchers v LEFT JOIN cash_refunds r ON r.sale_id=v.sale_id
  WHERE v.sale_id=$1 AND ($2::uuid IS NULL OR v.id=$2) ORDER BY (v.state IN ('valid','redeemed')) DESC,v.created_at DESC,v.id DESC LIMIT 1`,[saleId,voucherId??null]);
 if(!rows.rowCount)throw new VoucherError('delivery_unavailable');const row=rows.rows[0];
 if(['approved','paying','paid'].includes(row.refund_state))return {id:row.id,code:'',state:row.refund_state==='paid'?'refunded':'voided_refund_due'};
 if(row.state==='revoked')throw new VoucherError('delivery_unavailable');
 return {id:row.id,code:format(decrypt(row,keys)),state:row.state};
}

/**
 * The codes that bring a customer's unfinished bundles back, by bundle. Whoever paid by showing a
 * ten-character cash code never saw the voucher code behind it, and nobody else may see it: it opens
 * the window of the guest who holds the bundle. So both the bundle and its voucher have to be this
 * customer's. A bundle paid by card or EcoCash has no code. A code that cannot be read is left out,
 * and the list of bundles is there without it.
 *
 * While several phones may use one bundle, this code is also the one for the customer's other phones,
 * and a code is shown only if `voucherHolder` would take it. So every bundle then has the newest code,
 * because that function refuses an older one. And there is none for an account, which signs in
 * instead, or while the guest also has a bundle or a payment without a code.
 */
export async function returnCodes(pool:Pool,customer:{id:string;guest:boolean},bundleIds:string[],keys:DeliveryKeys|null):Promise<Map<string,string>>{
 const codes=new Map<string,string>(),several=phonesMode()==='on';
 if(!keys||!bundleIds.length||(several&&!customer.guest))return codes;
 const rows=(await pool.query(`SELECT e.id AS bundle,EXISTS(SELECT 1 FROM cash_refunds r WHERE r.sale_id=v.sale_id AND r.state IN ('approved','paying','paid')) AS refunded,v.*
  FROM purchase_entitlements e JOIN issued_vouchers v ON v.id=e.source_voucher_id
  WHERE e.customer_id=$1 AND v.redeemed_by=$1 AND v.state='redeemed' AND ${unfinished('e')} ORDER BY e.added_at DESC,e.id DESC`,[customer.id])).rows;
 const read=(row:unknown)=>{try{return format(decrypt(row as Parameters<typeof decrypt>[0],keys));}catch{return undefined;/* Sealed with a key that is gone. */}};
 const show=(row:{bundle:string;refunded:boolean},code?:string)=>{if(code&&!row.refunded&&bundleIds.includes(row.bundle))codes.set(row.bundle,code);};
 if(!several){for(const row of rows)if(row.sale_id)show(row,read(row));return codes;}
 if(!rows.length||rows[0].refunded)return codes;
 const {boughtUsable,paying}=await possessions(pool,customer.id),newest=boughtUsable||paying?undefined:read(rows[0]);
 for(const row of rows)show(row,newest);
 return codes;
}

// Only the authenticated notification worker can use this lookup. Delivery retries
// read the already-issued code and always target the payer recorded with the credit.
export async function readEcoCashDelivery(pool:Pool,creditId:string,keys:DeliveryKeys,demo:boolean){
 if(!demo)return null;
 const row=(await pool.query(`SELECT v.*,c.bundle_id,(SELECT b.phones FROM bundle_versions b WHERE b.id=c.bundle_id) AS phones,c.phone_key_id,c.phone_iv,c.phone_cipher,c.phone_tag,
     c.state AS credit_state,c.start_by>clock_timestamp() AS usable
   FROM ecocash_credits c LEFT JOIN issued_vouchers v ON v.ecocash_credit_id=c.id
   WHERE c.id=$1 AND c.environment='simulation'`,[creditId])).rows[0];
 if(!row)return null;
 if(row.credit_state!=='issued'||!row.usable||row.state!=='valid')throw new VoucherError('ecocash_delivery_closed');
 const to=unseal({keyId:row.phone_key_id,iv:row.phone_iv,cipher:row.phone_cipher,tag:row.phone_tag},keys,`ecocash:phone:${row.ecocash_credit_id}`);
 const code=format(decrypt(row,keys));
 return {deliveryReference:creditId,creditId,channel:'sms',to,from:process.env.SMS_SENDER??'PasoFi',
   message:voucherSmsMessage(row.bundle_id,code,true,row.phones),simulation:true};
}
