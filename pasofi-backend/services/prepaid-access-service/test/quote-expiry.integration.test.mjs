import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {beginProviderPayment,expireUnusedOrder} from '../dist/payments.js';

const url=process.env.PAMOFI_TEST_DATABASE_URL;
const eligibility={method:{active:true,code:'PZW211',currencies:['USD'],minimumAmount:1,maximumAmount:500},merchantEnabledCodes:new Set(['PZW211']),siteQualifiedCodes:new Set(['PZW211'])};
async function fixture(){
 const applicationName=`quote-expiry-${randomUUID()}`,pool=new pg.Pool({connectionString:url,max:10,application_name:applicationName});
 const order=randomUUID(),customer=randomUUID(),site=randomUUID();
 await pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode) VALUES($1,$2,$3,'flex',100,'USD',5000000000,604800,'awaiting_payment',now()+interval '15 minutes','checkout')",[order,customer,randomUUID()]);
 return {pool,order,customer,site,applicationName,cleanup:async()=>{
  await pool.query('DELETE FROM provider_payment_attempts WHERE order_id=$1',[order]);
  await cleanupInvoiceEvidence(pool,{orderIds:[order]});await pool.query('DELETE FROM purchase_orders WHERE id=$1',[order]);
  await pool.end();
 }};
}
test('unused quote expiry is owned, server-timed, durable and idempotent under concurrent retries',{skip:!url},async()=>{
 const f=await fixture();let calls=0;
 const adapter={provider:'pesepay',initiate:async()=>{calls++;return {state:'unknown'};},check:async()=>({state:'unknown'})};
 try{
  await assert.rejects(expireUnusedOrder(f.pool,randomUUID(),f.order),{code:'order_not_found'});
  await assert.rejects(expireUnusedOrder(f.pool,f.customer,f.order),{code:'quote_still_valid'});
  await f.pool.query("UPDATE purchase_orders SET quote_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1",[f.order]);
  const results=await Promise.all(Array.from({length:8},()=>expireUnusedOrder(f.pool,f.customer,f.order)));
  assert.equal(results.filter(r=>!r.replayed).length,1);
  assert.ok(results.every(r=>r.orderId===f.order&&r.state==='expired_unused'&&r.safeToRequote));
  assert.ok((await f.pool.query('SELECT expired_unused_at FROM purchase_orders WHERE id=$1',[f.order])).rows[0].expired_unused_at);
  // The fence survives changes to wall-clock eligibility, and also protects
  // older initiators which do not know about the new application-level guard.
  await f.pool.query("UPDATE purchase_orders SET quote_expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1",[f.order]);
  await assert.rejects(beginProviderPayment(f.pool,f.customer,f.order,randomUUID(),f.site,'PZW211',eligibility,adapter),{code:'order_not_payable'});
  await assert.rejects(f.pool.query("INSERT INTO provider_payment_attempts(id,order_id,customer_id,request_key,site_id,method_code,provider,state) VALUES($1,$2,$3,$4,$5,'PZW211','pesepay','initiating')",[randomUUID(),f.order,f.customer,randomUUID(),f.site]),{code:'23514',constraint:'no_payment_attempt_for_expired_unused_order'});
  assert.equal(calls,0);
  assert.equal((await f.pool.query('SELECT id FROM provider_payment_attempts WHERE order_id=$1',[f.order])).rowCount,0);
 }finally{await f.cleanup();}
});

