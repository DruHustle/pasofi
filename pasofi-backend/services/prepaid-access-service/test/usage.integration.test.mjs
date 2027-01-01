import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {buildApp} from '../dist/app.js';
import {readUsageSnapshot} from '../dist/usage.js';
import {readUsageActivity} from '../dist/usage-activity.js';
import {onlineLocationId,readCustomerSites} from '../dist/customer-sites.js';
import {issueGrant,recordAccounting,reconcileGrant} from '../dist/grants.js';
import {phonesOn} from './fixtures/phones.mjs';

const url=process.env.PAMOFI_TEST_DATABASE_URL;
async function fixture(t,{http=false}={}){
 const pool=new pg.Pool({connectionString:url,max:6}),customer=randomUUID(),other=randomUUID(),ids=[];
 let app,saved;
 if(http){
  const env={DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',IDENTITY_URL:'http://identity.test',INTERNAL_IDENTITY_SECRET:'test_only_usage_identity_secret_at_least_32_bytes',PAMOFI_PAYMENTS_ENABLED:'false',PAMOFI_PESEPAY_SANDBOX_ENABLED:'false'};
  saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
   const cookie=options.headers.cookie??'';
   if(cookie==='customer=broken')return new Response('{}',{status:503});
   if(!['customer=main','customer=other','customer=guest','customer=legacy'].includes(cookie))return new Response('{}',{status:401});
   return new Response(JSON.stringify({customerId:cookie==='customer=other'?other:customer,...(cookie!=='customer=legacy'?{guest:cookie==='customer=guest'}:{})}),{headers:{'content-type':'application/json'}});
  });
  app=buildApp();
 }
 async function bundles(count,byteLimit,{owner=customer,consumed=0n,activated=false,expired=false,revoked=false,mode='metered'}={}){
  const created=Array.from({length:count},()=>randomUUID()),limit=mode==='time_only'?null:byteLimit.toString();ids.push(...created);
  await pool.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,allowance_type)
   SELECT id,$2,id::text,'flex',100,'USD',$3,3600,'payment_confirmed',now()+interval '15 minutes',$4 FROM unnest($1::uuid[]) AS id`,[created,owner,limit,mode]);
  await pool.query(`INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,consumed_bytes,validity_seconds,start_by,activated_at,revoked_at,allowance_type)
   SELECT id,id,$2,'flex',$3,$4,3600,
    CASE WHEN $6 THEN now()-interval '1 day' ELSE now()+interval '30 days' END,
    CASE WHEN $5 THEN CASE WHEN $6 THEN now()-interval '2 hours' ELSE now()-interval '1 minute' END ELSE NULL END,
    CASE WHEN $7 THEN now() ELSE NULL END,$8
   FROM unnest($1::uuid[]) AS id`,[created,owner,limit,consumed.toString(),activated,expired,revoked,mode]);
  return created;
 }
 return {pool,customer,other,app,bundles,snapshot:(selected=[])=>readUsageSnapshot(pool,customer,selected),cleanup:async()=>{
  if(app)await app.close();
  await pool.query('DELETE FROM network_account_holds WHERE customer_id=ANY($1::uuid[])',[[customer,other]]);
  await pool.query('DELETE FROM access_grants WHERE customer_id=ANY($1::uuid[])',[[customer,other]]);
  await pool.query('DELETE FROM purchase_entitlements WHERE id=ANY($1::uuid[])',[ids]);
  await cleanupInvoiceEvidence(pool,{orderIds:ids});await pool.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[ids]);
  await pool.end();
  if(saved)for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }};
}

test('usage aggregates every owned current bundle exactly, including exhausted access and totals above bigint range',{skip:!url},async t=>{
 const f=await fixture(t),large=900719925474099321n;
 try{
  const queued=await f.bundles(103,large),[active]=await f.bundles(1,1000n,{consumed:250n,activated:true});
  const [exhausted]=await f.bundles(1,500n,{consumed:500n,activated:true});
  const [expired]=await f.bundles(1,2000n,{consumed:123n,activated:true,expired:true});
  await f.bundles(1,3000n,{expired:true});
  const [revoked]=await f.bundles(1,1000n,{consumed:456n,revoked:true});
  const [foreign]=await f.bundles(1,large,{owner:f.other,consumed:999n});
  const snapshot=await f.snapshot([active,exhausted,expired,revoked,foreign,randomUUID()]);
  assert.equal(snapshot.customerId,f.customer);assert.ok(Number.isFinite(Date.parse(snapshot.asOf)));
  assert.deepEqual(snapshot.totals,{bundleCount:105,allowanceBytes:(103n*large+1500n).toString(),usedBytes:'750',remainingBytes:(103n*large+750n).toString()});
  assert.deepEqual(snapshot.active,{bundleCount:2,allowanceBytes:'1500',usedBytes:'750',remainingBytes:'750'});
  assert.deepEqual(snapshot.queued,{bundleCount:103,allowanceBytes:(103n*large).toString(),usedBytes:'0',remainingBytes:(103n*large).toString()});
  assert.equal(snapshot.lifetimeAccountedBytes,'1329');assert.equal(snapshot.reservationOutstandingBytes,'0');
  assert.equal(snapshot.session,null);assert.equal(snapshot.lastAccountingAt,null);assert.equal(snapshot.connectivity,'none');
  assert.deepEqual(snapshot.hold,{active:false,reason:null,since:null});
  assert.deepEqual(snapshot.accounting,{expectedIntervalSeconds:60,staleAfterSeconds:90,pollAfterSeconds:5});
  assert.equal(snapshot.entitlementUpdates.length,4);assert.ok(snapshot.entitlementUpdates.every(e=>e.id!==foreign));
  assert.equal(snapshot.entitlementUpdates.find(e=>e.id===exhausted).consumed_bytes,'500');
  assert.ok(snapshot.entitlementUpdates.find(e=>e.id===revoked).revoked_at);
  // Re-evaluate validity using each new database snapshot, even when no traffic
  // event occurred. Exhausted current access must remain in its denominator.
  await f.pool.query("UPDATE purchase_entitlements SET activated_at=now()-interval '2 hours' WHERE id=$1",[active]);
  await f.pool.query("UPDATE purchase_entitlements SET start_by=now()-interval '1 minute' WHERE id=$1",[queued[0]]);
  await f.pool.query('UPDATE purchase_entitlements SET revoked_at=now() WHERE id=$1',[queued[1]]);
  const changed=await f.snapshot();
  assert.equal(changed.totals.bundleCount,102);assert.equal(changed.totals.remainingBytes,(101n*large).toString());
  assert.deepEqual(changed.active,{bundleCount:1,allowanceBytes:'500',usedBytes:'500',remainingBytes:'0'});
  assert.equal(changed.lifetimeAccountedBytes,'1329');
 }finally{await f.cleanup();}
});

test('a reconnect skips a bundle with too little validity for a positive RADIUS timeout',{skip:!url},async t=>{
 const f=await fixture(t);
 try{
  const [expiring]=await f.bundles(1,1000n,{consumed:400n,activated:true});
  await f.pool.query("UPDATE purchase_entitlements SET purchased_at=now()-interval '2 hours',activated_at=now()-interval '59 minutes 40 seconds' WHERE id=$1",[expiring]);
  const site=randomUUID(),nas=randomUUID(),key=randomUUID();
  const reconnect=()=>issueGrant(f.pool,f.customer,site,nas,key,'reconnect');
  await assert.rejects(reconnect(),{code:'no_usable_entitlement'});
  assert.equal((await f.snapshot()).session,null);

  const [queued]=await f.bundles(1,2500n);
  const grant=await reconnect();
  assert.equal(grant.reserved_bytes,'2500');
  const usage=await f.snapshot([expiring,queued]);
  assert.equal(usage.session.entitlementId,queued);
  assert.equal(usage.lifetimeAccountedBytes,'400');
  assert.equal(usage.entitlementUpdates.find(e=>e.id===queued).activated_at,null);
 }finally{await f.cleanup();}
});

test('usage follows verified accounting once and preserves reservations through stale, Stop and held states',{skip:!url},async t=>{
 const f=await fixture(t),site=randomUUID(),nas=randomUUID();
 try{
  const [entitlement]=await f.bundles(1,10000n);await f.bundles(1,20000n);
  // Give the first purchase an unambiguous FIFO position.
  await f.pool.query("UPDATE purchase_entitlements SET purchased_at=now()-interval '1 minute' WHERE id=$1",[entitlement]);
  const grant=await issueGrant(f.pool,f.customer,site,nas,randomUUID(),'usage-session');
  const event={grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:'usage-session',kind:'start',upload:100n,download:200n};
  let snapshot=await f.snapshot();
  assert.equal(snapshot.connectivity,'pending');assert.equal(snapshot.session.connected,false);assert.equal(snapshot.session.lastAccountingAt,null);
  assert.equal(snapshot.session.siteId,site);assert.equal(snapshot.session.nasId,nas);
  assert.equal(snapshot.sessions.length,1);assert.equal(snapshot.sessions[0].grantId,grant.id);
  assert.equal(snapshot.reservationOutstandingBytes,'10000');assert.equal(snapshot.totals.remainingBytes,'30000');
  assert.deepEqual(snapshot.entitlementUpdates.map(e=>e.id),[entitlement]);
  await recordAccounting(f.pool,event);await recordAccounting(f.pool,event);
  snapshot=await f.snapshot();
  assert.equal(snapshot.totals.usedBytes,'300');assert.equal(snapshot.totals.remainingBytes,'29700');
  assert.equal(snapshot.reservationOutstandingBytes,'9700');assert.equal(snapshot.session.chargedBytes,'300');
  assert.equal(snapshot.active.remainingBytes,'9700');assert.equal(snapshot.queued.remainingBytes,'20000');
  assert.equal(snapshot.entitlementUpdates[0].consumed_bytes,'300');assert.ok(snapshot.entitlementUpdates[0].activated_at);
  assert.equal(snapshot.connectivity,'recent_accounting');assert.equal(snapshot.session.connected,true);assert.equal(snapshot.session.accountingStale,false);
  assert.equal(snapshot.lastAccountingAt,snapshot.session.lastAccountingAt);
  await f.pool.query("UPDATE access_grants SET last_accounting_at=now()-interval '2 minutes' WHERE id=$1",[grant.id]);
  snapshot=await f.snapshot();assert.equal(snapshot.connectivity,'stale');assert.equal(snapshot.session.connected,false);assert.equal(snapshot.session.accountingStale,true);
  assert.equal(snapshot.totals.remainingBytes,'29700');
  await recordAccounting(f.pool,{...event,kind:'interim',upload:200n,download:300n});
  snapshot=await f.snapshot();assert.equal(snapshot.totals.usedBytes,'500');assert.equal(snapshot.session.connected,true);
  await recordAccounting(f.pool,{...event,kind:'stop',upload:600n,download:400n});
  snapshot=await f.snapshot();assert.equal(snapshot.connectivity,'uncertain');assert.equal(snapshot.session.connected,false);
  assert.equal(snapshot.reservationOutstandingBytes,'9000');assert.equal(snapshot.totals.remainingBytes,'29000');
  // An ordinary disconnect waiting for the router's confirmation needs no review.
  assert.equal(Object.hasOwn(snapshot.hold,'reference'),false);
  const observedAt=new Date().toISOString();
  await reconcileGrant(f.pool,{grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:'usage-session',observationId:randomUUID(),observedAt,credentialRevokedAt:observedAt,absent:true});
  snapshot=await f.snapshot();assert.equal(snapshot.session,null);assert.equal(snapshot.connectivity,'none');assert.equal(snapshot.reservationOutstandingBytes,'0');assert.ok(snapshot.lastAccountingAt);
  assert.deepEqual(snapshot.sessions,[]);
  const next=await issueGrant(f.pool,f.customer,site,nas,randomUUID(),'usage-next-session');
  await recordAccounting(f.pool,{...event,kind:'interim',upload:700n,download:400n});
  snapshot=await f.snapshot();
  if(phonesOn){
   // Where several phones may share a bundle the contradiction concerns the earlier connection only, and the newer one goes on.
   assert.equal(snapshot.hold.active,false);assert.equal(snapshot.totals.usedBytes,'1000');
   assert.deepEqual(snapshot.sessions.map(session=>session.grantId),snapshot.session?[snapshot.session.grantId]:[],'never more than the own connection');
   assert.equal((await f.pool.query('SELECT state FROM access_grants WHERE id=$1',[next.id])).rows[0].state,'pending');return;
  }
  assert.equal(snapshot.hold.active,true);assert.equal(snapshot.hold.reason,'usage_after_final_stop');
  // An online payment without an issued invoice still names the bundle.
  assert.equal(snapshot.hold.reference.bundleId,'flex');assert.equal(snapshot.hold.reference.invoiceNumber,null);assert.equal(snapshot.hold.reference.cardSerial,null);assert.ok(Date.parse(snapshot.hold.reference.purchasedAt));
  assert.equal(snapshot.connectivity,'held');assert.equal(snapshot.session.grantId,next.id);assert.equal(snapshot.session.state,'uncertain');assert.equal(snapshot.session.connected,false);
  assert.deepEqual(snapshot.sessions.map(session=>session.grantId).sort(),[grant.id,next.id].sort());
  assert.equal(snapshot.reservationOutstandingBytes,'18000');assert.equal(snapshot.totals.usedBytes,'1000');assert.equal(snapshot.totals.remainingBytes,'29000');
 }finally{await f.cleanup();}
});

test('a session with contradictory counters names its purchase although the account has no hold',{skip:!url},async t=>{
 const f=await fixture(t),site=randomUUID(),nas=randomUUID();
 try{
  const [entitlement]=await f.bundles(1,10000n);
  const grant=await issueGrant(f.pool,f.customer,site,nas,randomUUID(),'usage-contradiction');
  const event={grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:'usage-contradiction',kind:'start',upload:500n,download:500n};
  await recordAccounting(f.pool,event);await recordAccounting(f.pool,{...event,kind:'interim',upload:100n,download:500n});
  // Only an administrator can clear this session, so the customer is as blocked as with a hold.
  await assert.rejects(issueGrant(f.pool,f.customer,site,nas,randomUUID(),'usage-next'),{code:'session_pending_or_active'});
  const {hold,session}=await f.snapshot(),bought=(await f.pool.query('SELECT bundle_id,purchased_at FROM purchase_entitlements WHERE id=$1',[entitlement])).rows[0];
  assert.equal(hold.active,false);assert.equal(session.accountingAnomaly,true);
  assert.equal(hold.reference?.bundleId,bought.bundle_id);assert.equal(Date.parse(hold.reference.purchasedAt),bought.purchased_at.getTime());
 }finally{await f.cleanup();}
});

test('one usage snapshot never mixes an uncommitted entitlement debit with committed grant counters',{skip:!url},async t=>{
 const f=await fixture(t);let writer;
 try{
  const [entitlement]=await f.bundles(1,1000n);
  const grant=await issueGrant(f.pool,f.customer,randomUUID(),randomUUID(),randomUUID(),'usage-snapshot');
  writer=await f.pool.connect();await writer.query('BEGIN');
  await writer.query('UPDATE purchase_entitlements SET consumed_bytes=100 WHERE id=$1',[entitlement]);
  const during=await f.snapshot();assert.equal(during.totals.usedBytes,'0');assert.equal(during.session.chargedBytes,'0');assert.equal(during.reservationOutstandingBytes,'1000');
  await writer.query('UPDATE access_grants SET charged_bytes=100,upload_high=100 WHERE id=$1',[grant.id]);
  await writer.query('COMMIT');
  const after=await f.snapshot();assert.equal(after.totals.usedBytes,'100');assert.equal(after.session.chargedBytes,'100');assert.equal(after.reservationOutstandingBytes,'900');assert.equal(after.totals.remainingBytes,'900');
 }finally{if(writer){await writer.query('ROLLBACK');writer.release();}await f.cleanup();}
});
test('an expired or revoked grant entitlement stays reserved without inflating current remaining allowance',{skip:!url},async t=>{
 const f=await fixture(t),site=randomUUID(),nas=randomUUID();
 try{
  const [entitlement]=await f.bundles(1,1000n),grant=await issueGrant(f.pool,f.customer,site,nas,randomUUID(),'usage-expiry');
  await recordAccounting(f.pool,{grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:'usage-expiry',kind:'start',upload:100n,download:0n});
  await f.pool.query("UPDATE purchase_entitlements SET activated_at=now()-interval '2 hours' WHERE id=$1",[entitlement]);
  await f.pool.query("UPDATE access_grants SET issued_at=now()-interval '2 hours',deadline=now()-interval '1 hour' WHERE id=$1",[grant.id]);
  const expired=await f.snapshot();assert.equal(expired.totals.remainingBytes,'0');assert.equal(expired.totals.bundleCount,0);
  assert.equal(expired.reservationOutstandingBytes,'900');assert.equal(expired.lifetimeAccountedBytes,'100');assert.equal(expired.connectivity,'stale');assert.equal(expired.session.connected,false);
  await f.pool.query("UPDATE purchase_entitlements SET activated_at=now()-interval '1 minute',revoked_at=now() WHERE id=$1",[entitlement]);
  const revoked=await f.snapshot();assert.equal(revoked.totals.remainingBytes,'0');assert.equal(revoked.reservationOutstandingBytes,'900');assert.ok(revoked.entitlementUpdates[0].revoked_at);
 }finally{await f.cleanup();}
});

test('usage HTTP authentication and selected-row updates never expose another customer',{skip:!url},async t=>{
 const f=await fixture(t,{http:true});
 try{
  const [own]=await f.bundles(1,1000n),[foreign]=await f.bundles(1,9000n,{owner:f.other});
  assert.equal((await f.app.inject({url:'/v1/usage'})).statusCode,401);
  assert.equal((await f.app.inject({url:'/v1/usage',headers:{cookie:'customer=broken'}})).statusCode,503);
  const response=await f.app.inject({url:`/v1/usage?entitlementIds=${own},${foreign}`,headers:{cookie:'customer=main'}});
  assert.equal(response.statusCode,200);assert.equal(response.headers['cache-control'],'no-store');
  assert.equal(response.json().customerId,f.customer);assert.equal(response.json().totals.remainingBytes,'1000');assert.deepEqual(response.json().entitlementUpdates.map(e=>e.id),[own]);
  const absent=await f.app.inject({url:`/v1/usage?entitlementIds=${randomUUID()}`,headers:{cookie:'customer=main'}});
  const other=await f.app.inject({url:`/v1/usage?entitlementIds=${foreign}`,headers:{cookie:'customer=main'}});
  assert.deepEqual(other.json().entitlementUpdates,absent.json().entitlementUpdates);
  const second=await f.app.inject({url:`/v1/usage?entitlementIds=${own}`,headers:{cookie:'customer=other'}});
  assert.equal(second.json().customerId,f.other);assert.equal(second.json().totals.remainingBytes,'9000');assert.deepEqual(second.json().entitlementUpdates,[]);
  for(const path of ['/v1/access','/v1/orders']){
   assert.equal((await f.app.inject({url:path,headers:{cookie:'customer=main'}})).json().customerId,f.customer);
   assert.equal((await f.app.inject({url:path,headers:{cookie:'customer=other'}})).json().customerId,f.other);
  }
  for(const ids of ['not-a-uuid',`${own},`,Array(101).fill(own).join(',')]){
   assert.equal((await f.app.inject({url:`/v1/usage?entitlementIds=${ids}`,headers:{cookie:'customer=main'}})).statusCode,400);
  }
  const maximum=await f.app.inject({url:`/v1/usage?entitlementIds=${Array(100).fill(own).join(',')}`,headers:{cookie:'customer=main'}});
  assert.equal(maximum.statusCode,200);assert.equal(maximum.json().entitlementUpdates.length,1);
 }finally{await f.cleanup();}
});

test('usage polling has independent authenticated-customer quotas behind a shared hotspot IP',{skip:!url},async t=>{
 const f=await fixture(t,{http:true});
 try{
  for(let i=0;i<60;i++)assert.equal((await f.app.inject({url:'/v1/usage',headers:{cookie:'customer=main'}})).statusCode,200);
  const limited=await f.app.inject({url:'/v1/usage',headers:{cookie:'customer=main','x-forwarded-for':'203.0.113.41'}});
  assert.equal(limited.statusCode,429);assert.ok(limited.headers['retry-after']);
  const other=await f.app.inject({url:'/v1/usage',headers:{cookie:'customer=other'}});
  assert.equal(other.statusCode,200);assert.equal(other.json().customerId,f.other);
  assert.deepEqual(other.json().totals,{bundleCount:0,allowanceBytes:'0',usedBytes:'0',remainingBytes:'0'});
 }finally{await f.cleanup();}
});
test('a blocked usage read times out on PostgreSQL and releases its only pooled connection',{skip:!url},async t=>{
 const f=await fixture(t),usagePool=new pg.Pool({connectionString:url,max:1,connectionTimeoutMillis:1000});let blocker;
 try{
  await f.bundles(1,1000n);
  const original=(await usagePool.query('SHOW statement_timeout')).rows[0].statement_timeout;
  blocker=await f.pool.connect();await blocker.query('BEGIN');
  await blocker.query('LOCK TABLE purchase_entitlements IN ACCESS EXCLUSIVE MODE');
  const started=Date.now();
  await assert.rejects(readUsageSnapshot(usagePool,f.customer),{code:'57014'});
  assert.ok(Date.now()-started<6000,'polling SQL must not wait indefinitely for a database lock');
  assert.equal(usagePool.totalCount,1);assert.equal(usagePool.idleCount,1);
  await blocker.query('ROLLBACK');blocker.release();blocker=undefined;
  assert.equal((await usagePool.query('SHOW statement_timeout')).rows[0].statement_timeout,original);
  const recovered=await readUsageSnapshot(usagePool,f.customer);
  assert.equal(recovered.totals.remainingBytes,'1000');assert.equal(usagePool.idleCount,1);
 }finally{if(blocker){await blocker.query('ROLLBACK');blocker.release();}await usagePool.end();await f.cleanup();}
});

test('activity scopes a guest to one verified current session and gives members paginated owned history',{skip:!url},async t=>{
 const f=await fixture(t,{http:true}),site=randomUUID(),nas=randomUUID();
 try{
  const [past]=await f.bundles(1,9007199254740993123n,{consumed:9007199254740993000n,expired:true,activated:true});
  const [current]=await f.bundles(1,10000n,{consumed:120n,activated:true});
  const [foreign]=await f.bundles(1,9000n,{owner:f.other,consumed:8000n});
  const historical=randomUUID();
  await f.pool.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,generation,state,reserved_bytes,charged_bytes,issued_at,deadline,closed_at,last_accounting_at)
   VALUES($1,$2,$3,$4,$5,$6,'closed',10000,9000,now()-interval '2 days',now()-interval '1 day',now()-interval '1 day',now()-interval '1 day')`,[historical,f.customer,past,site,nas,randomUUID()]);
  await f.pool.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,generation,state,reserved_bytes,charged_bytes,issued_at,deadline,closed_at,last_accounting_at)
   VALUES($1,$2,$3,$4,$5,$6,'closed',9000,8000,now()-interval '2 days',now()-interval '1 day',now()-interval '1 day',now()-interval '1 day')`,[randomUUID(),f.other,foreign,site,nas,randomUUID()]);
  const grant=await issueGrant(f.pool,f.customer,site,nas,randomUUID(),'activity-current');
  await recordAccounting(f.pool,{grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:'activity-current',kind:'start',upload:100n,download:200n});
  const get=(cookie,query='')=>f.app.inject({url:'/v1/usage?view=activity'+query,headers:{cookie}});
  const response=await get('customer=guest','&limit=1&offset=999');assert.equal(response.statusCode,200,response.body);
  const guest=response.json();assert.equal(response.headers['cache-control'],'no-store');
  assert.deepEqual(Object.keys(guest).sort(),['asOf','availability','customerId','scope','session']);
  assert.equal(guest.customerId,f.customer);assert.equal(guest.scope,'session');assert.equal(guest.availability,'current');
  assert.equal(guest.session.grantId,grant.id);assert.equal(guest.session.chargedBytes,'300');assert.equal(guest.session.connected,true);
  assert.equal(response.body.includes(historical),false);assert.equal(response.body.includes('9007199254740993000'),false);assert.equal(response.body.includes(f.other),false);
  const first=(await get('customer=main','&limit=1')).json();
  assert.equal(first.scope,'account');assert.equal(first.lifetimeAccountedBytes,'9007199254740993420');
  assert.equal(first.hasMore,true);assert.equal(first.nextOffset,1);assert.deepEqual(first.sessions.map(s=>s.grantId),[grant.id]);
  const second=(await get('customer=main','&limit=1&offset=1')).json();
  assert.equal(second.hasMore,false);assert.equal(second.nextOffset,null);assert.deepEqual(second.sessions.map(s=>s.grantId),[historical]);
  assert.equal(second.sessions[0].state,'closed');assert.equal(second.sessions[0].connected,false);
  const empty=(await get('customer=main','&offset=2')).json();assert.deepEqual(empty.sessions,[]);assert.equal(empty.lifetimeAccountedBytes,first.lifetimeAccountedBytes);
  const other=(await get('customer=other')).json();assert.equal(other.customerId,f.other);assert.equal(other.sessions.length,1);assert.equal(other.lifetimeAccountedBytes,'8000');
  assert.equal((await get('customer=legacy')).statusCode,503,'missing identity classification cannot expose account history');
  assert.equal((await f.app.inject({url:'/v1/usage?view=activity'})).statusCode,401);
  for(const query of ['view=account','view=activity&view=activity','view=activity&entitlementIds='+current,'view=activity&customerId='+f.other,'limit=10','offset=1','view=activity&limit=0','view=activity&limit=101','view=activity&offset=-1','view=activity&offset=1000001']){
   const invalid=await f.app.inject({url:'/v1/usage?'+query,headers:{cookie:'customer=guest'}});
   assert.equal(invalid.statusCode,400,query+': '+invalid.body);assert.equal(invalid.body.includes('lifetimeAccountedBytes'),false);
  }
 }finally{await f.cleanup();}
});

test('guest activity omits stale, revoked, held, closed and ambiguous network sessions',{skip:!url},async t=>{
 const f=await fixture(t),site=randomUUID(),nas=randomUUID();
 try{
  const [entitlement]=await f.bundles(1,10000n),grant=await issueGrant(f.pool,f.customer,site,nas,randomUUID(),'guest-privacy');
  const identity={customerId:f.customer,guest:true},read=()=>readUsageActivity(f.pool,identity);
  assert.equal((await read()).availability,'unverified');assert.equal((await read()).session,null);
  await recordAccounting(f.pool,{grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:'guest-privacy',kind:'start',upload:100n,download:0n});
  assert.equal((await read()).availability,'current');
  for(const [change,restore] of [
   ["last_accounting_at=now()-interval '2 minutes'","last_accounting_at=now()"],
   ["accounting_anomaly=true","accounting_anomaly=false"],
   ["disconnect_requested_at=now()","disconnect_requested_at=NULL"]
  ]){
   await f.pool.query('UPDATE access_grants SET '+change+' WHERE id=$1',[grant.id]);
   const blocked=await read();assert.equal(blocked.availability,'unverified');assert.equal(blocked.session,null);assert.equal('totals' in blocked,false);
   await f.pool.query('UPDATE access_grants SET '+restore+' WHERE id=$1',[grant.id]);
  }
  await f.pool.query('UPDATE purchase_entitlements SET revoked_at=now() WHERE id=$1',[entitlement]);
  assert.equal((await read()).session,null);
  await f.pool.query('UPDATE purchase_entitlements SET revoked_at=NULL WHERE id=$1',[entitlement]);
  await f.pool.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'fixture_review')",[f.customer,grant.id]);
  assert.equal((await read()).session,null);
  await f.pool.query('DELETE FROM network_account_holds WHERE customer_id=$1',[f.customer]);
  await f.pool.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,generation,state,reserved_bytes,deadline)
   VALUES($1,$2,$3,$4,$5,$6,'uncertain',1000,now()+interval '1 minute')`,[randomUUID(),f.customer,entitlement,site,nas,randomUUID()]);
  const ambiguous=await read();assert.equal(ambiguous.availability,phonesOn?'none':'ambiguous');assert.equal(ambiguous.session,null);
  await f.pool.query("UPDATE access_grants SET state='closed',closed_at=now() WHERE customer_id=$1",[f.customer]);
  const none=await read();assert.equal(none.availability,'none');assert.equal(none.session,null);
  assert.deepEqual(Object.keys(none).sort(),['asOf','availability','customerId','scope','session']);
 }finally{await f.cleanup();}
});

