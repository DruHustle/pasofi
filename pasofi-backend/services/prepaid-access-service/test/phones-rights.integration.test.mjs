import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';

// Every write that migration 056 takes part in, with the rights of the service itself.
// Its triggers run as the role that writes, and that role owns nothing and may not call
// one function. infra/production/test-roles.mjs hands over the login of the real service
// role; without it the same checks run with the rights of the owner.
const owner=process.env.PAMOFI_TEST_DATABASE_URL,service=process.env.PAMOFI_TEST_RUNTIME_DATABASE_URL||owner,skip=!owner;
const hash=()=>createHash('sha256').update(randomBytes(32)).digest();
const letters='ABCDEFGHJKLMNPQRSTUVWXYZ23456789',label=()=>Array.from(randomBytes(4),byte=>letters[byte%32]).join('');

test('the service role may do everything that the numbers of phones need, and nothing takes one away',{skip},async()=>{
 const admin=new pg.Pool({connectionString:owner,max:2}),db=new pg.Pool({connectionString:service,max:3});
 const site=randomUUID(),agent=randomUUID(),customer=randomUUID(),bundle='phones-'+randomBytes(5).toString('hex');
 const number=async(table,id)=>(await db.query(`SELECT phones FROM ${table} WHERE id=$1`,[id])).rows[0].phones;
 const offer=phones=>db.query('UPDATE bundle_versions SET phones=$2 WHERE id=$1',[bundle,phones]);
 const terms='price_minor,currency,byte_limit,validity_seconds',values=`300,'USD',1000,604800`;
 const order=async()=>{const id=randomUUID();await db.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,${terms},status,quote_expires_at,purchase_mode) VALUES($1,$2,$3,$4,${values},'awaiting_payment',now()+interval '15 minutes','checkout')`,[id,customer,randomUUID(),bundle]);return id;};
 const own=async(source,id)=>{const entitlement=randomUUID();await db.query(`INSERT INTO purchase_entitlements(id,${source},customer_id,bundle_id,byte_limit,validity_seconds,start_by) VALUES($1,$2,$3,$4,1000,604800,now()+interval '30 days')`,[entitlement,id,customer,bundle]);return entitlement;};
 const sale=async()=>{const id=randomUUID();await db.query(`INSERT INTO agent_sales(id,agent_id,site_id,idempotency_key,bundle_id,${terms},start_by,site_name) VALUES($1,$2,$3,$4,$5,${values},now()+interval '30 days','Synthetic site')`,[id,agent,site,randomUUID(),bundle]);return id;};
 const voucher=async saleId=>{const id=randomUUID();await db.query(`INSERT INTO issued_vouchers(id,sale_id,code_hash,code_cipher,code_iv,code_tag,key_id,state) VALUES($1,$2,$3,$4,$5,$6,'synthetic','valid')`,[id,saleId,hash(),hash(),randomBytes(12),randomBytes(16)]);return id;};
 const grant=(entitlement,state='pending')=>db.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,request_key,generation,state,reserved_bytes,deadline,accounting_session_id,phone_key,window_key,shared)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,1000,now()+interval '1 hour',$9,$10,$11,true) RETURNING id`,[randomUUID(),customer,entitlement,site,randomUUID(),randomUUID(),randomUUID(),state,randomUUID(),hash(),hash()]).then(result=>result.rows[0].id);
 try{
  await admin.query("INSERT INTO sales_locations(id,name) VALUES($1,'Synthetic phones site')",[site]);
  await db.query(`INSERT INTO bundle_versions(id,${terms},published,phones) VALUES($1,${values},true,3)`,[bundle]);

  // A plain order, and the bundle that it becomes.
  const plain=await order();assert.equal(await number('purchase_orders',plain),3);
  const first=await own('order_id',plain);assert.equal(await number('purchase_entitlements',first),3);
  const {added_at,now}=(await db.query('SELECT added_at,clock_timestamp() AS now FROM purchase_entitlements WHERE id=$1',[first])).rows[0];
  assert.ok(now-added_at<60_000&&added_at<=now,'when the bundle became the customer\'s');

  // An agent's checkout was opened with more phones than the offer has when it is paid.
  const checkout=randomUUID();
  await db.query(`INSERT INTO agent_checkouts(id,agent_id,agent_version,site_id,bundle_id,request_key,request_hash,token_hash,key_id,token_cipher,token_iv,token_tag,site_name,${terms},commission_bps,commission_minor,simulation,expires_at)
    VALUES($1,$2,1,$3,$4,$5,$6,$7,'synthetic',$8,$9,$10,'Synthetic site',${values},0,0,true,now()+interval '15 minutes')`,[checkout,agent,site,bundle,randomUUID(),hash(),hash(),hash(),randomBytes(12),randomBytes(16)]);
  assert.equal(await number('agent_checkouts',checkout),3);
  await offer(1);
  const claimed=await order();assert.equal(await number('purchase_orders',claimed),1);
  await db.query('UPDATE agent_checkouts SET order_id=$2,claimed_at=clock_timestamp() WHERE id=$1',[checkout,claimed]);
  assert.equal(await number('purchase_entitlements',await own('order_id',claimed)),3);

  // The same for a cash code and for a printed card.
  await offer(4);
  const pairing=randomUUID(),batch=randomUUID(),card=randomUUID();
  await db.query(`INSERT INTO receipt_pairings(id,customer_id,request_key,code_hash,key_id,code_cipher,code_iv,code_tag,expires_at,bundle_id,${terms}) VALUES($1,$2,$3,$4,'synthetic',$5,$6,$7,now()+interval '5 minutes',$8,${values})`,[pairing,customer,randomUUID(),hash(),hash(),randomBytes(12),randomBytes(16),bundle]);
  await db.query("INSERT INTO voucher_card_batches(id,actor_id,request_key,request_hash,bundle_id,quantity,label,reason) VALUES($1,$2,$3,$4,$5,1,$6,'Synthetic printed card')",[batch,agent,randomUUID(),hash(),bundle,label()]);
  await db.query("INSERT INTO voucher_cards(id,batch_id,number,code_hash,code_cipher,code_iv,code_tag,key_id) VALUES($1,$2,1,$3,$4,$5,$6,'synthetic')",[card,batch,hash(),hash(),randomBytes(12),randomBytes(16)]);
  assert.equal(await number('receipt_pairings',pairing),4);assert.equal(await number('voucher_card_batches',batch),4);
  await offer(2);
  const coded=await sale(),printed=await sale();assert.equal(await number('agent_sales',coded),2);
  await db.query('UPDATE receipt_pairings SET sale_id=$2 WHERE id=$1',[pairing,coded]);
  await db.query("UPDATE voucher_cards SET state='sold',sale_id=$2,sold_at=now() WHERE id=$1",[card,printed]);
  for(const source of [coded,printed])assert.equal(await number('purchase_entitlements',await own('source_voucher_id',await voucher(source))),4);

  // A number may rise and never falls. What several phones use is capped at the amount.
  await db.query('UPDATE purchase_entitlements SET phones=5 WHERE id=$1',[first]);
  await assert.rejects(db.query('UPDATE purchase_entitlements SET phones=4 WHERE id=$1',[first]),/phones_of_a_sold_bundle_never_fall/);
  await db.query('UPDATE purchase_entitlements SET consumed_bytes=consumed_bytes+1500,activated_at=now() WHERE id=$1',[first]);
  assert.equal((await db.query('SELECT consumed_bytes::text AS used FROM purchase_entitlements WHERE id=$1',[first])).rows[0].used,'1000');
  await assert.rejects(db.query("UPDATE purchase_entitlements SET consumed_bytes='NaN' WHERE id=$1",[first]),{code:'23514'});

  // The limit holds for everything that writes here. What is uncertain or closed does not count in the database.
  const ids=await Promise.all(Array.from({length:5},()=>grant(first)));
  await assert.rejects(grant(first),{code:'23505',constraint:'phones_per_bundle'});
  await grant(first,'uncertain');
  await db.query("UPDATE access_grants SET state='closed',closed_at=now()-interval '31 days',shared=true,taken_over_at=now() WHERE id=$1",[ids[0]]);
  await grant(first);
  // One phone has one connection that runs.
  const key=(await db.query('SELECT phone_key FROM access_grants WHERE id=$1',[ids[1]])).rows[0].phone_key;
  await db.query("UPDATE access_grants SET state='closed',closed_at=now() WHERE id=$1",[ids[2]]);
  await assert.rejects(db.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,request_key,generation,state,reserved_bytes,deadline,accounting_session_id,phone_key)
    VALUES($1,$2,$3,$4,$5,$6,$7,'pending',1000,now()+interval '1 hour',$8,$9)`,[randomUUID(),customer,first,site,randomUUID(),randomUUID(),randomUUID(),randomUUID(),key]),{code:'23505',constraint:'one_live_grant_per_phone'});
  assert.equal((await db.query("UPDATE access_grants SET phone_key=NULL,window_key=NULL WHERE customer_id=$1 AND closed_at<now()-interval '30 days' RETURNING id",[customer])).rowCount,1);

  if(service!==owner)for(const statement of ["SELECT copy_bundle_phones()","SELECT enforce_phones_per_bundle()","ALTER TABLE access_grants DISABLE TRIGGER phones_per_bundle","UPDATE agent_sales SET phones=1","UPDATE voucher_card_batches SET phones=1","UPDATE agent_checkouts SET phones=1"])
   await assert.rejects(db.query(statement),{code:'42501'},statement);
 }finally{
  await db.end();
  for(const statement of ['DELETE FROM access_grants WHERE customer_id=$1','DELETE FROM purchase_entitlements WHERE customer_id=$1'])await admin.query(statement,[customer]);
  await admin.query('DELETE FROM agent_checkouts WHERE agent_id=$1',[agent]);await admin.query('DELETE FROM purchase_orders WHERE customer_id=$1',[customer]);
  await admin.query('DELETE FROM receipt_pairings WHERE customer_id=$1',[customer]);
  await admin.query('DELETE FROM voucher_cards WHERE batch_id IN (SELECT id FROM voucher_card_batches WHERE actor_id=$1)',[agent]);await admin.query('DELETE FROM voucher_card_batches WHERE actor_id=$1',[agent]);
  await admin.query('DELETE FROM issued_vouchers WHERE sale_id IN (SELECT id FROM agent_sales WHERE agent_id=$1)',[agent]);await admin.query('DELETE FROM agent_sales WHERE agent_id=$1',[agent]);
  await admin.query('DELETE FROM bundle_versions WHERE id=$1',[bundle]);await admin.query('DELETE FROM sales_locations WHERE id=$1',[site]);
  await admin.end();
 }
});
