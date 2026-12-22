import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import pg from 'pg';
import { buildApp } from '../dist/app.js';
const url=process.env.PAMOFI_TEST_DATABASE_URL;
const secret='DEMO_ONLY_network_test_key_0123456789abcdef';
async function token(scope,issuer='network',expiry='15s') {
 return new SignJWT({scope}).setProtectedHeader({alg:'HS256'}).setIssuer(issuer).setSubject('network').setAudience('prepaid-access').setIssuedAt().setExpirationTime(expiry).sign(new TextEncoder().encode(secret));
}
test('lab authority requires a scoped network token and durably binds accounting', {skip:!url}, async()=>{
 const env={...process.env};Object.assign(process.env,{DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',INTERNAL_RADIUS_ENABLED:'true',PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',INTERNAL_NETWORK_SECRET:secret});
 const app=buildApp(),pool=new pg.Pool({connectionString:url});
 const customer=randomUUID(),order=randomUUID(),entitlement=randomUUID(),site=randomUUID(),nas=randomUUID(),requestKey=randomUUID(),sessionId='LAB-SESSION-1';
 const grantBody={customerId:customer,siteId:site,nasId:nas,requestKey,sessionId};
 const grantToken=await token('radius:grant'),accountToken=await token('radius:account');
 const post=(url,payload,authorization)=>app.inject({method:'POST',url,payload,headers:authorization?{authorization:`Bearer ${authorization}`}:{}});
 try {
  await pool.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at) VALUES($1,$2,$3,'flex',100,'USD',5000000000,604800,'payment_confirmed',now()+interval '15 minutes')`,[order,customer,randomUUID()]);
  await pool.query(`INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by) VALUES($1,$2,$3,'flex',5000000000,604800,now()+interval '30 days')`,[entitlement,order,customer]);
  assert.equal((await post('/internal/v1/radius/grants',grantBody)).statusCode,401);
  assert.equal((await post('/internal/v1/radius/grants',grantBody,await token('radius:grant','forged'))).statusCode,401);
  assert.equal((await post('/internal/v1/radius/grants',grantBody,await token('radius:grant','network','-1s'))).statusCode,401);
  assert.equal((await post('/internal/v1/radius/grants',grantBody,accountToken)).statusCode,403);
  const created=await post('/internal/v1/radius/grants',grantBody,grantToken);assert.equal(created.statusCode,200);
  const grant=created.json();assert.equal(grant.reservedBytes,'5000000000');
  process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED='false';
  assert.equal((await post('/internal/v1/radius/grants',grantBody,grantToken)).statusCode,404,'paused customer service blocks new grants');
  process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED='true';
  const replay=await post('/internal/v1/radius/grants',grantBody,grantToken);assert.equal(replay.json().grantId,grant.grantId);assert.equal(replay.json().deadline,grant.deadline);
  assert.equal((await post('/internal/v1/radius/grants',{...grantBody,sessionId:'OTHER'},grantToken)).statusCode,409);
  async function assertReplayUnavailable() {
   const retry=await post('/internal/v1/radius/grants',grantBody,grantToken);
   assert.equal(retry.statusCode,409);
   assert.deepEqual(retry.json(),{error:'grant_not_replayable'});
  }
  // A valid temporary credential must not restore its original quota if the
  // bound purchase has since expired, lost allowance, or been revoked.
  await pool.query("UPDATE purchase_entitlements SET start_by=now()-interval '1 second' WHERE id=$1",[entitlement]);
  await assertReplayUnavailable();
  await pool.query("UPDATE purchase_entitlements SET start_by=now()+interval '1 day',consumed_bytes=1 WHERE id=$1",[entitlement]);
  await assertReplayUnavailable();
  await pool.query('UPDATE purchase_entitlements SET consumed_bytes=0,revoked_at=now() WHERE id=$1',[entitlement]);
  await assertReplayUnavailable();
  await pool.query('UPDATE purchase_entitlements SET revoked_at=NULL WHERE id=$1',[entitlement]);
  const event={grantId:grant.grantId,siteId:site,nasId:nas,generation:grant.generation,sessionId,kind:'start',clientUpload:'10',clientDownload:'4294967296'};
  const {clientUpload:_upload,clientDownload:_download,...context}=event;
  const counters=async()=>(await pool.query('SELECT upload_high::text AS upload,download_high::text AS download,octet_labels_reversed AS reversed FROM access_grants WHERE id=$1',[grant.grantId])).rows[0];
  assert.equal((await post('/internal/v1/radius/accounting',event,grantToken)).statusCode,403);
  assert.equal((await post('/internal/v1/radius/accounting',{...event,sessionId:'OTHER'},accountToken)).statusCode,409);
  assert.equal((await post('/internal/v1/radius/accounting',{...event,clientDownload:'18446744073709551616'},accountToken)).statusCode,409);
  assert.equal((await post('/internal/v1/radius/accounting',{...event,upload:'10',download:'4294967296'},accountToken)).statusCode,400,'one counter pair only');
  process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED='false';
  const first=await post('/internal/v1/radius/accounting',event,accountToken);assert.equal(first.statusCode,200,'accounting remains available while customer authentication is paused');
  process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED='true';assert.equal(first.json().chargedBytes,'4294967306');
  await assertReplayUnavailable();
  const duplicate=await post('/internal/v1/radius/accounting',event,accountToken);assert.equal(duplicate.json().chargedBytes,'4294967306');
  assert.equal((await pool.query('SELECT consumed_bytes::text FROM purchase_entitlements WHERE id=$1',[entitlement])).rows[0].consumed_bytes,'4294967306');
  assert.deepEqual(await counters(),{upload:'4294967296',download:'10',reversed:true},'new grants keep the labels the previous release reads');
  // A network service from before the direction fix sends Acct-Output as upload.
  const legacy=await post('/internal/v1/radius/accounting',{...context,kind:'interim',upload:'4294967300',download:'12'},accountToken);
  assert.equal(legacy.statusCode,200);assert.equal(legacy.json().chargedBytes,'4294967312');
  assert.deepEqual(await counters(),{upload:'4294967300',download:'12',reversed:true});
  assert.equal((await pool.query('SELECT accounting_anomaly FROM access_grants WHERE id=$1',[grant.grantId])).rows[0].accounting_anomaly,false);
  const queued = async () => {
   const pending = await post('/internal/v1/radius/reconcile/pending', {}, await token('radius:reconcile'));
   assert.equal(pending.statusCode, 200);
   return pending.json().grants.some(row => row.grantId === grant.grantId);
  };
  assert.equal(await queued(), false, 'a fresh grant with paid data remaining stays connected');
  const exhausted = {...event, kind:'interim', clientUpload:'12', clientDownload:'4999999988'};
  const finalUsage = await post('/internal/v1/radius/accounting', exhausted, accountToken);
  assert.equal(finalUsage.json().chargedBytes, grant.reservedBytes);
  assert.equal(await queued(), true, 'exhaustion schedules router disconnect before a Stop or timeout');
  const disconnectTime = async () => (await pool.query(
   'SELECT disconnect_requested_at::text AS requested FROM access_grants WHERE id=$1', [grant.grantId]
  )).rows[0].requested;
  const requested = await disconnectTime();
  assert.ok(requested);
  await post('/internal/v1/radius/accounting', exhausted, accountToken);
  assert.equal(await disconnectTime(), requested, 'duplicate accounting preserves the original cutoff request');
  await pool.query('UPDATE access_grants SET disconnect_requested_at=NULL WHERE id=$1', [grant.grantId]);
  assert.equal(await queued(), true, 'already exhausted grants from previous builds are picked up');
  process.env.APP_ENV='production';const production=buildApp();try{assert.equal((await production.inject({method:'POST',url:'/internal/v1/radius/grants',payload:grantBody,headers:{authorization:`Bearer ${grantToken}`}})).statusCode,404);}finally{await production.close();}
 }finally{
  await app.close();await pool.query('DELETE FROM access_grants WHERE customer_id=$1',[customer]);await pool.query('DELETE FROM purchase_entitlements WHERE id=$1',[entitlement]);await cleanupInvoiceEvidence(pool,{orderIds:[order]});await pool.query('DELETE FROM purchase_orders WHERE id=$1',[order]);await pool.end();
  for(const key of ['DATABASE_URL','APP_ENV','NODE_ENV','INTERNAL_RADIUS_ENABLED','PAMOFI_CUSTOMER_NETWORK_ENABLED','INTERNAL_NETWORK_SECRET']) {if(env[key]===undefined) delete process.env[key];else process.env[key]=env[key];}
 }
});