test('automatic sales attribution prefers a healthy owned session and never guesses from multiple or unqualified sites',{skip:!url},async t=>{
 const f=await fixture(t),sites=[randomUUID(),randomUUID(),randomUUID()],nas=randomUUID();
 try{
  for(const [index,id] of sites.entries())await f.pool.query('INSERT INTO sales_locations(id,name) VALUES($1,$2)',[id,'Context fixture '+index]);
  const qualification={cash:id=>id===sites[0]||id===sites[1],online:id=>id===sites[1]||id===onlineLocationId};
  const online={status:'ready',site:{id:onlineLocationId,name:'Online'},source:'sole_qualified_site'};
  const read=(owner=null)=>readCustomerSites(f.pool,qualification,owner);
  const publicContext=(await read()).purchaseContext;
  // Away from PasoFi Wi-Fi nothing is credited to a physical site: online
  // purchases are recorded online and cash waits for the agent's chosen site.
  assert.deepEqual(publicContext.cash,{status:'unavailable',reason:'no_qualified_site'});
  assert.deepEqual(publicContext.online,online);
  const [entitlement]=await f.bundles(1,10000n),grant=await issueGrant(f.pool,f.customer,sites[0],nas,randomUUID(),'context-current');
  const pending=(await read(f.customer)).purchaseContext;assert.equal(pending.cash.status,'unavailable');assert.deepEqual(pending.online,online);
  await recordAccounting(f.pool,{grantId:grant.id,siteId:sites[0],nasId:nas,generation:grant.generation,sessionId:'context-current',kind:'start',upload:1n,download:2n});
  assert.deepEqual((await read(f.customer)).purchaseContext.cash,{status:'ready',site:{id:sites[0],name:'Context fixture 0'},source:'network_session'});
  assert.equal((await read(f.other)).purchaseContext.cash.status,'unavailable','another customer cannot choose this session');
  assert.equal((await read()).purchaseContext.cash.status,'unavailable','the public read never consumes a private connection');
  await f.pool.query("UPDATE access_grants SET last_accounting_at=now()-interval '2 minutes' WHERE id=$1",[grant.id]);
  assert.equal((await read(f.customer)).purchaseContext.cash.reason,'no_qualified_site');
  await f.pool.query('UPDATE access_grants SET last_accounting_at=now() WHERE id=$1',[grant.id]);
  await f.pool.query('UPDATE sales_locations SET enabled=false WHERE id=$1',[sites[0]]);
  // A paused connected site is never swapped for another qualified site.
  assert.deepEqual((await read(f.customer)).purchaseContext.cash,{status:'unavailable',reason:'no_qualified_site'});
  await f.pool.query('UPDATE sales_locations SET enabled=false WHERE id=$1',[sites[1]]);
  assert.deepEqual((await read(f.customer)).purchaseContext.online,online);
  await f.pool.query('UPDATE sales_locations SET enabled=false WHERE id=$1',[onlineLocationId]);
  try{assert.deepEqual((await read(f.customer)).purchaseContext.online,{status:'unavailable',reason:'no_qualified_site'});}
  finally{await f.pool.query('UPDATE sales_locations SET enabled=true WHERE id=$1',[onlineLocationId]);}
  await f.pool.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,generation,state,reserved_bytes,deadline)
   VALUES($1,$2,$3,$4,$5,$6,'uncertain',1000,now()+interval '1 minute')`,[randomUUID(),f.customer,entitlement,sites[0],nas,randomUUID()]);
  // Where several phones may share a bundle, two open connections do not keep a family from buying more.
  assert.equal((await read(f.customer)).purchaseContext.cash.reason,phonesOn?'no_qualified_site':'ambiguous_session');
 }finally{await f.cleanup();await (async()=>{const pool=new pg.Pool({connectionString:url});try{await pool.query('DELETE FROM sales_locations WHERE id=ANY($1::uuid[])',[sites]);}finally{await pool.end();}})();}
});


test('mixed usage keeps finite totals separate from timed access and never exposes null quotas to legacy readers',{skip:!url},async t=>{
 const f=await fixture(t,{http:true}),measured=2n*((1n<<64n)-1n);
 try{
  const [fixed]=await f.bundles(1,1000n,{consumed:250n,activated:true});
  const [active]=await f.bundles(1,null,{mode:'time_only',consumed:measured,activated:true});
  const [queued]=await f.bundles(1,null,{mode:'time_only'});
  const [expired]=await f.bundles(1,null,{mode:'time_only',consumed:42n,activated:true,expired:true});
  const [revoked]=await f.bundles(1,null,{mode:'time_only',revoked:true});
  const [foreign]=await f.bundles(1,null,{mode:'time_only',owner:f.other});
  await assert.rejects(f.snapshot(),{code:'upgrade_required',status:426});
  const snapshot=await readUsageSnapshot(f.pool,f.customer,[fixed,active,queued,expired,revoked,foreign],2);
  assert.equal(snapshot.contractVersion,2);assert.equal(snapshot.hasUsableAllowance,true);
  assert.deepEqual(snapshot.totals,{bundleCount:1,allowanceBytes:'1000',usedBytes:'250',remainingBytes:'750'});
  assert.equal(snapshot.lifetimeAccountedBytes,(measured+292n).toString());
  assert.equal(snapshot.timeOnly.active.length,1);assert.equal(snapshot.timeOnly.active[0].id,active);assert.equal(snapshot.timeOnly.active[0].consumedBytes,measured.toString());
  assert.equal(Date.parse(snapshot.timeOnly.active[0].expiresAt)-Date.parse(snapshot.timeOnly.active[0].activatedAt),3600000);
  assert.equal(snapshot.timeOnly.queued.length,1);assert.equal(snapshot.timeOnly.queued[0].id,queued);assert.equal(snapshot.timeOnly.queued[0].expiresAt,null);
  assert.equal(snapshot.entitlementUpdates.length,5);assert.ok(!snapshot.entitlementUpdates.some(e=>e.id===foreign));
  assert.equal((await f.app.inject({url:'/v1/usage',headers:{cookie:'customer=main'}})).statusCode,426);
  const response=await f.app.inject({url:'/v2/usage',headers:{cookie:'customer=main'}});assert.equal(response.statusCode,200,response.body);
  for(const value of ['-1','0.1','NaN','Infinity','-Infinity'])for(const id of [fixed,active])await assert.rejects(f.pool.query('UPDATE purchase_entitlements SET consumed_bytes=$2 WHERE id=$1',[id,value]),{code:'23514'});
  await assert.rejects(f.pool.query("UPDATE purchase_entitlements SET allowance_type='metered',byte_limit=1000 WHERE id=$1",[active]),{code:'23514'});
  await assert.rejects(f.pool.query('UPDATE purchase_entitlements SET byte_limit=1000 WHERE id=$1',[active]),{code:'23514'});
  await assert.rejects(f.pool.query('UPDATE purchase_entitlements SET byte_limit=NULL WHERE id=$1',[fixed]),{code:'23514'});
  await f.pool.query('UPDATE purchase_entitlements SET revoked_at=now() WHERE id=ANY($1::uuid[])',[[fixed,active,queued]]);
  const exhausted=await readUsageSnapshot(f.pool,f.customer,[],2);assert.equal(exhausted.hasUsableAllowance,false);assert.deepEqual(exhausted.timeOnly,{active:[],queued:[]});
 }finally{await f.cleanup();}
});
