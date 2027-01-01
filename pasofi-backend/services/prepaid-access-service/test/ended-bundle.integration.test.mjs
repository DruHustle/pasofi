import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {buildApp} from '../dist/app.js';
import {readBundleEnd} from '../dist/ended-bundle.js';
import {issueGrant,recordAccounting} from '../dist/grants.js';
import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';

const url=process.env.PAMOFI_TEST_DATABASE_URL,hour=3600,day=24*hour;
async function fixture(){
 const pool=new pg.Pool({connectionString:url,max:4}),customer=randomUUID(),other=randomUUID(),ids=[],sales=[];
 /** Times are seconds before now; a bundle that was never connected has no `activated`. `bought` is long ago unless given. */
 async function bundle({owner=customer,limit=1000,used=0,validity=7*day,activated,bought=(activated??0)+60*day,startBy=30*day,revoked=false,lastSeen}={}){
  const id=randomUUID(),mode=limit===null?'time_only':'metered';ids.push(id);
  await pool.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,allowance_type)
   VALUES($1::uuid,$2,$1::uuid::text,'flex',100,'USD',$3,$4,'payment_confirmed',now(),$5)`,[id,owner,limit,validity,mode]);
  await pool.query(`INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,consumed_bytes,validity_seconds,purchased_at,start_by,activated_at,revoked_at,allowance_type)
   VALUES($1::uuid,$1::uuid,$2,'flex',$3,$4,$5,now()-make_interval(secs=>$6::float8+1),now()+make_interval(secs=>$7::float8),
    CASE WHEN $8::float8 IS NULL THEN NULL ELSE now()-make_interval(secs=>$8::float8) END,CASE WHEN $9 THEN now() END,$10)`,
   [id,owner,limit,used,validity,bought,startBy,activated??null,revoked,mode]);
  if(lastSeen!==undefined)await pool.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,generation,state,allowance_type,reserved_bytes,charged_bytes,issued_at,deadline,last_accounting_at,closed_at)
   VALUES($1,$2,$3,$4,$5,$6,'closed',$7,$8,$9,now()-make_interval(secs=>$10::float8+60),now()+interval '1 hour',now()-make_interval(secs=>$10::float8),now())`,
   [randomUUID(),owner,id,randomUUID(),randomUUID(),randomUUID(),mode,limit,used,lastSeen]);
  return id;
 }
 const sealed=[randomBytes(32),randomBytes(12),randomBytes(12),randomBytes(16)];
 /** A code shown to an agent; `paid` adds the agent's sale and the voucher made from it. */
 async function cashCode({owner=customer,expires=hour,cancelled=false,paid=null,age=60}={}){
  const id=randomUUID(),sale=paid?randomUUID():null;
  if(sale){sales.push(sale);
   await pool.query(`INSERT INTO agent_sales(id,agent_id,site_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,start_by) VALUES($1,$2,$3,$4,'flex',100,'USD',1000,3600,now()+interval '30 days')`,[sale,randomUUID(),randomUUID(),randomUUID()]);
   await pool.query('INSERT INTO issued_vouchers(id,sale_id,code_hash,code_cipher,code_iv,code_tag,state,redeemed_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[randomUUID(),sale,randomBytes(32),...sealed.slice(1),paid,paid==='redeemed'?owner:null]);
  }
  await pool.query(`INSERT INTO receipt_pairings(id,customer_id,request_key,code_hash,key_id,code_cipher,code_iv,code_tag,sale_id,created_at,expires_at,cancelled_at)
   VALUES($1,$2,$3,$4,'test',$5,$6,$7,$8,now()-make_interval(secs=>$9::float8),now()+make_interval(secs=>$10::float8),CASE WHEN $11 THEN now() END)`,
   [id,owner,randomUUID(),randomBytes(32),...sealed.slice(1),sale,age,expires,cancelled]);
  return id;
 }
 /** An EcoCash Send Money payment for a new bundle. */
 async function ecocash(state,{owner=customer,status='awaiting_payment'}={}){
  const order=randomUUID(),attempt=randomUUID(),sent=state!=='awaiting_code';ids.push(order);
  await pool.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode)
   VALUES($1::uuid,$2,$1::uuid::text,'flex',100,'USD',1000,3600,$3,now()+interval '1 hour','checkout')`,[order,owner,status]);
  await pool.query("INSERT INTO provider_payment_attempts(id,order_id,customer_id,request_key,site_id,method_code,provider,state) VALUES($1,$2,$3,$4,$5,'ecocash_manual','ecocash_manual_test','pending')",[attempt,order,owner,randomUUID(),randomUUID()]);
  await pool.query(`INSERT INTO ecocash_manual_payments(attempt_id,order_id,amount_minor,currency,wallet_number,wallet_name,state,approval_code,code_key,submissions,submitted_at,not_found_reason)
   VALUES($1,$2,100,'USD','770000001','Test Wallet',$3,$4::text,$5,$6,CASE WHEN $4::text IS NULL THEN NULL ELSE now() END,$7)`,
   [attempt,order,state,sent?'PP261229.0001.A00001':null,sent?'PP2612290001A00001':null,sent?1:0,state==='not_found'?'code_not_found':null]);
 }
 /** A card form that was opened; its order can be paid for another `payable` seconds. */
 async function cardPayment(state,{owner=customer,status='awaiting_payment',payable=600,provider='stripe_test'}={}){
  const order=randomUUID();ids.push(order);
  await pool.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode)
   VALUES($1::uuid,$2,$1::uuid::text,'flex',100,'USD',1000,3600,$3,now()+make_interval(secs=>$4::float8),'checkout')`,[order,owner,status,payable]);
  await pool.query("INSERT INTO provider_payment_attempts(id,order_id,customer_id,request_key,site_id,method_code,provider,state) VALUES($1,$2,$3,$4,$5,'STRIPE_CARD',$6,$7)",[randomUUID(),order,owner,randomUUID(),randomUUID(),provider,state]);
  return order;
 }
 return {pool,customer,other,bundle,cashCode,ecocash,cardPayment,read:(who=customer)=>readBundleEnd(pool,who),cleanup:async()=>{
  await pool.query('DELETE FROM network_account_holds WHERE customer_id=ANY($1::uuid[])',[[customer,other]]);
  await pool.query('DELETE FROM receipt_pairings WHERE customer_id=ANY($1::uuid[])',[[customer,other]]);
  await pool.query('DELETE FROM issued_vouchers WHERE sale_id=ANY($1::uuid[])',[sales]);await pool.query('DELETE FROM agent_sales WHERE id=ANY($1::uuid[])',[sales]);
  await pool.query('DELETE FROM ecocash_manual_payments WHERE order_id=ANY($1::uuid[])',[ids]);await pool.query('DELETE FROM provider_payment_attempts WHERE order_id=ANY($1::uuid[])',[ids]);
  await pool.query('DELETE FROM access_grants WHERE customer_id=ANY($1::uuid[])',[[customer,other]]);
  await pool.query('DELETE FROM purchase_entitlements WHERE id=ANY($1::uuid[])',[ids]);
  await cleanupInvoiceEvidence(pool,{orderIds:ids});await pool.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[ids]);
  await pool.end();
 }};
}
const scenario=(name,run)=>test(name,{skip:!url},async()=>{const f=await fixture();try{await run(f);}finally{await f.cleanup();}});