test('initiation which commits first prevents quote disposal while its provider outcome is unknown',{skip:!url},async()=>{
 const f=await fixture();let enter,release,pending,calls=0;
 const entered=new Promise(resolve=>{enter=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 const adapter={provider:'pesepay',initiate:async()=>{calls++;enter();await gate;return {state:'unknown'};},check:async()=>({state:'unknown'})};
 try{
  pending=beginProviderPayment(f.pool,f.customer,f.order,randomUUID(),f.site,'PZW211',eligibility,adapter);
  await entered;
  await f.pool.query("UPDATE purchase_orders SET quote_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1",[f.order]);
  await assert.rejects(expireUnusedOrder(f.pool,f.customer,f.order),{code:'payment_attempt_exists'});
  release();assert.equal((await pending).state,'unknown');
  await assert.rejects(expireUnusedOrder(f.pool,f.customer,f.order),{code:'payment_attempt_exists'});
  await f.pool.query("UPDATE provider_payment_attempts SET state='failed' WHERE order_id=$1",[f.order]);
  await assert.rejects(expireUnusedOrder(f.pool,f.customer,f.order),{code:'payment_attempt_exists'});
  assert.equal((await f.pool.query('SELECT expired_unused_at FROM purchase_orders WHERE id=$1',[f.order])).rows[0].expired_unused_at,null);
  assert.equal(calls,1);
 }finally{release();if(pending)await pending.catch(()=>{});await f.cleanup();}
});

for (const closeQuote of [false, true]) test(
 `an initiation delayed past expiry cannot charge ${closeQuote ? 'after explicit quote closure' : 'after natural expiry'}`,
 {skip: !url}, async () => {
 const f=await fixture(),blocker=await f.pool.connect(),key=randomUUID();let pending,calls=0;
 const adapter={provider:'pesepay',initiate:async()=>{calls++;return {state:'unknown'};},check:async()=>({state:'unknown'})};
 try{
  await blocker.query('BEGIN');
  await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${f.customer}:${key}`]);
  pending=beginProviderPayment(f.pool,f.customer,f.order,key,f.site,'PZW211',eligibility,adapter).then(value=>({value}),error=>({error}));
  let waiter;
  const deadline=Date.now()+3000;
  while(!waiter&&Date.now()<deadline){
   waiter=(await f.pool.query("SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock' AND wait_event='advisory'",[f.applicationName])).rows[0];
   if(!waiter)await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.ok(waiter,'the old initiation transaction must already be waiting');
  // PostgreSQL now() is transaction-start time. Make the quote expired in real
  // time but still valid to that waiting transaction, without timing sleeps.
  const changed=await f.pool.query("UPDATE purchase_orders SET quote_expires_at=(SELECT xact_start+interval '1 microsecond' FROM pg_stat_activity WHERE pid=$2) WHERE id=$1 RETURNING quote_expires_at<=clock_timestamp() AS expired",[f.order,waiter.pid]);
  assert.equal(changed.rows[0].expired,true);
  if (closeQuote) assert.equal((await expireUnusedOrder(f.pool,f.customer,f.order)).safeToRequote,true);
  await blocker.query('COMMIT');
  const outcome=await pending;
  assert.equal(outcome.error?.code,'order_not_payable');
  assert.equal(calls,0);
  assert.equal((await f.pool.query('SELECT id FROM provider_payment_attempts WHERE order_id=$1',[f.order])).rowCount,0);
 }finally{await blocker.query('ROLLBACK');blocker.release();if(pending)await pending;await f.cleanup();}
});

test('a new checkout which waits on the order row sees its current deadline',{skip:!url},async()=>{
 const f=await fixture(),blocker=await f.pool.connect();let pending,calls=0;
 const adapter={provider:'pesepay',initiate:async()=>{calls++;return {state:'unknown'};},check:async()=>({state:'unknown'})};
 try{
  await f.pool.query("UPDATE purchase_orders SET quote_expires_at=clock_timestamp()+interval '1 second' WHERE id=$1",[f.order]);
  await blocker.query('BEGIN');await blocker.query('SELECT id FROM purchase_orders WHERE id=$1 FOR UPDATE',[f.order]);
  pending=beginProviderPayment(f.pool,f.customer,f.order,randomUUID(),f.site,'PZW211',eligibility,adapter).then(value=>({value}),error=>({error}));
  const deadline=Date.now()+5000;
  let waiting=false;
  while(!waiting && Date.now()<deadline){
   waiting=(await f.pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND wait_event_type='Lock') AS waiting",[f.applicationName])).rows[0].waiting;
   if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.ok(waiting,'the checkout must be blocked on the unchanged order row');
  await f.pool.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM (quote_expires_at-clock_timestamp()))::double precision)+0.01) FROM purchase_orders WHERE id=$1',[f.order]);
  await blocker.query('COMMIT');
  assert.equal((await pending).error?.code,'order_not_payable');
  assert.equal(calls,0);
 }finally{await blocker.query('ROLLBACK');blocker.release();if(pending)await pending;await f.cleanup();}
});

test('a customer can cancel an unpaid checkout before expiry only when every open intent is provably cancelled',{skip:!url},async()=>{
 const insertAttempt=async(f,state,reference)=>{const id=randomUUID();await f.pool.query("INSERT INTO provider_payment_attempts(id,order_id,customer_id,request_key,site_id,method_code,provider,state,provider_reference) VALUES($1,$2,$3,$4,$5,'STRIPE_CARD','stripe_test',$6,$7)",[id,f.order,f.customer,randomUUID(),f.site,state,reference]);return id;};
 const provider=outcome=>{const calls=[];return {calls,adapter:{provider:'stripe_test',initiate:async()=>({state:'unknown'}),check:async()=>({state:'pending',providerStatus:'requires_payment_method'}),cancelUnpaid:async terms=>{calls.push(terms);return outcome;}}};};
 // Without a provider attempt the quote closes at once.
 let f=await fixture();
 try{
  const result=await expireUnusedOrder(f.pool,f.customer,f.order,1,{providers:[],beforeExpiry:true});
  assert.deepEqual([result.state,result.safeToRequote,result.replayed],['expired_unused',true,false]);
 }finally{await f.cleanup();}
 // An intent the provider cancels is fenced, queued for reconciliation and closed.
 f=await fixture();
 try{
  const reference=`pi_${randomUUID().replaceAll('-','')}`,attempt=await insertAttempt(f,'pending',reference),{calls,adapter}=provider('canceled');
  const result=await expireUnusedOrder(f.pool,f.customer,f.order,1,{providers:[adapter],beforeExpiry:true});
  assert.equal(result.safeToRequote,true);
  assert.deepEqual(calls.map(c=>[c.referenceNumber,c.attemptId,c.orderId,c.customerId,c.siteId,c.methodCode,c.amountMinor,c.currency]),[[reference,attempt,f.order,f.customer,f.site,'STRIPE_CARD',100,'USD']]);
  assert.equal((await f.pool.query("SELECT state FROM payment_reconciliation_jobs WHERE attempt_id=$1",[attempt])).rows[0]?.state,'pending');
  assert.ok((await f.pool.query('SELECT expired_unused_at FROM purchase_orders WHERE id=$1',[f.order])).rows[0].expired_unused_at);
  assert.equal((await expireUnusedOrder(f.pool,f.customer,f.order,1,{providers:[adapter],beforeExpiry:true})).replayed,true);
  assert.equal(calls.length,1);
  await f.pool.query('DELETE FROM payment_reconciliation_jobs WHERE attempt_id=$1',[attempt]);
 }finally{await f.cleanup();}
 // An intent that may have taken money keeps the order open.
 f=await fixture();
 try{
  await insertAttempt(f,'pending',`pi_${randomUUID().replaceAll('-','')}`);const {adapter}=provider('in_progress');
  await assert.rejects(expireUnusedOrder(f.pool,f.customer,f.order,1,{providers:[adapter],beforeExpiry:true}),{code:'payment_in_progress'});
  assert.equal((await f.pool.query('SELECT expired_unused_at FROM purchase_orders WHERE id=$1',[f.order])).rows[0].expired_unused_at,null);
 }finally{await f.cleanup();}
 // An attempt without a known provider reference stays ambiguous.
 f=await fixture();
 try{
  await insertAttempt(f,'unknown',null);const {calls,adapter}=provider('canceled');
  await assert.rejects(expireUnusedOrder(f.pool,f.customer,f.order,1,{providers:[adapter],beforeExpiry:true}),{code:'payment_attempt_exists'});
  assert.equal(calls.length,0);
 }finally{await f.cleanup();}
});

test('customer cancellation calls the provider outside the order transaction and re-validates the order afterwards',{skip:!url},async()=>{
 const insertAttempt=async(f,state,reference)=>{const id=randomUUID();await f.pool.query("INSERT INTO provider_payment_attempts(id,order_id,customer_id,request_key,site_id,method_code,provider,state,provider_reference) VALUES($1,$2,$3,$4,$5,'STRIPE_CARD','stripe_test',$6,$7)",[id,f.order,f.customer,randomUUID(),f.site,state,reference]);return id;};
 const adapter=cancelUnpaid=>({provider:'stripe_test',initiate:async()=>({state:'unknown'}),check:async()=>({state:'pending',providerStatus:'requires_payment_method'}),cancelUnpaid});
 const closed=async f=>(await f.pool.query('SELECT expired_unused_at FROM purchase_orders WHERE id=$1',[f.order])).rows[0].expired_unused_at;
 // A single-connection pool proves no pooled connection, and NOWAIT proves no
 // order lock, is held while the provider is called.
 let f=await fixture();const single=new pg.Pool({connectionString:url,max:1,connectionTimeoutMillis:2000});
 try{
  const attempt=await insertAttempt(f,'pending',`pi_${randomUUID().replaceAll('-','')}`);let observed=false;
  const result=await expireUnusedOrder(single,f.customer,f.order,1,{providers:[adapter(async()=>{
   await single.query('SELECT id FROM purchase_orders WHERE id=$1 FOR UPDATE NOWAIT',[f.order]);observed=true;return 'canceled';
  })],beforeExpiry:true});
  assert.equal(observed,true);assert.deepEqual([result.state,result.replayed],['expired_unused',false]);assert.ok(await closed(f));
  assert.equal((await f.pool.query('SELECT state FROM payment_reconciliation_jobs WHERE attempt_id=$1',[attempt])).rows[0]?.state,'pending');
 }finally{await single.end();await f.cleanup();}
 // The cancelled attempt settles and a new payment starts while the provider
 // is called: the new attempt keeps the order open.
 f=await fixture();
 try{
  const first=await insertAttempt(f,'pending',`pi_${randomUUID().replaceAll('-','')}`);
  await assert.rejects(expireUnusedOrder(f.pool,f.customer,f.order,1,{providers:[adapter(async()=>{
   await f.pool.query("UPDATE provider_payment_attempts SET state='failed' WHERE id=$1",[first]);await insertAttempt(f,'initiating',null);return 'canceled';
  })],beforeExpiry:true}),{code:'payment_attempt_exists'});
  assert.equal(await closed(f),null);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM payment_reconciliation_jobs j JOIN provider_payment_attempts a ON a.id=j.attempt_id WHERE a.order_id=$1',[f.order])).rows[0].n,0);
 }finally{await f.cleanup();}
 // A concurrent request that closes the order first makes this one a replay.
 f=await fixture();
 try{
  await insertAttempt(f,'pending',`pi_${randomUUID().replaceAll('-','')}`);let nested=null,calls=0;
  const provider=adapter(async()=>{calls++;if(calls===1)nested=await expireUnusedOrder(f.pool,f.customer,f.order,1,{providers:[provider],beforeExpiry:true});return 'canceled';});
  const outer=await expireUnusedOrder(f.pool,f.customer,f.order,1,{providers:[provider],beforeExpiry:true});
  assert.equal(nested.replayed,false);assert.equal(outer.replayed,true);assert.equal(calls,2);assert.ok(await closed(f));
 }finally{await f.cleanup();}
});
