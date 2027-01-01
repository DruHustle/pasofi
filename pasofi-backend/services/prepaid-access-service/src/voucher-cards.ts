import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {assertAllowanceContract,assertAllowanceSale,quoteAllowance,type AllowanceContractVersion} from './allowances.js';
import {seal,unseal,type DeliveryKeys} from './delivery-crypto.js';
import {phonesField} from './own-phone.js';
import {VoucherError,digest,format,newCode,normalized,voucherCodePattern} from './vouchers.js';

// Pre-printed voucher cards. A printed card is a bearer code with no value:
// only an approved agent's cash sale (sellVoucher with delivery 'card') makes
// its code redeemable. Printing therefore never touches stock, cash or
// entitlements, and a reprint never reveals a sold or voided card's code.
export type CardBatchInput={bundleId:string;agentId:string|null;quantity:number;reason:string};
type Db=Pool|PoolClient;
const cardContext=(batchId:string,cardId:string)=>`card:${batchId}:${cardId}`;
export const cardSerial=(label:string,number:number)=>`${label}-${String(number).padStart(3,'0')}`;
// The same printed number inside a query, or null for a sale without a card.
export const cardSerialSql=(saleId:string)=>`(SELECT k.label||'-'||lpad(c.number::text,3,'0') FROM voucher_cards c JOIN voucher_card_batches k ON k.id=c.batch_id WHERE c.sale_id=${saleId})`;

async function tx<T>(pool:Pool,fn:(client:PoolClient)=>Promise<T>):Promise<T>{
 const client=await pool.connect();
 try{await client.query('BEGIN');const result=await fn(client);await client.query('COMMIT');return result;}
 catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

// Administrators see the number of phones with every setting of the switch, to check it beforehand.
function batchDto(row:Record<string,any>,version:AllowanceContractVersion){
 return {id:row.id,label:row.label,bundleId:row.bundle_id,agentId:row.agent_id,quantity:row.quantity,reason:row.reason,createdAt:row.created_at,
  createdBy:row.actor_id,priceMinor:row.price_minor,currency:row.currency,validitySeconds:row.validity_seconds,...quoteAllowance(row,version),
  phones:row.sold_with,published:row.published,counts:{printed:Number(row.printed),sold:Number(row.sold),void:Number(row.voided)}};
}
// A card that is sold gets the better of the number it was printed with and today's.
const batchColumns=`b.*,GREATEST(b.phones,v.phones) AS sold_with,v.price_minor,v.currency,v.byte_limit::text,v.validity_seconds,v.allowance_type,v.published,
 count(c.id) FILTER (WHERE c.state='printed') AS printed,count(c.id) FILTER (WHERE c.state='sold') AS sold,
 count(c.id) FILTER (WHERE c.state='void') AS voided`;
async function readBatch(db:Db,id:string,version:AllowanceContractVersion){
 const row=(await db.query(`SELECT ${batchColumns} FROM voucher_card_batches b JOIN bundle_versions v ON v.id=b.bundle_id
   LEFT JOIN voucher_cards c ON c.batch_id=b.id WHERE b.id=$1 GROUP BY b.id,v.id`,[id])).rows[0];
 return row?batchDto(row,version):null;
}

export async function createCardBatch(pool:Pool,actorId:string,requestKey:string,input:CardBatchInput,keys:DeliveryKeys,version:AllowanceContractVersion){
 const fingerprint=digest(JSON.stringify({bundleId:input.bundleId,agentId:input.agentId,quantity:input.quantity,reason:input.reason}));
 return tx(pool,async client=>{
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`voucher-cards:${actorId}:${requestKey}`]);
  const prior=(await client.query('SELECT id,request_hash FROM voucher_card_batches WHERE actor_id=$1 AND request_key=$2',[actorId,requestKey])).rows[0];
  if(prior){
   if(!prior.request_hash.equals(fingerprint))throw new VoucherError('idempotency_conflict');
   return {batch:(await readBatch(client,prior.id,version))!,replayed:true};
  }
  const product=(await client.query('SELECT allowance_type FROM bundle_versions WHERE id=$1 AND published FOR SHARE',[input.bundleId])).rows[0];
  if(!product)throw new VoucherError('bundle_unavailable');
  assertAllowanceSale(product,version);
  const id=randomUUID();let label='';
  // Four characters name the batch on every card; retry the rare clash.
  for(let attempt=0;attempt<12&&!label;attempt++){
   const candidate=newCode(4);
   const inserted=await client.query(`INSERT INTO voucher_card_batches(id,actor_id,request_key,request_hash,bundle_id,agent_id,quantity,label,reason)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (label) DO NOTHING`,[id,actorId,requestKey,fingerprint,input.bundleId,input.agentId,input.quantity,candidate,input.reason]);
   if(inserted.rowCount)label=candidate;
  }
  if(!label)throw new VoucherError('unavailable');
  const ids:string[]=[],numbers:number[]=[],hashes:Buffer[]=[],ciphers:Buffer[]=[],ivs:Buffer[]=[],tags:Buffer[]=[],keyIds:string[]=[];
  for(let number=1;number<=input.quantity;number++){
   const cardId=randomUUID(),code=newCode(),sealed=seal(code,keys,cardContext(id,cardId));
   ids.push(cardId);numbers.push(number);hashes.push(digest(code));ciphers.push(sealed.cipher);ivs.push(sealed.iv);tags.push(sealed.tag);keyIds.push(sealed.keyId);
  }
  await client.query(`INSERT INTO voucher_cards(id,batch_id,number,code_hash,code_cipher,code_iv,code_tag,key_id)
    SELECT u.id,$1,u.number,u.hash,u.cipher,u.iv,u.tag,u.key_id
    FROM unnest($2::uuid[],$3::integer[],$4::bytea[],$5::bytea[],$6::bytea[],$7::bytea[],$8::text[]) AS u(id,number,hash,cipher,iv,tag,key_id)`,
   [id,ids,numbers,hashes,ciphers,ivs,tags,keyIds]);
  await client.query("INSERT INTO commerce_audit(id,actor_id,action,target_id,reason,details) VALUES($1,$2,'voucher_cards.print',$3,$4,$5)",
   [randomUUID(),actorId,id,input.reason,JSON.stringify({bundleId:input.bundleId,agentId:input.agentId,quantity:input.quantity,label})]);
  return {batch:(await readBatch(client,id,version))!,replayed:false};
 });
}

