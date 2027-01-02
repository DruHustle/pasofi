import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import pg from 'pg';
import {issueGrant,recordAccounting,reconcileGrant} from '../dist/grants.js';
import {registerNetworkAdmin,resolveNetworkReview} from '../dist/network-admin.js';
import {phonesOn} from './fixtures/phones.mjs';
const url=process.env.PAMOFI_TEST_DATABASE_URL;
async function fixture(anomaly = true, allowance = 5000){const pool=new pg.Pool({connectionString:url,max:10}),customer=randomUUID(),order=randomUUID(),entitlement=randomUUID(),site=randomUUID(),nas=randomUUID();await pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at) VALUES($1,$2,$3,'mini',50,'USD',$4,3600,'payment_confirmed',now()+interval '15 minutes')",[order,customer,randomUUID(),allowance]);await pool.query("INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by) VALUES($1,$2,$3,'mini',$4,3600,now()+interval '1 day')",[entitlement,order,customer,allowance]);const grant=await issueGrant(pool,customer,site,nas,randomUUID(),`operator-${randomUUID()}`);const row=(await pool.query('SELECT accounting_session_id FROM access_grants WHERE id=$1',[grant.id])).rows[0];const event={grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:row.accounting_session_id,kind:'start',upload:100n,download:200n};await recordAccounting(pool,event);if(anomaly)await recordAccounting(pool,{...event,kind:'interim',upload:50n});const fresh=async()=>{await pool.query('UPDATE access_grants SET absent_verified_at=clock_timestamp(),credential_fenced_at=issued_at WHERE id=$1',[grant.id]);return (await pool.query('SELECT review_version::text AS version FROM access_grants WHERE id=$1',[grant.id])).rows[0].version;};const cleanup=async()=>{await pool.query('DELETE FROM network_account_holds WHERE customer_id=$1',[customer]);await pool.query('DELETE FROM network_operator_resolutions WHERE grant_id IN (SELECT id FROM access_grants WHERE customer_id=$1)',[customer]);await pool.query('DELETE FROM access_grants WHERE customer_id=$1',[customer]);await pool.query('DELETE FROM purchase_entitlements WHERE id=$1',[entitlement]);await cleanupInvoiceEvidence(pool,{orderIds:[order]});await pool.query('DELETE FROM purchase_orders WHERE id=$1',[order]);await pool.end();};return {pool,customer,order,entitlement,grant,event,fresh,cleanup,site,nas};}
const evidence=version=>({expectedVersion:version,finalUpload:'120',finalDownload:'240',reason:'Verified final counters from archived router evidence',evidenceReference:'evidence-lab-final-counters-001'});
test('only administrators can see open hotspot accounting and stopped sessions disappear', {skip: !url}, async () => {
 const f = await fixture(false);
 const app = Fastify();
 const path = '/v1/admin/network/connections';
 registerNetworkAdmin(app, f.pool, async (request, reply, roles) => {
  const role = request.headers['x-fixture-role'];
  if (!role || !roles.includes(role)) {
   reply.code(role ? 403 : 401).send({error: 'forbidden'});
   return null;
  }
  return {staffId: randomUUID()};
 });
 try {
  assert.equal((await app.inject({url: path})).statusCode, 401);
  assert.equal((await app.inject({url: path, headers: {'x-fixture-role': 'agent'}})).statusCode, 403);
  const read = async () => {
   const response = await app.inject({url: path, headers: {'x-fixture-role': 'admin'}});
   assert.equal(response.statusCode, 200);
   return response.json().connections.find(connection => connection.id === f.grant.id);
  };
  const connection = await read();
  assert.deepEqual(Object.keys(connection).sort(), ['chargedBytes', 'id', 'lastAccountingAt', ...(phonesOn ? ['phonesAllowed', 'phonesOnline'] : []), 'recent', 'siteName', 'startedAt']);
  assert.equal(connection.recent, true);
  assert.equal(connection.chargedBytes, '300');
  await recordAccounting(f.pool, {...f.event, kind: 'stop', upload: 120n, download: 240n});
  assert.equal(await read(), undefined);
 } finally {
  await app.close();
  await f.cleanup();
 }
});
test('operator resolution requires fresh absence, bounded final counters and an unchanged review version',{skip:!url},async()=>{const f=await fixture(),actor=randomUUID();try{
 let version=(await f.pool.query('SELECT review_version::text AS version FROM access_grants WHERE id=$1',[f.grant.id])).rows[0].version;
 await assert.rejects(resolveNetworkReview(f.pool,f.grant.id,actor,randomUUID(),evidence(version)),{code:'fresh_independent_absence_required'});
 const stale=version;assert.equal(await f.fresh(),version);assert.equal(await f.fresh(),version);
 await f.pool.query('UPDATE access_grants SET disconnect_requested_at=clock_timestamp() WHERE id=$1',[f.grant.id]);version=await f.fresh();await assert.rejects(resolveNetworkReview(f.pool,f.grant.id,actor,randomUUID(),evidence(stale)),{code:'stale_review'});
 await assert.rejects(resolveNetworkReview(f.pool,f.grant.id,actor,randomUUID(),{...evidence(version),finalUpload:'99'}),{code:'final_usage_not_bounded'});
 await assert.rejects(resolveNetworkReview(f.pool,f.grant.id,actor,randomUUID(),{...evidence(version),finalUpload:'5001'}),{code:'final_usage_not_bounded'});
 await f.pool.query('INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,\'counter_review\')',[f.customer,f.grant.id]);
 const key=randomUUID(),results=await Promise.all(Array.from({length:8},()=>resolveNetworkReview(f.pool,f.grant.id,actor,key,evidence(version))));assert.ok(results.every(r=>r.state==='closed'&&r.chargedBytes==='360'&&r.additionalBytes==='60'));assert.equal(results.filter(r=>!r.replayed).length,1);
 assert.equal((await f.pool.query('SELECT consumed_bytes::text FROM purchase_entitlements WHERE id=$1',[f.entitlement])).rows[0].consumed_bytes,'360');assert.equal((await f.pool.query('SELECT 1 FROM network_account_holds WHERE customer_id=$1',[f.customer])).rowCount,0);assert.equal((await f.pool.query('SELECT 1 FROM network_operator_resolutions WHERE grant_id=$1',[f.grant.id])).rowCount,1);
 await assert.rejects(resolveNetworkReview(f.pool,f.grant.id,actor,key,{...evidence(version),finalDownload:'241'}),{code:'idempotency_conflict'});
 }finally{await f.cleanup();}});
