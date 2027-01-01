import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readdir,readFile} from 'node:fs/promises';
import pg from 'pg';

// Migration 056 on a database that has been selling for a while. It runs in a schema of its own, so
// the other tests keep theirs.
const url=process.env.PAMOFI_TEST_DATABASE_URL,migrations=new URL('../migrations/',import.meta.url),day=86400;
test('bundles that are in use or waiting get their number of phones, finished ones and bench vouchers keep one',{skip:!url},async()=>{
 const schema='phones_'+randomBytes(6).toString('hex'),db=new pg.Client({connectionString:url});await db.connect();
 const names=(await readdir(migrations)).filter(name=>/^\d+_[a-z0-9_]+\.sql$/.test(name)).sort(),run=async name=>{await db.query('BEGIN');await db.query(await readFile(new URL(name,migrations),'utf8'));await db.query('COMMIT');};
 const before=names.filter(name=>name<'056'),migration=names.find(name=>name.startsWith('056'));
 try{
  await db.query(`CREATE SCHEMA ${schema}`);await db.query(`SET search_path=${schema}`);
  for(const name of before)await run(name);
  for(const [id,bytes,seconds] of [['mini',2e9,3*day],['flex',5e9,7*day],['week',20e9,7*day],['fortnight',35e9,14*day]])
   await db.query("INSERT INTO bundle_versions(id,price_minor,currency,byte_limit,validity_seconds,published) VALUES($1,100,'USD',$2,$3,true) ON CONFLICT DO NOTHING",[id,bytes,seconds]);
  const site=randomUUID(),agent=randomUUID(),shift=randomUUID(),secret=size=>randomBytes(size);
  await db.query("INSERT INTO sales_locations(id,name) VALUES($1,'Synthetic site')",[site]);
  await db.query("INSERT INTO cash_shifts(id,agent_id,site_id,currency,request_key,opening_minor) VALUES($1,$2,$3,'USD',$4,0)",[shift,agent,site,randomUUID()]);
  const terms=async(bundle,timeOnly)=>(await db.query('SELECT price_minor,currency,byte_limit,validity_seconds FROM bundle_versions WHERE id=$1',[bundle])).rows[0]??{price_minor:600,currency:'USD',byte_limit:timeOnly?null:1,validity_seconds:7*day};
  /** An order; `owned` is the bundle it became, with seconds since it started and bytes used. */
  const order=async(bundle,{owned=null,unused=false,timeOnly=false}={})=>{
   const id=randomUUID(),entitlement=randomUUID(),customer=randomUUID(),t=await terms(bundle,timeOnly),mode=timeOnly?'time_only':'metered';
   await db.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode,allowance_type,expired_unused_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '10 minutes','checkout',$10,CASE WHEN $11 THEN now() END)`,[id,customer,randomUUID(),bundle,t.price_minor,t.currency,t.byte_limit,t.validity_seconds,owned?'payment_confirmed':'awaiting_payment',mode,unused]);
   if(owned)await db.query(`INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by,activated_at,consumed_bytes,revoked_at,allowance_type)
    VALUES($1,$2,$3,$4,$5,$6,now()+make_interval(secs=>$7),now()-make_interval(secs=>$8::float8),$9,CASE WHEN $10 THEN now() END,$11)`,[entitlement,id,customer,bundle,t.byte_limit,t.validity_seconds,owned.startBy??20*day,owned.started??null,owned.used??0,owned.revoked??false,mode]);
   return {table:'purchase_orders',id,entitlement:owned?entitlement:null,customer};
  };
  const voucher=async({sale=null,bench=null,state='valid',customer=null})=>{const id=randomUUID();await db.query(`INSERT INTO issued_vouchers(id,sale_id,bench_issue_id,code_hash,code_cipher,code_iv,code_tag,key_id,state,redeemed_by) VALUES($1,$2,$3,$4,$5,$6,$7,'synthetic',$8,$9)`,[id,sale,bench,secret(32),secret(16),secret(12),secret(16),state,customer]);return id;};
  const redeemed=async(bundle,source,{started=null,used=0}={})=>{const id=randomUUID(),customer=randomUUID(),t=await terms(bundle);const voucherId=await voucher({...source,state:'redeemed',customer});
   await db.query(`INSERT INTO purchase_entitlements(id,source_voucher_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by,activated_at,consumed_bytes) VALUES($1,$2,$3,$4,$5,$6,now()+interval '20 days',now()-make_interval(secs=>$7::float8),$8)`,[id,voucherId,customer,bundle,t.byte_limit,t.validity_seconds,started,used]);return id;};
  const sale=async(bundle,{startBy=20*day}={})=>{const id=randomUUID(),t=await terms(bundle);
   await db.query(`INSERT INTO agent_sales(id,agent_id,site_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,start_by,site_name,shift_id,payment_method,cash_received_minor,cash_confirmed_at)
    VALUES($1,$2,$3,$4,$5,$6::integer,$7,$8,$9,now()+make_interval(secs=>$10),'Synthetic site',$11,'cash',$6::integer,now())`,[id,agent,site,randomUUID(),bundle,t.price_minor,t.currency,t.byte_limit,t.validity_seconds,startBy,shift]);return id;};
  const expected=[];
  const expect=(what,table,id,phones)=>expected.push({what,table,id,phones});

  // Bought by card: in use, waiting, finished in every way, refunded, still to be paid and left alone.
  for(const [what,bundle,owned,phones] of [['running','week',{started:day,used:5e9},3],['waiting','fortnight',{},4],['time over','week',{started:8*day},1],['data used up','week',{started:day,used:20e9},1],
   ['never started','week',{startBy:-60},1],['refunded','week',{started:day,revoked:true},1],['for one phone','mini',{started:60},1]]){
   const bought=await order(bundle,{owned});expect(what,'purchase_entitlements',bought.entitlement,phones);expect(`order of ${what}`,'purchase_orders',bought.id,phones);
  }
  const unlimited=await order('unlimited-week-v1',{owned:{started:day,used:90e9},timeOnly:true});expect('unlimited','purchase_entitlements',unlimited.entitlement,3);
  expect('being paid','purchase_orders',(await order('week')).id,3);expect('not paid in time','purchase_orders',(await order('week',{unused:true})).id,1);
  // Sold for cash. The shift is closed and counted by now.
  const open=await sale('week');await voucher({sale:open});expect('voucher not used yet','agent_sales',open,3);
  const expired=await sale('week',{startBy:-60});await voucher({sale:expired});expect('voucher nobody used in time','agent_sales',expired,1);
  const running=await sale('flex'),runningBundle=await redeemed('flex',{sale:running},{started:day,used:1e9});expect('sale of a running bundle','agent_sales',running,2);expect('running after a code','purchase_entitlements',runningBundle,2);
  const over=await sale('flex');expect('over after a code','purchase_entitlements',await redeemed('flex',{sale:over},{started:30*day}),1);expect('its sale','agent_sales',over,1);
  // A test voucher of the bench stays what it was.
  const bench=randomUUID();await db.query('INSERT INTO bench_voucher_issues(id,site_id) VALUES($1,$2)',[bench,site]);expect('bench','purchase_entitlements',await redeemed('flex',{bench},{started:60}),1);
  const batch=randomUUID();await db.query("INSERT INTO voucher_card_batches(id,actor_id,request_key,request_hash,bundle_id,quantity,label,reason) VALUES($1,$2,$3,$4,'week',1,'ABCD','Cards printed before')",[batch,randomUUID(),randomUUID(),secret(32)]);expect('cards in stock','voucher_card_batches',batch,3);
  await db.query("UPDATE cash_shifts SET closed_at=now(),close_key=$2,counted_minor=400,expected_minor=400,close_note='Counted by two people' WHERE id=$1",[shift,randomUUID()]);
  // Somebody is online while the service is updated.
  const online=randomUUID(),[first]=expected.filter(item=>item.what==='running');
  await db.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,generation,state,reserved_bytes,deadline,accounting_session_id,last_accounting_at)
   SELECT $1,customer_id,id,$2,$3,$4,'active',1000,now()+interval '1 hour','synthetic',now() FROM purchase_entitlements WHERE id=$5`,[online,site,randomUUID(),randomUUID(),first.id]);
  const terms_before=(await db.query('SELECT id,price_minor,byte_limit::text,validity_seconds,published FROM bundle_versions ORDER BY id')).rows,money=(await db.query('SELECT sum(cash_received_minor)::int AS sales,(SELECT sum(consumed_bytes)::text FROM purchase_entitlements) AS bytes FROM agent_sales')).rows[0];

  await run(migration);

  for(const {what,table,id,phones} of expected)assert.equal((await db.query(`SELECT phones FROM ${table} WHERE id=$1`,[id])).rows[0].phones,phones,what);
  assert.deepEqual((await db.query('SELECT id,price_minor,byte_limit::text,validity_seconds,published FROM bundle_versions ORDER BY id')).rows,terms_before,'prices, data and days stay');
  assert.deepEqual((await db.query('SELECT sum(cash_received_minor)::int AS sales,(SELECT sum(consumed_bytes)::text FROM purchase_entitlements) AS bytes FROM agent_sales')).rows[0],money);
  const offers=Object.fromEntries((await db.query('SELECT id,phones FROM bundle_versions')).rows.map(row=>[row.id,row.phones]));
  for(const [id,phones] of Object.entries({mini:1,'unlimited-30m-v1':1,'unlimited-1h-v1':1,'unlimited-5h-v1':1,'unlimited-day-v1':1,flex:2,week:3,'unlimited-week-v1':3,fortnight:4,'three-week-v1':5,'month-80gb-v1':5,'unlimited-month-v1':5}))
   if(id in offers)assert.equal(offers[id],phones,id);
  const grant=(await db.query('SELECT state,shared,phone_key,window_key,taken_over_at FROM access_grants WHERE id=$1',[online])).rows[0];
  assert.deepEqual(grant,{state:'active',shared:false,phone_key:null,window_key:null,taken_over_at:null},'who is online stays online');
  // An older release still writes without the new columns, and its first and second connection are told apart as before.
  const older=await order('week',{owned:{}});assert.equal((await db.query('SELECT phones FROM purchase_entitlements WHERE id=$1',[older.entitlement])).rows[0].phones,3);
  await assert.rejects(db.query('UPDATE purchase_entitlements SET phones=2 WHERE id=$1',[older.entitlement]),/never_fall/);
 }finally{await db.query('ROLLBACK').catch(()=>{});await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(()=>{});await db.end();}
});