export async function listCardBatches(pool:Pool,version:AllowanceContractVersion,before:string|null=null,limit=100){
 const rows=(await pool.query(`SELECT ${batchColumns} FROM voucher_card_batches b JOIN bundle_versions v ON v.id=b.bundle_id
   LEFT JOIN voucher_cards c ON c.batch_id=b.id
   WHERE $2::uuid IS NULL OR (b.created_at,b.id)<(SELECT created_at,id FROM voucher_card_batches WHERE id=$2)
   GROUP BY b.id,v.id ORDER BY b.created_at DESC,b.id DESC LIMIT $1`,[limit+1,before])).rows,page=rows.slice(0,limit);
 // A batch printed under the other allowance contract is hidden from older clients, as bundles are.
 return {batches:page.filter(row=>{try{assertAllowanceContract(row,version);return true;}catch{return false;}}).map(row=>batchDto(row,version)),
  nextCursor:rows.length>limit?page[limit-1].id as string:null};
}

// Codes are returned only for cards that are still unsold, so a reprint cannot
// leak a sold card's live voucher or revive a voided one.
export async function readCardSheet(pool:Pool,batchId:string,keys:DeliveryKeys,version:AllowanceContractVersion){
 const batch=await readBatch(pool,batchId,version);
 if(!batch)return null;
 const cards=(await pool.query('SELECT * FROM voucher_cards WHERE batch_id=$1 ORDER BY number',[batchId])).rows.map(row=>({
  number:row.number,serial:cardSerial(batch.label,row.number),state:row.state,
  code:row.state==='printed'?format(unseal({keyId:row.key_id,iv:row.code_iv,cipher:row.code_cipher,tag:row.code_tag},keys,cardContext(batchId,row.id))):null,
 }));
 return {batch,cards};
}

export async function voidCards(pool:Pool,actorId:string,batchId:string,reason:string,numbers:number[]|null,version:AllowanceContractVersion){
 return tx(pool,async client=>{
  const exists=(await client.query('SELECT id FROM voucher_card_batches WHERE id=$1 FOR UPDATE',[batchId])).rowCount;
  if(!exists)return null;
  // Sold cards stay sold: withdrawing a paid voucher goes through cash refunds.
  const voided=(await client.query(`UPDATE voucher_cards SET state='void',voided_at=now(),voided_by=$2,void_reason=$3
    WHERE batch_id=$1 AND state='printed' AND ($4::integer[] IS NULL OR number=ANY($4::integer[])) RETURNING number`,[batchId,actorId,reason,numbers])).rows.map(row=>row.number as number).sort((a,b)=>a-b);
  if(voided.length)await client.query("INSERT INTO commerce_audit(id,actor_id,action,target_id,reason,details) VALUES($1,$2,'voucher_cards.void',$3,$4,$5)",
   [randomUUID(),actorId,batchId,reason,JSON.stringify({numbers:voided})]);
  return {voided:voided.length,batch:(await readBatch(client,batchId,version))!};
 });
}

// An agent's scan resolves the card before cash is taken. It never returns the
// code and refuses a card printed for another agent. Only the agent who sold a
// card, or an administrator (agentId null), also learns which sale it was.
export async function lookupCard(pool:Pool,raw:string,agentId:string|null,version:AllowanceContractVersion){
 const code=normalized(raw);
 if(!voucherCodePattern.test(code))return null;
 const row=(await pool.query(`SELECT c.number,c.state,b.label,b.agent_id,b.bundle_id,v.price_minor,v.currency,v.byte_limit::text,v.validity_seconds,v.allowance_type,v.published,
   COALESCE(s.phones,GREATEST(b.phones,v.phones)) AS phones,s.id AS sale_id,s.agent_id AS seller_id,s.site_id,s.site_name,s.sold_at
   FROM voucher_cards c JOIN voucher_card_batches b ON b.id=c.batch_id JOIN bundle_versions v ON v.id=b.bundle_id
   LEFT JOIN agent_sales s ON s.id=c.sale_id WHERE c.code_hash=$1`,[digest(code)])).rows[0];
 if(!row)return null;
 if(agentId&&row.agent_id&&row.agent_id!==agentId)throw new VoucherError('card_other_agent');
 return {serial:cardSerial(row.label,row.number),state:row.state as 'printed'|'sold'|'void',bundleId:row.bundle_id,priceMinor:row.price_minor,
  currency:row.currency,validitySeconds:row.validity_seconds,...quoteAllowance(row,version),...phonesField(row),published:row.published,assignedAgentId:row.agent_id,
  ...(row.sale_id&&(agentId===null||row.seller_id===agentId)?{sale:{id:row.sale_id,agentId:row.seller_id,siteId:row.site_id,siteName:row.site_name,soldAt:row.sold_at}}:{})};
}
