import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {SignJWT} from 'jose';
import pg from 'pg';
import {issueGrant,recordAccounting,reconcileGrant} from '../dist/grants.js';
import {registerRadiusInternal} from '../dist/radius-internal.js';
import {registerCustomerNetwork} from '../dist/network-lifecycle.js';
import {resolveNetworkReview} from '../dist/network-admin.js';
import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {phonesOn} from './fixtures/phones.mjs';

const url=process.env.PAMOFI_TEST_DATABASE_URL;
const maximum=(1n<<64n)-1n;
async function fixture(t,seconds=1800){
 const pool=new pg.Pool({connectionString:url,max:8}),customer=randomUUID(),site=randomUUID(),nas=randomUUID(),orders=[],entitlements=[];
 const env={APP_ENV:'demo',NODE_ENV:'development',PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',INTERNAL_RADIUS_ENABLED:'true',INTERNAL_NETWORK_SECRET:randomBytes(32).toString('hex'),PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:JSON.stringify([site])};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 t.after(async()=>{
  try{
   await pool.query('DELETE FROM network_account_holds WHERE customer_id=$1',[customer]);
   await pool.query('DELETE FROM network_operator_resolutions WHERE grant_id IN(SELECT id FROM access_grants WHERE customer_id=$1)',[customer]);
   await pool.query('DELETE FROM access_grants WHERE customer_id=$1',[customer]);
   await pool.query('DELETE FROM purchase_entitlements WHERE id=ANY($1::uuid[])',[entitlements]);
   await cleanupInvoiceEvidence(pool,{orderIds:orders});await pool.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[orders]);
  }finally{await pool.end();for(const[key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
 });
 async function purchase(mode='time_only',age=60){
  const order=randomUUID(),entitlement=randomUUID(),bytes=mode==='time_only'?null:'5000';orders.push(order);entitlements.push(entitlement);
  await pool.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,allowance_type)
   VALUES($1,$2,$3,'network-allowance-fixture',50,'USD',$4,$5,'payment_confirmed',now()+interval '15 minutes',$6)`,[order,customer,randomUUID(),bytes,seconds,mode]);
  await pool.query(`INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by,purchased_at,allowance_type)
   VALUES($1,$2,$3,'network-allowance-fixture',$4,$5,now()+interval '30 days',now()-make_interval(secs=>$6),$7)`,[entitlement,order,customer,bytes,seconds,age,mode]);
  return entitlement;
 }
 const entitlement=await purchase();
 const issue=(version=2,selectedSite=site,key=randomUUID(),sessionId=`timed-${randomUUID()}`)=>issueGrant(pool,customer,selectedSite,nas,key,sessionId,version);
 const event=grant=>({grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:grant.sessionId,kind:'start',upload:0n,download:0n});
 async function grant(){const sessionId=`timed-${randomUUID()}`,key=randomUUID();return {...await issue(2,site,key,sessionId),sessionId,key};}
 const evidence=grant=>{const time=new Date().toISOString();return {grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId:grant.sessionId,observationId:randomUUID(),observedAt:time,credentialRevokedAt:time,absent:true};};
 return {pool,customer,site,nas,entitlement,issue,event,grant,evidence,purchase,env};
}

test('time-only grants use null quota, preserve FIFO and reject legacy or unqualified access without selecting later data', {skip:!url},async t=>{
 const f=await fixture(t),later=await f.purchase('metered',0);
 await assert.rejects(f.issue(1),{code:'upgrade_required'});
 await assert.rejects(f.issue(2,randomUUID()),{code:'time_only_unavailable'});
 process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='false';await assert.rejects(f.issue(),{code:'time_only_unavailable'});
 assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM access_grants WHERE customer_id=$1',[f.customer])).rows[0].n,0);
 process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='true';
 const grant=await f.grant();
 assert.equal(grant.allowance_type,'time_only');assert.equal(grant.access_contract_version,2);assert.equal(grant.reserved_bytes,null);
 assert.equal(grant.deadline.getTime()-grant.issued_at.getTime(),1800000);
 const row=(await f.pool.query('SELECT entitlement_id FROM access_grants WHERE id=$1',[grant.id])).rows[0];assert.equal(row.entitlement_id,f.entitlement);
 const replay=await f.issue(2,f.site,grant.key,grant.sessionId);assert.equal(replay.id,grant.id);assert.equal(replay.deadline.getTime(),grant.deadline.getTime());
 await assert.rejects(f.issue(1,f.site,grant.key,grant.sessionId),{code:'idempotency_conflict'});
 for(const change of ['access_contract_version=1',"allowance_type='metered',reserved_bytes=5000",'reserved_bytes=1']){
  await assert.rejects(f.pool.query(`UPDATE access_grants SET ${change} WHERE id=$1`,[grant.id]),{code:'23514',constraint:'access_grant_allowance_immutable'});
 }
 for(const value of ['-1','0.5','NaN','Infinity','-Infinity']){
  await assert.rejects(f.pool.query('UPDATE access_grants SET charged_bytes=$2 WHERE id=$1',[grant.id,value]),{code:'23514',constraint:'access_grant_measured_usage'});
 }
 assert.equal((await f.pool.query('SELECT activated_at FROM purchase_entitlements WHERE id=$1',[f.entitlement])).rows[0].activated_at,null);
 await recordAccounting(f.pool,f.event(grant));
 assert.equal((await f.pool.query('SELECT activated_at FROM purchase_entitlements WHERE id=$1',[f.entitlement])).rows[0].activated_at.getTime(),grant.issued_at.getTime());
 assert.equal((await f.pool.query('SELECT activated_at FROM purchase_entitlements WHERE id=$1',[later])).rows[0].activated_at,null);
});

test('time-only accounting measures the full uint64 counter sum once and can settle while issuance is paused', {skip:!url},async t=>{
 const f=await fixture(t),grant=await f.grant(),start=f.event(grant),total=(maximum*2n).toString();
 await recordAccounting(f.pool,start);
 process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='false';process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED='false';
 const usage={...start,kind:'interim',upload:maximum,download:maximum};
 assert.deepEqual(await recordAccounting(f.pool,usage),{state:'active',chargedBytes:total});
 assert.deepEqual(await recordAccounting(f.pool,usage),{state:'active',chargedBytes:total});
 const stored=(await f.pool.query('SELECT charged_bytes::text,accounting_anomaly,disconnect_requested_at FROM access_grants WHERE id=$1',[grant.id])).rows[0];
 assert.deepEqual(stored,{charged_bytes:total,accounting_anomaly:false,disconnect_requested_at:null});
 assert.equal((await f.pool.query('SELECT consumed_bytes::text FROM purchase_entitlements WHERE id=$1',[f.entitlement])).rows[0].consumed_bytes,total);
 assert.equal((await recordAccounting(f.pool,{...usage,kind:'stop'})).state,'uncertain');
 assert.equal((await reconcileGrant(f.pool,f.evidence(grant))).closed,true);
 assert.deepEqual(await recordAccounting(f.pool,{...usage,kind:'stop'}),{state:'closed',chargedBytes:total});
 const app=Fastify();registerCustomerNetwork(app,f.pool,true,async()=>f.customer,()=>true);t.after(()=>app.close());
 const session=await app.inject({url:'/v1/network/session'});assert.equal(session.statusCode,200);assert.equal(session.json().session,null);
 assert.equal((await app.inject({method:'POST',url:'/v1/network/disconnect',payload:{grantId:grant.id}})).statusCode,200);
});

test('operator time-only settlement retains independent proof and stale-review fences without clipping final measured traffic', {skip:!url},async t=>{
 const f=await fixture(t),grant=await f.grant(),start=f.event(grant),actor=randomUUID(),key=randomUUID();
 await recordAccounting(f.pool,start);
 await recordAccounting(f.pool,{...start,kind:'interim',upload:1n});
 await recordAccounting(f.pool,{...start,kind:'interim',upload:0n});
 const version=async()=>(await f.pool.query('SELECT review_version::text AS version FROM access_grants WHERE id=$1',[grant.id])).rows[0].version;
 const input=async()=>({expectedVersion:await version(),finalUpload:maximum.toString(),finalDownload:maximum.toString(),reason:'Synthetic verified final router counters',evidenceReference:'synthetic-time-only-final-counter-proof'});
 await assert.rejects(resolveNetworkReview(f.pool,grant.id,actor,key,await input()),{code:'fresh_independent_absence_required'});
 const stale=await input();await reconcileGrant(f.pool,f.evidence(grant));
 assert.equal(await version(),stale.expectedVersion,'refreshing independent absence must not invalidate an unchanged review');
 await recordAccounting(f.pool,{...start,kind:'interim',upload:2n});
 await assert.rejects(resolveNetworkReview(f.pool,grant.id,actor,key,stale),{code:'stale_review'});
 await reconcileGrant(f.pool,f.evidence(grant));
 const current=await input();process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='false';
 const outcomes=await Promise.all(Array.from({length:3},()=>resolveNetworkReview(f.pool,grant.id,actor,key,current)));
 assert.equal(outcomes.filter(item=>!item.replayed).length,1);
 assert.ok(outcomes.every(item=>item.chargedBytes===(maximum*2n).toString()&&item.additionalBytes===(maximum*2n-2n).toString()));
 const saved=(await f.pool.query('SELECT additional_bytes::text FROM network_operator_resolutions WHERE grant_id=$1',[grant.id])).rows[0];assert.equal(saved.additional_bytes,(maximum*2n-2n).toString());
 assert.equal((await f.pool.query('SELECT consumed_bytes::text FROM purchase_entitlements WHERE id=$1',[f.entitlement])).rows[0].consumed_bytes,(maximum*2n).toString());
});

test('time-only regression and late usage still block reconnection until verified reconciliation', {skip:!url},async t=>{
 const f=await fixture(t),grant=await f.grant(),start=f.event(grant);
 await recordAccounting(f.pool,start);await recordAccounting(f.pool,{...start,kind:'stop',upload:100n});
 assert.equal((await reconcileGrant(f.pool,f.evidence(grant))).closed,true);
 assert.equal((await recordAccounting(f.pool,{...start,kind:'interim',upload:101n})).state,'uncertain');
 // Where several phones may share a bundle no account hold is set: this one phone keeps its place until staff settle it.
 assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM network_account_holds WHERE customer_id=$1',[f.customer])).rows[0].n,phonesOn?0:1);
 await assert.rejects(f.issue(),{code:phonesOn?'session_pending_or_active':'accounting_review_required'});
 assert.equal((await f.pool.query('SELECT consumed_bytes::text FROM purchase_entitlements WHERE id=$1',[f.entitlement])).rows[0].consumed_bytes,'100','late contradictory traffic remains explicit review evidence, not an unproven second debit');
});

test('the versioned ledger route requires its own signed grant scope and keeps accounting live after a time-only pause', {skip:!url},async t=>{
 const f=await fixture(t,2592000),app=Fastify();registerRadiusInternal(app,f.pool,true);t.after(()=>app.close());
 const token=scope=>new SignJWT({scope}).setProtectedHeader({alg:'HS256'}).setIssuer('network').setSubject('network').setAudience('prepaid-access').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(f.env.INTERNAL_NETWORK_SECRET));
 const body={customerId:f.customer,siteId:f.site,nasId:f.nas,requestKey:randomUUID(),sessionId:`v2-${randomUUID()}`};
 const post=async(path,payload,scope)=>app.inject({method:'POST',url:path,payload,headers:{authorization:`Bearer ${await token(scope)}`}});
 assert.equal((await post('/internal/v2/radius/grants',body,'radius:grant')).statusCode,403);
 assert.equal((await post('/internal/v1/radius/grants',body,'radius:grant:v2')).statusCode,403);
 const legacy=await post('/internal/v1/radius/grants',body,'radius:grant');assert.equal(legacy.statusCode,409);assert.equal(legacy.json().error,'upgrade_required');
 const allowed=await post('/internal/v2/radius/grants',body,'radius:grant:v2');assert.equal(allowed.statusCode,200);const grant=allowed.json();
 assert.equal(grant.contractVersion,2);assert.equal(grant.allowanceType,'time_only');assert.equal(grant.reservedBytes,null);
 assert.equal(Date.parse(grant.deadline)-Date.parse(grant.issuedAt),86400000,'long bundles retain the existing one-day per-session deadline cap');
 process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='false';
 assert.equal((await post('/internal/v2/radius/grants',body,'radius:grant:v2')).json().error,'time_only_unavailable');
 const accounting={grantId:grant.grantId,siteId:f.site,nasId:f.nas,generation:grant.generation,sessionId:body.sessionId,kind:'start',clientUpload:'0',clientDownload:'0'};
 const received=await post('/internal/v1/radius/accounting',accounting,'radius:account');assert.equal(received.statusCode,200);assert.deepEqual(received.json(),{state:'active',chargedBytes:'0'});
});