test('operators can settle separately fenced sessions without prematurely clearing the account hold',{skip:!url},async()=>{const f=await fixture(),actor=randomUUID();try{
 const resolve=(id,version,upload,download)=>resolveNetworkReview(f.pool,id,actor,randomUUID(),{...evidence(version),finalUpload:upload,finalDownload:download});
 await resolve(f.grant.id,await f.fresh(),'100','200');
 const site=randomUUID(),nas=randomUUID(),sessionId=`second-${randomUUID()}`;
 const second=await issueGrant(f.pool,f.customer,site,nas,randomUUID(),sessionId);
 const context={grantId:second.id,siteId:site,nasId:nas,generation:second.generation,sessionId};
 await recordAccounting(f.pool,{...context,kind:'start',upload:0n,download:0n});
 await recordAccounting(f.pool,{...f.event,kind:'interim',upload:200n,download:400n});
 const version=await f.fresh();
 if(phonesOn){
  // Where several phones may share a bundle the contradiction concerns this one session. It is settled while the other one goes on.
  assert.equal((await f.pool.query('SELECT 1 FROM network_account_holds WHERE customer_id=$1',[f.customer])).rowCount,0);
  const settled=await resolve(f.grant.id,version,'200','400');assert.equal(settled.chargedBytes,'600');assert.equal(settled.customerOpenSessions,1);
  assert.equal((await f.pool.query('SELECT state FROM access_grants WHERE id=$1',[second.id])).rows[0].state,'active');return;
 }
 await assert.rejects(resolve(f.grant.id.toUpperCase(),version,'200','400'),{code:'another_session_unresolved'});
 const secondaryVersion=async()=>(await f.pool.query('SELECT review_version::text AS version FROM access_grants WHERE id=$1',[second.id])).rows[0].version;
 await assert.rejects(resolve(second.id,await secondaryVersion(),'25','50'),{code:'fresh_independent_absence_required'});
 const time=new Date().toISOString();
 await reconcileGrant(f.pool,{...context,observationId:randomUUID(),observedAt:time,credentialRevokedAt:time,absent:true});
 assert.equal((await resolve(second.id,await secondaryVersion(),'25','50')).additionalBytes,'75');
 await assert.rejects(issueGrant(f.pool,f.customer,site,nas,randomUUID(),'too-early'),{code:'accounting_review_required'});
 await assert.rejects(resolveNetworkReview(f.pool,f.grant.id,actor,randomUUID(),evidence(version)),{code:'final_usage_not_bounded'});
 const result=await resolve(f.grant.id,version,'200','400');
 assert.equal(result.chargedBytes,'600');assert.equal(result.additionalBytes,'300');
 const next=await issueGrant(f.pool,f.customer,site,nas,randomUUID(),'reconnected');
 assert.equal(next.reserved_bytes,'4325');
 }finally{await f.cleanup();}});