scenario('all data used names the bundle and when its data ran out',async f=>{
 const id=await f.bundle({used:1000,activated:2*day,lastSeen:600}),{running,ended,customerId}=await f.read();
 assert.equal(customerId,f.customer);assert.equal(running,false);
 assert.deepEqual({...ended,endedAt:undefined},{id,reason:'data',allowance_type:'metered',byte_limit:'1000',validity_seconds:7*day,nextReady:false,endedAt:undefined});
 assert.ok(Math.abs(Date.now()-600_000-ended.endedAt)<30_000);
});
scenario('time over is told for a bundle with data left and for unlimited data',async f=>{
 const id=await f.bundle({used:10,validity:hour,activated:hour+60});
 let {ended}=await f.read();assert.deepEqual([ended.id,ended.reason,ended.allowance_type],[id,'time','metered']);
 const timed=await f.bundle({limit:null,validity:hour,activated:hour+30});
 ({ended}=await f.read());assert.deepEqual([ended.id,ended.reason,ended.allowance_type,ended.byte_limit],[timed,'time','time_only',null]);
});
scenario('data that ran out is the reason even when the time is over as well',async f=>{
 await f.bundle({used:1000,validity:hour,activated:hour+600,lastSeen:1200});
 const {ended}=await f.read();assert.equal(ended.reason,'data');assert.ok(Date.now()-ended.endedAt>1_100_000);
});
scenario('nothing is said while a bundle runs, and nothing for the ones before it',async f=>{
 await f.bundle({used:1000,activated:day,lastSeen:600});await f.bundle({used:1,activated:300});
 assert.deepEqual(await f.read(),{customerId:f.customer,running:true,ended:null});
});
scenario('a bundle that waits is named as the next one',async f=>{
 await f.bundle({used:1000,activated:day,lastSeen:600});await f.bundle();
 assert.equal((await f.read()).ended.nextReady,true);
});
// The customer who buys or takes a next bundle at this moment knows that the last one is used up, also on another phone.
scenario('a next bundle bought when the last one ended, or just before, needs no pop-up; one bought earlier does',async f=>{
 const id=await f.bundle({used:1000,activated:7*day-hour,lastSeen:hour}),shown=async()=>(await f.read()).ended?.id??null;
 await f.bundle({bought:day});await f.bundle({bought:hour+600});assert.equal(await shown(),id);
 // Bought too late to start, or taken back: it helps nobody.
 await f.bundle({bought:600,startBy:-5});await f.bundle({bought:600,revoked:true});await f.bundle({bought:600,owner:f.other});assert.equal(await shown(),id);
 const early=await f.bundle({bought:hour+120});assert.equal(await shown(),null);
 await f.pool.query('UPDATE purchase_entitlements SET revoked_at=now() WHERE id=$1',[early]);assert.equal(await shown(),id);
 await f.bundle({bought:hour-120});assert.equal(await shown(),null);
});
scenario('waiting bundles that can no longer start, or were taken back, are not a next one',async f=>{
 await f.bundle({used:1000,activated:day,lastSeen:600});await f.bundle({startBy:-5});await f.bundle({revoked:true});
 assert.equal((await f.read()).ended.nextReady,false);
});
scenario('only the last day counts',async f=>{
 await f.bundle({used:1000,activated:3*day,lastSeen:day+60});assert.equal((await f.read()).ended,null);
 await f.bundle({validity:hour,activated:day+hour+60});assert.equal((await f.read()).ended,null);
});
scenario('never connected, refunded, or never bought is not used up',async f=>{
 assert.deepEqual(await f.read(),{customerId:f.customer,running:false,ended:null});
 await f.bundle();await f.bundle({startBy:-5});await f.bundle({used:1000,activated:day,lastSeen:600,revoked:true});
 assert.deepEqual(await f.read(),{customerId:f.customer,running:false,ended:null});
});
scenario('a reviewed account hears about the review, not about a used-up bundle',async f=>{
 const id=await f.bundle({used:1000,activated:day,lastSeen:600});
 await f.pool.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) SELECT customer_id,id,'test' FROM access_grants WHERE entitlement_id=$1",[id]);
 assert.equal((await f.read()).ended,null);
});
// Neither another bundle nor the waiting one can connect until PasoFi has looked at this connection.
for(const [excess,reviewed]of [[63n,false],[70n,true]])scenario(`a connection that counted ${excess} MiB too much is ${reviewed?'under review, so nobody is told to buy':'an ordinary used-up bundle'}`,async f=>{
 const limit=1_000_000_000n,site=randomUUID(),nas=randomUUID(),id=await f.bundle({limit:limit.toString()});
 const grant=await issueGrant(f.pool,f.customer,site,nas,randomUUID(),'bundle-end');
 const count=(kind,download)=>recordAccounting(f.pool,{grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:'bundle-end',kind,upload:0n,download});
 await count('start',0n);await count('interim',limit/2n);await count('stop',limit+excess*1024n*1024n);
 assert.equal((await f.pool.query('SELECT accounting_anomaly FROM access_grants WHERE id=$1',[grant.id])).rows[0].accounting_anomaly,reviewed);
 assert.equal((await f.read()).ended?.id??null,reviewed?null:id);
});
scenario('someone standing at an agent with a cash code already knows, a finished or old code hides nothing',async f=>{
 const id=await f.bundle({used:1000,activated:day,lastSeen:600}),shown=async()=>(await f.read()).ended?.id??null;
 await f.cashCode({expires:-5});await f.cashCode({cancelled:true});await f.cashCode({owner:f.other});assert.equal(await shown(),id);
 await f.cashCode();assert.equal(await shown(),null);
});
scenario('a paid cash code that still waits to be used says more than the used-up bundle',async f=>{
 const id=await f.bundle({used:1000,activated:day,lastSeen:600}),shown=async()=>(await f.read()).ended?.id??null;
 await f.cashCode({paid:'redeemed'});await f.cashCode({paid:'revoked'});await f.cashCode({paid:'valid',age:day+60});assert.equal(await shown(),id);
 await f.cashCode({paid:'valid'});assert.equal(await shown(),null);
});
scenario('an EcoCash payment that is being checked says more than the used-up bundle',async f=>{
 const id=await f.bundle({used:1000,activated:day,lastSeen:600}),shown=async()=>(await f.read()).ended?.id??null;
 await f.ecocash('awaiting_code');await f.ecocash('cancelled');await f.ecocash('to_check',{owner:f.other});assert.equal(await shown(),id);
 await f.ecocash('to_check');assert.equal(await shown(),null);
});
scenario('an EcoCash code that was not found keeps its own message',async f=>{
 await f.bundle({used:1000,activated:day,lastSeen:600});await f.ecocash('not_found');assert.equal((await f.read()).ended,null);
});
for(const state of ['initiating','unknown','pending'])scenario(`a card payment that is ${state} may already be paid, so nobody is told to buy again`,async f=>{
 const id=await f.bundle({used:1000,activated:day,lastSeen:600}),shown=async()=>(await f.read()).ended?.id??null;
 // Over, abandoned until its time ran out, not a card, or somebody else's.
 await f.cardPayment('failed');await f.cardPayment(state,{payable:-5});await f.cardPayment(state,{provider:'ecocash_manual_test'});await f.cardPayment(state,{owner:f.other});
 await f.pool.query('UPDATE purchase_orders SET expired_unused_at=now() WHERE id=$1',[await f.cardPayment(state)]);assert.equal(await shown(),id);
 await f.cardPayment(state);assert.equal(await shown(),null);
});
scenario('another customer never sees it',async f=>{
 await f.bundle({used:1000,activated:day,lastSeen:600});
 assert.deepEqual(await f.read(f.other),{customerId:f.other,running:false,ended:null});
});
scenario('a blocked read ends on PostgreSQL and frees its connection',async f=>{
 const id=await f.bundle({used:1000,activated:day,lastSeen:600}),one=new pg.Pool({connectionString:url,max:1}),blocker=await f.pool.connect();
 // Without a limit of its own the read would wait for this and then answer.
 const release=setTimeout(()=>void blocker.query('ROLLBACK'),30_000);
 try{
  await blocker.query('BEGIN');await blocker.query('LOCK TABLE purchase_entitlements IN ACCESS EXCLUSIVE MODE');
  await assert.rejects(readBundleEnd(one,f.customer),{code:'57014'});
  assert.equal(one.idleCount,1);
  clearTimeout(release);await blocker.query('ROLLBACK');
  assert.equal((await readBundleEnd(one,f.customer)).ended.id,id);
 }finally{clearTimeout(release);await blocker.query('ROLLBACK');blocker.release();await one.end();}
});
scenario('the address answers only the signed-in customer and limits each one',async f=>{
 const id=await f.bundle({used:1000,activated:day,lastSeen:600});
 const env={DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',IDENTITY_URL:'http://identity.test',INTERNAL_IDENTITY_SECRET:'test_only_usage_identity_secret_at_least_32_bytes',PAMOFI_PAYMENTS_ENABLED:'false',PAMOFI_PESEPAY_SANDBOX_ENABLED:'false'};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]])),real=globalThis.fetch;Object.assign(process.env,env);
 globalThis.fetch=async(_url,options)=>{
  const cookie=options.headers.cookie??'';
  if(cookie==='customer=broken')return new Response('{}',{status:503});
  return cookie==='customer=main'||cookie==='customer=other'?Response.json({customerId:cookie==='customer=main'?f.customer:f.other,guest:true}):new Response('{}',{status:401});
 };
 const app=buildApp(),get=cookie=>app.inject({url:'/v1/ended-bundle',headers:cookie?{cookie}:{}});
 try{
  const own=await get('customer=main');assert.equal(own.statusCode,200);assert.equal(own.json().ended.id,id);
  assert.equal((await get('customer=other')).json().ended,null);
  assert.equal((await get()).statusCode,401);assert.equal((await get('customer=broken')).statusCode,503);
  let last;for(let i=0;i<30;i++)last=await get('customer=main');
  assert.equal(last.statusCode,429);assert.equal((await get('customer=other')).statusCode,200);
 }finally{await app.close();globalThis.fetch=real;for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});
