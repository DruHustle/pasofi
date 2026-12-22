import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import pg from 'pg';
import {issueGrant,recordAccounting,reconcileGrant} from '../dist/grants.js';
import {registerNetworkAdmin,resolveNetworkReview} from '../dist/network-admin.js';
const url=process.env.PAMOFI_TEST_DATABASE_URL;

// A session that is open while the direction fix deploys. Migration 052 marks
// its grant as reversed; the old ledger stored the customer's download under
// upload. Later accounting arrives in the customer's direction.
test('a grant recorded before the direction fix settles without an anomaly and reviews show the customer direction',{skip:!url},async()=>{
 const pool=new pg.Pool({connectionString:url,max:4}),customer=randomUUID(),order=randomUUID(),entitlement=randomUUID(),site=randomUUID(),nas=randomUUID(),actor=randomUUID();
 const app=Fastify();
 registerNetworkAdmin(app,pool,async()=>({staffId:actor}));
 const row=async id=>(await pool.query(`SELECT state,accounting_anomaly,charged_bytes::text AS charged,upload_high::text AS upload,download_high::text AS download,
   stop_upload::text,stop_download::text,review_version::text AS version FROM access_grants WHERE id=$1`,[id])).rows[0];
 try{
  await pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at) VALUES($1,$2,$3,'flex',100,'USD',5000000000,604800,'payment_confirmed',now()+interval '15 minutes')",[order,customer,randomUUID()]);
  await pool.query("INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by) VALUES($1,$2,$3,'flex',5000000000,604800,now()+interval '1 day')",[entitlement,order,customer]);
  const grant=await issueGrant(pool,customer,site,nas,randomUUID(),`cutover-${randomUUID()}`);
  assert.equal((await pool.query('SELECT octet_labels_reversed FROM access_grants WHERE id=$1',[grant.id])).rows[0].octet_labels_reversed,true,
   'new grants keep the labels the previous release reads, so a rollback cannot charge an open session twice');
  const sessionId=(await pool.query('SELECT accounting_session_id FROM access_grants WHERE id=$1',[grant.id])).rows[0].accounting_session_id;
  const event={grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId};
  await recordAccounting(pool,{...event,kind:'start',upload:0n,download:0n});
  // G0 grant 9e77f361: bytes-in 588,563 and bytes-out 11,708,394.
  await recordAccounting(pool,{...event,kind:'interim',upload:588563n,download:11708394n});
  const {version:_before,...before}=await row(grant.id);
  assert.deepEqual(before,{state:'active',accounting_anomaly:false,charged:'12296957',upload:'11708394',download:'588563',stop_upload:null,stop_download:null},
   'the row keeps the labels the previous ledger used');

  const interim=await recordAccounting(pool,{...event,kind:'interim',upload:600000n,download:11800000n});
  assert.deepEqual(interim,{state:'active',chargedBytes:'12400000'});
  const stopped=await recordAccounting(pool,{...event,kind:'stop',upload:600000n,download:11800000n});
  assert.equal(stopped.chargedBytes,'12400000');
  let g=await row(grant.id);
  assert.equal(g.accounting_anomaly,false,'no counter appears to go backwards');
  assert.deepEqual([g.upload,g.download,g.stop_upload,g.stop_download],['11800000','600000','11800000','600000']);
  const observedAt=new Date().toISOString();
  assert.equal((await reconcileGrant(pool,{...event,observationId:randomUUID(),observedAt,credentialRevokedAt:observedAt,absent:true})).closed,true);
  assert.equal((await pool.query('SELECT consumed_bytes::text FROM purchase_entitlements WHERE id=$1',[entitlement])).rows[0].consumed_bytes,'12400000');

  // One more upload byte after the final Stop is an incident for review.
  assert.equal((await recordAccounting(pool,{...event,kind:'interim',upload:600001n,download:11800000n})).state,'uncertain');
  const late=(await pool.query("SELECT detail FROM grant_reconciliation_events WHERE grant_id=$1 AND kind='late_usage'",[grant.id])).rows;
  assert.deepEqual(late.map(item=>item.detail),[{upload:'11800000',download:'600001'}],'late usage follows the grant labels');
  let review,offset=0;
  while(!review&&offset!==null){
   const page=await app.inject({url:`/v1/admin/network/reviews?limit=100&offset=${offset}`});
   assert.equal(page.statusCode,200);
   review=page.json().reviews.find(item=>item.id===grant.id);offset=page.json().nextOffset;
  }
  assert.ok(review,'the reopened grant is listed for review');
  assert.equal(review.uploadHigh,'600001');assert.equal(review.downloadHigh,'11800000');
  assert.equal(Object.hasOwn(review,'labelsReversed'),false);

  await pool.query('UPDATE access_grants SET absent_verified_at=clock_timestamp(),credential_fenced_at=issued_at WHERE id=$1',[grant.id]);
  const version=(await row(grant.id)).version;
  const resolution=(finalUpload,finalDownload)=>({expectedVersion:version,finalUpload,finalDownload,reason:'Verified final counters from the router session record',evidenceReference:'evidence-direction-cutover-001'});
  await assert.rejects(resolveNetworkReview(pool,grant.id,actor,randomUUID(),resolution('11800000','600001')),{code:'final_usage_not_bounded'},
   'the form takes the customer direction, not the stored labels');
  const resolved=await resolveNetworkReview(pool,grant.id,actor,randomUUID(),resolution('600001','11800000'));
  assert.deepEqual([resolved.state,resolved.chargedBytes,resolved.additionalBytes],['closed','12400001','1']);
  g=await row(grant.id);
  assert.deepEqual([g.upload,g.download],['11800000','600001']);
  const audit=(await pool.query('SELECT final_upload::text,final_download::text FROM network_operator_resolutions WHERE grant_id=$1',[grant.id])).rows;
  assert.deepEqual(audit,[{final_upload:'600001',final_download:'11800000'}],'operator records use the customer direction');
 }finally{
  await app.close();
  await pool.query('DELETE FROM network_account_holds WHERE customer_id=$1',[customer]);
  await pool.query('DELETE FROM network_operator_resolutions WHERE grant_id IN (SELECT id FROM access_grants WHERE customer_id=$1)',[customer]);
  await pool.query('DELETE FROM access_grants WHERE customer_id=$1',[customer]);
  await pool.query('DELETE FROM purchase_entitlements WHERE id=$1',[entitlement]);
  await cleanupInvoiceEvidence(pool,{orderIds:[order]});
  await pool.query('DELETE FROM purchase_orders WHERE id=$1',[order]);
  await pool.end();
 }
});