test('an operator can settle a final quota overrun beyond the router tolerance without debiting its excess', {skip:!url}, async () => {
 const f = await fixture(false, 8388608), actor = randomUUID(), key = randomUUID();
 const laterOrder = randomUUID(), laterEntitlement = randomUUID();
 const usage = {...f.event, upload:1000000n, download:74497760n};
 const details = async () => (await f.pool.query('SELECT review_version::text AS version,accounting_anomaly,charged_bytes::text,upload_high::text,download_high::text FROM access_grants WHERE id=$1',[f.grant.id])).rows[0];
 const resolve = async (overrides = {}) => resolveNetworkReview(f.pool, f.grant.id, actor, key, {
   ...evidence((await details()).version), finalUpload:'1000000', finalDownload:'74497760', ...overrides
 });
 try {
   await recordAccounting(f.pool,{...usage,kind:'interim'});
   await f.fresh();
   await assert.rejects(resolve(),{code:'final_usage_not_bounded'}); // No Stop yet.
   const stopped = await recordAccounting(f.pool,{...usage,kind:'stop'});
   assert.deepEqual(stopped,{state:'uncertain',chargedBytes:'8388608'});
   await assert.rejects(resolve(),{code:'fresh_independent_absence_required'});
   const now = new Date().toISOString();
   const closure = await reconcileGrant(f.pool,{...f.event,observationId:randomUUID(),observedAt:now,credentialRevokedAt:now,absent:true});
   assert.equal(closure.closed,false);
   await f.pool.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at)
     VALUES($1,$2,$3,'flex',100,'USD',5000000000,604800,'payment_confirmed',now()+interval '1 hour')`,[laterOrder,f.customer,randomUUID()]);
   await f.pool.query(`INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by)
     VALUES($1,$2,$3,'flex',5000000000,604800,now()+interval '30 days')`,[laterEntitlement,laterOrder,f.customer]);
   const connectAgain = () => issueGrant(f.pool,f.customer,f.site,f.nas,randomUUID(),'next-sale-session');
   await assert.rejects(connectAgain(),{code:'session_pending_or_active'});
   const version = (await details()).version;
   await assert.rejects(resolve({finalDownload:'74497472'}),{code:'final_usage_not_bounded'});
   await assert.rejects(resolve({finalDownload:'74497761'}),{code:'final_usage_not_bounded'});
   const result = await resolve({expectedVersion:version});
   assert.equal(result.chargedBytes,'8388608');
   assert.equal(result.additionalBytes,'0');
   const again = await resolve({expectedVersion:version});
   assert.deepEqual(again,{...result,replayed:true});
   const g = await details();
   assert.equal(g.accounting_anomaly,true);
   // Stored under the ledger's own labels (migration 052); the audit below is not.
   assert.equal(g.upload_high,'74497760');
   assert.equal(g.download_high,'1000000');
   assert.equal((await f.pool.query('SELECT consumed_bytes::text FROM purchase_entitlements WHERE id=$1',[f.entitlement])).rows[0].consumed_bytes,'8388608');
   const audit = (await f.pool.query('SELECT final_upload::text,final_download::text,additional_bytes::text FROM network_operator_resolutions WHERE grant_id=$1',[f.grant.id])).rows;
   assert.deepEqual(audit,[{final_upload:'1000000',final_download:'74497760',additional_bytes:'0'}]);
   const next = await connectAgain();
   assert.equal(next.reserved_bytes,'5000000000');
   assert.equal((await f.pool.query('SELECT entitlement_id FROM access_grants WHERE id=$1',[next.id])).rows[0].entitlement_id,laterEntitlement);
 } finally {
   await f.pool.query('DELETE FROM access_grants WHERE entitlement_id=$1',[laterEntitlement]);
   await f.pool.query('DELETE FROM purchase_entitlements WHERE id=$1',[laterEntitlement]);
   await cleanupInvoiceEvidence(f.pool,{orderIds:[laterOrder]});
   await f.pool.query('DELETE FROM purchase_orders WHERE id=$1',[laterOrder]);
   await f.cleanup();
 }
});

// Every review below used to be refused for any counters an operator could
// enter, which left the customer unable to connect again.
const settle=async(f,upload,download)=>{
 const version=(await f.pool.query('SELECT review_version::text AS version FROM access_grants WHERE id=$1',[f.grant.id])).rows[0].version;
 return resolveNetworkReview(f.pool,f.grant.id,randomUUID(),randomUUID(),{...evidence(version),finalUpload:String(upload),finalDownload:String(download)});
};
const consumed=async f=>(await f.pool.query('SELECT consumed_bytes::text AS used FROM purchase_entitlements WHERE id=$1',[f.entitlement])).rows[0].used;
const databaseNow=async f=>(await f.pool.query('SELECT clock_timestamp() AS now')).rows[0].now.toISOString();

test('an operator can settle a held grant whose last packets passed its reservation',{skip:!url},async()=>{
 const f=await fixture(false,5000);
 try{
  await recordAccounting(f.pool,{...f.event,kind:'stop',upload:1000n,download:4500n});
  await f.pool.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'counter_review')",[f.customer,f.grant.id]);
  await f.fresh();
  await assert.rejects(settle(f,1000,4501),{code:'final_usage_not_bounded'},'only the recorded counters are accepted');
  const result=await settle(f,1000,4500);
  assert.equal(result.chargedBytes,'5000');assert.equal(await consumed(f),'5000');
  assert.equal((await f.pool.query('SELECT 1 FROM network_account_holds WHERE customer_id=$1',[f.customer])).rowCount,0);
 }finally{await f.cleanup();}
});

test('a lost Stop with an overrun can be settled only after accounting has been quiet',{skip:!url},async()=>{
 const f=await fixture(false,8388608);
 try{
  await recordAccounting(f.pool,{...f.event,kind:'interim',upload:1000000n,download:90000000n});
  await f.pool.query("UPDATE access_grants SET state='uncertain',accounting_anomaly=true WHERE id=$1",[f.grant.id]);
  await f.fresh();
  await assert.rejects(settle(f,1000000,90000000),{code:'final_usage_not_bounded'},'more usage may still arrive');
  await f.pool.query("UPDATE access_grants SET issued_at=now()-interval '10 minutes',accounting_started_at=now()-interval '10 minutes',last_accounting_at=now()-interval '3 minutes' WHERE id=$1",[f.grant.id]);
  await f.fresh();
  await assert.rejects(settle(f,1000000,89999999),{code:'final_usage_not_bounded'});
  assert.equal((await settle(f,1000000,90000000)).chargedBytes,'8388608');
  assert.equal(await consumed(f),'8388608');
 }finally{await f.cleanup();}
});

test('late usage on a bundle a later session finished charges only what is left',{skip:!url},async()=>{
 const f=await fixture(false,5000);
 try{
  await recordAccounting(f.pool,{...f.event,kind:'stop',upload:120n,download:240n});
  const now=await databaseNow(f);
  assert.equal((await reconcileGrant(f.pool,{...f.event,observationId:randomUUID(),observedAt:now,credentialRevokedAt:now,absent:true})).closed,true);
  const sessionId=`later-${randomUUID()}`,later=await issueGrant(f.pool,f.customer,f.site,f.nas,randomUUID(),sessionId);
  assert.equal(later.reserved_bytes,'4640');
  const context={grantId:later.id,siteId:f.site,nasId:f.nas,generation:later.generation,sessionId};
  await recordAccounting(f.pool,{...context,kind:'start',upload:0n,download:0n});
  await recordAccounting(f.pool,{...context,kind:'stop',upload:0n,download:4600n});
  const then=await databaseNow(f);
  assert.equal((await reconcileGrant(f.pool,{...context,observationId:randomUUID(),observedAt:then,credentialRevokedAt:then,absent:true})).closed,true);
  assert.equal(await consumed(f),'4960');
  assert.equal((await recordAccounting(f.pool,{...f.event,kind:'interim',upload:200n,download:400n})).state,'uncertain');
  await f.fresh();
  const result=await settle(f,200,400);
  assert.equal(result.additionalBytes,'40');assert.equal(await consumed(f),'5000','never past the bundle');
 }finally{await f.cleanup();}
});
test('a session to review names the bundle, the purchase time and its invoice when there is one',{skip:!url},async()=>{
 const f=await fixture(),app=Fastify(),path='/v1/admin/network/reviews?limit=100';
 registerNetworkAdmin(app,f.pool,async(request,reply,roles)=>{const role=request.headers['x-fixture-role'];if(!roles.includes(role)){reply.code(403).send({error:'forbidden'});return null;}return {staffId:randomUUID()};});
 const read=async()=>{const response=await app.inject({url:path,headers:{'x-fixture-role':'admin'}});assert.equal(response.statusCode,200,response.body);const rows=response.json().reviews.filter(row=>row.id===f.grant.id);assert.equal(rows.length,1);return rows[0];};
 try{
  assert.equal((await app.inject({url:path,headers:{'x-fixture-role':'agent'}})).statusCode,403);
  const bought=(await f.pool.query('SELECT order_id,purchased_at FROM purchase_entitlements WHERE id=$1',[f.entitlement])).rows[0],before=await read();
  assert.equal(before.bundleId,'mini');assert.equal(before.purchasedAt,bought.purchased_at.toISOString());assert.equal(before.invoiceNumber,null);assert.equal(before.cardSerial,null);
  const id=randomUUID(),number=`PFI-9${String(Date.now())}`;
  await f.pool.query("INSERT INTO paid_invoices(id,number,source_type,order_id,customer_id,issued_at,paid_at,currency,total_minor,simulation,snapshot) VALUES($1,$2,'digital',$3,$4,now(),now(),'USD',50,true,'{}')",[id,number,bought.order_id,f.customer]);
  assert.equal((await read()).invoiceNumber,number);
 }finally{await app.close();await cleanupInvoiceEvidence(f.pool,{customerIds:[f.customer]});await f.cleanup();}
});
test('one customer’s sessions to review stand together, the one with the hold last, and say how many are left',{skip:!url},async()=>{
 const f=await fixture(),other=await fixture(),single=await fixture(),actor=randomUUID(),app=Fastify();
 registerNetworkAdmin(app,f.pool,async()=>({staffId:actor}));
 // Two later sessions of the first customer, whose usage was never confirmed either.
 const later=[randomUUID(),randomUUID()];
 const read=async()=>{
  const ours=[f,other,single].map(one=>one.customer),rows=[];let offset=0;
  while(offset!==null){const page=(await app.inject({url:`/v1/admin/network/reviews?limit=100&offset=${offset}`})).json();rows.push(...page.reviews);offset=page.nextOffset;}
  return rows.filter(row=>ours.includes(row.customerId));
 };
 const settle=async(id,upload,download,key=randomUUID())=>{
  await f.pool.query('UPDATE access_grants SET absent_verified_at=clock_timestamp(),credential_fenced_at=issued_at WHERE id=$1',[id]);
  const version=(await f.pool.query('SELECT review_version::text AS version FROM access_grants WHERE id=$1',[id])).rows[0].version;
  const response=await app.inject({method:'POST',url:`/v1/admin/network/reviews/${id}/resolve`,headers:{'idempotency-key':key},payload:{...evidence(version),finalUpload:upload,finalDownload:download}});
  return {status:response.statusCode,...response.json()};
 };
 try{
  // The hold belongs to the customer's oldest session. Sorted by time alone it would come first.
  for(const [index,id] of later.entries())await f.pool.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,generation,reserved_bytes,state,issued_at,deadline,octet_labels_reversed,allowance_type,access_contract_version)
   SELECT $2,customer_id,entitlement_id,site_id,nas_id,$3,1000,'uncertain',issued_at+make_interval(mins=>$4),deadline,octet_labels_reversed,allowance_type,access_contract_version FROM access_grants WHERE id=$1`,[f.grant.id,id,randomUUID(),index+2]);
  await f.pool.query("UPDATE access_grants SET issued_at=issued_at-interval '20 minutes' WHERE customer_id=$1",[f.customer]);
  // Somebody else's session lies between them in time.
  await f.pool.query("UPDATE access_grants SET issued_at=issued_at-interval '19 minutes' WHERE id=$1",[other.grant.id]);
  await f.pool.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'counter_review') ON CONFLICT(customer_id) DO UPDATE SET grant_id=EXCLUDED.grant_id",[f.customer,f.grant.id]);
  const order=[...later,f.grant.id,other.grant.id,single.grant.id];
  assert.deepEqual((await read()).map(row=>row.id),order);
  assert.deepEqual((await read()).map(row=>row.customerOpenSessions),[3,3,3,1,1]);
  // The order of the list is the order that the service accepts.
  assert.deepEqual([await settle(f.grant.id,'120','240')].map(({status,error})=>[status,error]),[[409,'another_session_unresolved']]);
  const key=randomUUID(),first=await settle(order[0],'0','0',key);
  assert.deepEqual([first.status,first.state,first.customerOpenSessions],[200,'closed',2]);
  assert.deepEqual((await read()).map(row=>[row.id,row.customerOpenSessions]),[[order[1],2],[order[2],2],[order[3],1],[order[4],1]]);
  assert.equal((await settle(order[1],'0','0')).customerOpenSessions,1);
  const last=await settle(order[2],'120','240');
  assert.deepEqual([last.status,last.customerOpenSessions],[200,0]);
  assert.deepEqual((await read()).map(row=>row.id),order.slice(3));
 }finally{await app.close();await f.cleanup();await other.cleanup();await single.cleanup();}
});
