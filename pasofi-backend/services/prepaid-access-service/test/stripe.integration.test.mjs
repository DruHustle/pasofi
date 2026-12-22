import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {StripeAdapter,enqueueStripeEvent,stripePresentation} from '../dist/stripe.js';
import {beginProviderPayment,expireUnusedOrder,reconcileProviderPayment,retryDeferredInvoices} from '../dist/payments.js';
import {saveOrderInvoiceIntent} from '../dist/invoices.js';
import {createPaymentMaintenance,processPaymentReconciliation} from '../dist/payment-reconciliation.js';
import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';

const url=process.env.PAMOFI_TEST_DATABASE_URL;
const eligibility={method:{active:true,code:'STRIPE_CARD',currencies:['USD'],minimumAmount:'0.50',maximumAmount:'999999.99'},merchantEnabledCodes:new Set(['STRIPE_CARD']),siteQualifiedCodes:new Set(['STRIPE_CARD'])};
async function fixture(){
 const pool=new pg.Pool({connectionString:url,max:10}),customer=randomUUID(),site=randomUUID(),order=randomUUID(),key=randomUUID();
 await pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode) VALUES($1,$2,$3,'flex',500,'USD',5000000000,604800,'awaiting_payment',now()+interval '15 minutes','checkout')",[order,customer,randomUUID()]);
 const config={secretKey:'synthetic',publishableKey:'synthetic-publishable',webhookSecret:'synthetic-webhook',accountId:'acct_SyntheticMerchant123',country:'GB',live:false,siteIds:new Set([site]),applePayMerchantId:null,googlePay:false};
 const intents=new Map(),calls=[],cancels=[];let lostResponse=false;
 const client={accounts:{retrieve:async()=>({id:config.accountId,country:'GB',charges_enabled:true})},paymentIntents:{
  create:async(body,options)=>{
   calls.push(options.idempotencyKey);
   if(!intents.has(options.idempotencyKey))intents.set(options.idempotencyKey,{id:`pi_${randomUUID().replaceAll('-','')}`,object:'payment_intent',amount:body.amount,amount_received:0,currency:body.currency,livemode:false,capture_method:'automatic',payment_method_types:['card'],status:'requires_payment_method',metadata:body.metadata,latest_charge:null});
   const value=intents.get(options.idempotencyKey);value.client_secret=`${value.id}_secret_SYNTHETIC`;
   if(lostResponse)throw Error('synthetic connection lost after Stripe accepted creation');
   return value;
  },retrieve:async(reference)=>{const found=[...intents.values()].find(i=>i.id===reference);if(!found)throw Error('not found');return found;},
  cancel:async(reference,body,options)=>{
   const found=[...intents.values()].find(i=>i.id===reference);if(!found)throw Error('not found');
   cancels.push({reference,reason:body.cancellation_reason,key:options.idempotencyKey,status:found.status});
   if(!['requires_payment_method','requires_confirmation','requires_action'].includes(found.status))throw Error('unexpected synthetic cancellation');
   found.status='canceled';return found;
  }
 }};
 const adapter=new StripeAdapter(config,client);
 function succeed(){const value=[...intents.values()][0];value.status='succeeded';value.amount_received=500;value.latest_charge={id:'ch_SyntheticCharge123',payment_intent:value.id,amount:500,currency:'usd',livemode:false,paid:true,captured:true,refunded:false,amount_refunded:0,disputed:false};return value;}
 function event(type='payment_intent.succeeded'){const value=[...intents.values()][0];return {id:`evt_${randomUUID().replaceAll('-','')}`,type,livemode:false,data:{object:{id:value.id}}};}
 async function start(){return beginProviderPayment(pool,customer,order,key,site,'STRIPE_CARD',eligibility,adapter);}
 async function cleanup(){
  const references=[...intents.values()].map(i=>i.id);await pool.query('DELETE FROM stripe_webhook_events WHERE provider_reference=ANY($1::text[])',[references]);
  await pool.query('DELETE FROM payment_reviews WHERE order_id=$1',[order]);await pool.query('DELETE FROM verified_charges WHERE order_id=$1',[order]);
  await pool.query('DELETE FROM purchase_entitlements WHERE order_id=$1',[order]);await pool.query('DELETE FROM provider_payment_attempts WHERE order_id=$1',[order]);
  await cleanupInvoiceEvidence(pool,{orderIds:[order]});await pool.query('DELETE FROM purchase_orders WHERE id=$1',[order]);await pool.end();
 }
 return {pool,customer,site,order,key,adapter,intents,calls,cancels,start,succeed,event,cleanup,loseResponse:value=>{lostResponse=value;}};
}

test('Stripe concurrent retry, duplicate webhook and reordered delivery fulfill one original purchase',{skip:!url},async()=>{
 const f=await fixture();try{
  const starts=await Promise.all(Array.from({length:5},()=>f.start()));const attempt=starts[0].attemptId;
  assert.equal(new Set(starts.map(r=>r.attemptId)).size,1);assert.equal(f.intents.size,1);assert.equal(new Set(f.calls).size,1);
  const createsBeforeRecovery=f.calls.length;
  const own=await stripePresentation(f.pool,f.customer,attempt,f.adapter);assert.ok(own?.clientSecret);
  assert.equal(await stripePresentation(f.pool,randomUUID(),attempt,f.adapter),null,'another customer cannot obtain the client secret');
  const dequalified=new StripeAdapter({...f.adapter.config,siteIds:new Set()},f.adapter.client);
  const recovered=await stripePresentation(f.pool,f.customer,attempt,dequalified);
  assert.equal(recovered?.clientSecret,own?.clientSecret,'a previously created, customer-bound intent remains recoverable after new-sale qualification is withdrawn');
  assert.equal(f.calls.length,createsBeforeRecovery,'recovery must not create a replacement Stripe intent');
  f.succeed();const event=f.event();await Promise.all(Array.from({length:5},()=>enqueueStripeEvent(f.pool,f.adapter,event)));
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM stripe_webhook_events WHERE event_id=$1',[event.id])).rows[0].n,1);
  assert.equal((await f.pool.query('SELECT requested_version::text AS n FROM payment_reconciliation_jobs WHERE attempt_id=$1',[attempt])).rows[0].n,'2');
  const outcomes=await Promise.all(Array.from({length:5},()=>reconcileProviderPayment(f.pool,attempt,f.adapter)));assert.ok(outcomes.every(r=>r.state==='fulfilled'));
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM purchase_entitlements WHERE order_id=$1',[f.order])).rows[0].n,1);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM verified_charges WHERE order_id=$1',[f.order])).rows[0].n,1);
  await enqueueStripeEvent(f.pool,f.adapter,f.event('payment_intent.payment_failed'));
  assert.equal((await reconcileProviderPayment(f.pool,attempt,f.adapter)).state,'fulfilled','an older failure event cannot reverse current verified success');
  assert.equal(await stripePresentation(f.pool,f.customer,attempt,f.adapter),null,'a paid intent cannot be presented for a second payment');
 }finally{await f.cleanup();}
});

test('creation event recovers an unpaid checkout while the original Stripe response is lost', {skip: !url}, async () => {
 const f = await fixture();
 try {
  const create = f.adapter.client.paymentIntents.create;
  f.adapter.client.paymentIntents.create = async (body, options) => {
   await create(body, options);
   const event = f.event('payment_intent.created');
   await enqueueStripeEvent(f.pool, f.adapter, event);
   await enqueueStripeEvent(f.pool, f.adapter, event);
   throw Error('response lost after creation');
  };
  const started = await f.start();
  assert.equal(started.state, 'pending');
  const presentation = await stripePresentation(f.pool, f.customer, started.attemptId, f.adapter);
  assert.equal(presentation?.clientSecret, [...f.intents.values()][0].client_secret);
  assert.equal(await stripePresentation(f.pool, randomUUID(), started.attemptId, f.adapter), null);
  assert.equal((await reconcileProviderPayment(f.pool, started.attemptId, f.adapter)).state, 'pending');
  assert.equal((await f.pool.query('SELECT id FROM purchase_entitlements WHERE order_id=$1', [f.order])).rowCount, 0);
  assert.equal((await f.start()).attemptId, started.attemptId);
  assert.equal(f.calls.length, 1);
  f.succeed();
  await enqueueStripeEvent(f.pool, f.adapter, f.event());
  assert.equal((await reconcileProviderPayment(f.pool, started.attemptId, f.adapter)).state, 'fulfilled');
  assert.equal((await f.pool.query('SELECT id FROM paid_invoices WHERE order_id=$1', [f.order])).rowCount, 1);
 } finally {
  await f.cleanup();
 }
});

test('an expired quote preserves an uncertain Stripe attempt for webhook recovery without another create call',{skip:!url},async()=>{
 const f=await fixture();
 try{
  f.loseResponse(true);
  const started=await f.start();
  assert.equal(started.state,'unknown');
  await f.pool.query("UPDATE purchase_orders SET quote_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.order]);
  const uncertain=await f.start();
  assert.equal(uncertain.attemptId,started.attemptId);assert.equal(uncertain.state,'unknown');
  assert.equal(f.calls.length,1);
  assert.equal(await stripePresentation(f.pool,f.customer,started.attemptId,f.adapter),null);
  await enqueueStripeEvent(f.pool,f.adapter,f.event('payment_intent.created'));
  const known=await f.start();
  assert.equal(known.attemptId,started.attemptId);assert.equal(known.state,'pending');
  assert.ok((await stripePresentation(f.pool,f.customer,known.attemptId,f.adapter))?.clientSecret);
  assert.equal(f.calls.length,1);
  f.succeed();await enqueueStripeEvent(f.pool,f.adapter,f.event());
  assert.equal((await reconcileProviderPayment(f.pool,started.attemptId,f.adapter)).state,'fulfilled');
 }finally{await f.cleanup();}
});

test('verified webhook recovers the original Stripe reference after a lost create response without creating another intent',{skip:!url},async()=>{
 const f=await fixture();try{
  f.loseResponse(true);const started=await f.start();assert.equal(started.state,'unknown');assert.equal(f.intents.size,1);
  assert.equal((await f.pool.query('SELECT provider_reference FROM provider_payment_attempts WHERE id=$1',[started.attemptId])).rows[0].provider_reference,null);
  f.succeed();await enqueueStripeEvent(f.pool,f.adapter,f.event());
  assert.equal((await reconcileProviderPayment(f.pool,started.attemptId,f.adapter)).state,'fulfilled');assert.equal(f.calls.length,1);
  const retry=await f.start();assert.equal(retry.attemptId,started.attemptId);assert.equal(retry.state,'succeeded');assert.equal(f.calls.length,1);
 }finally{await f.cleanup();}
});

test('resending an accepted Stripe event recovers an exhausted job without disturbing an active lease',{skip:!url},async()=>{
 const f=await fixture();try{
  const {attemptId}=await f.start();f.succeed();const event=f.event();await enqueueStripeEvent(f.pool,f.adapter,event);
  // The accepted event may outlive an outage that exhausts all worker retries.
  await f.pool.query("UPDATE payment_reconciliation_jobs SET state='dead',attempt_count=10,last_result='error' WHERE attempt_id=$1",[attemptId]);
  await Promise.all(Array.from({length:5},()=>enqueueStripeEvent(f.pool,f.adapter,event)));
  const job=(await f.pool.query('SELECT state,attempt_count,requested_version::text FROM payment_reconciliation_jobs WHERE attempt_id=$1',[attemptId])).rows[0];
  assert.deepEqual(job,{state:'pending',attempt_count:0,requested_version:'3'});
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM stripe_webhook_events WHERE event_id=$1',[event.id])).rows[0].n,1);
  const token=randomUUID();await f.pool.query("UPDATE payment_reconciliation_jobs SET state='leased',lease_token=$2,lease_version=requested_version,lease_until=now()+interval '30 seconds',attempt_count=1 WHERE attempt_id=$1",[attemptId,token]);
  await enqueueStripeEvent(f.pool,f.adapter,event);
  const leased=(await f.pool.query('SELECT state,lease_token,requested_version::text,attempt_count FROM payment_reconciliation_jobs WHERE attempt_id=$1',[attemptId])).rows[0];
  assert.deepEqual(leased,{state:'leased',lease_token:token,requested_version:'3',attempt_count:1});
  await f.pool.query("UPDATE payment_reconciliation_jobs SET state='pending',lease_token=NULL,lease_version=NULL,lease_until=NULL WHERE attempt_id=$1",[attemptId]);
  assert.equal(await processPaymentReconciliation(f.pool,f.adapter),true);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM purchase_entitlements WHERE order_id=$1',[f.order])).rows[0].n,1);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM paid_invoices WHERE order_id=$1 AND simulation=true',[f.order])).rows[0].n,1);
  await enqueueStripeEvent(f.pool,f.adapter,event);
  assert.equal(await processPaymentReconciliation(f.pool,f.adapter),false,'a completed duplicate does not re-arm an idle job');
 }finally{await f.cleanup();}
});

test('Stripe lost-response retries use the original key only inside its documented retention window',{skip:!url},async()=>{
 const f=await fixture();try{
  f.loseResponse(true);const started=await f.start();await f.start();assert.equal(f.intents.size,1);assert.equal(f.calls.length,2);assert.equal(new Set(f.calls).size,1);
  await f.pool.query("UPDATE provider_payment_attempts SET created_at=now()-interval '24 hours' WHERE id=$1",[started.attemptId]);
  await f.start();assert.equal(f.calls.length,2,'an expired provider idempotency key must never create a replacement');
  await assert.rejects(beginProviderPayment(f.pool,f.customer,f.order,randomUUID(),f.site,'STRIPE_CARD',eligibility,f.adapter),{code:'payment_pending'});
 }finally{await f.cleanup();}
});

test('Stripe webhook term mismatch cannot bind, enqueue or fulfill an unknown attempt',{skip:!url},async()=>{
 const f=await fixture();try{
  f.loseResponse(true);const started=await f.start();const intent=f.succeed();intent.metadata.pasofi_customer_id=randomUUID();
  await assert.rejects(enqueueStripeEvent(f.pool,f.adapter,f.event()),/stripe_event_terms_mismatch/);
  assert.equal((await f.pool.query('SELECT provider_reference FROM provider_payment_attempts WHERE id=$1',[started.attemptId])).rows[0].provider_reference,null);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM stripe_webhook_events WHERE provider_reference=$1',[intent.id])).rows[0].n,0);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM purchase_entitlements WHERE order_id=$1',[f.order])).rows[0].n,0);
 }finally{await f.cleanup();}
});

test('partial refunds and a won Stripe dispute preserve the exact settled balance and invoice', {skip:!url}, async()=>{
 const f=await fixture();
 try{
  const {attemptId}=await f.start(),intent=f.succeed();
  const check=()=>reconcileProviderPayment(f.pool,attemptId,f.adapter);
  const entitlement=async()=>(await f.pool.query('SELECT id,consumed_bytes::text,activated_at,validity_seconds,revoked_at FROM purchase_entitlements WHERE order_id=$1',[f.order])).rows[0];
  assert.equal((await check()).state,'fulfilled');
  await f.pool.query("UPDATE purchase_entitlements SET consumed_bytes=123,activated_at=now() WHERE order_id=$1",[f.order]);
  const original=await entitlement();
  intent.latest_charge.amount_refunded=100;
  assert.equal((await check()).state,'fulfilled');
  assert.deepEqual(await entitlement(),original);
  intent.latest_charge.disputed=true;
  const dispute={charge:intent.latest_charge.id,payment_intent:intent.id,livemode:false,status:'under_review'};
  f.adapter.client.disputes={list:async()=>({data:[dispute],has_more:false})};
  assert.equal((await check()).state,'pending_review');
  assert.ok((await entitlement()).revoked_at);
  dispute.status='won';
  intent.latest_charge.disputed=false;
  assert.equal((await check()).state,'fulfilled');
  assert.deepEqual(await entitlement(),original);
  const review=async reason=>(await f.pool.query('SELECT resolved_at FROM payment_reviews WHERE order_id=$1 AND reason=$2',[f.order,reason])).rows[0];
  assert.equal((await review('consumed_reversal')).resolved_at instanceof Date,true);
  assert.equal((await review('partial_refund')).resolved_at,null,'the partial refund stays visible after reinstatement');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM paid_invoices WHERE order_id=$1',[f.order])).rows[0].n,1);
  intent.latest_charge.amount_refunded=intent.latest_charge.amount;
  intent.latest_charge.refunded=true;
  assert.equal((await check()).state,'pending_review');
  assert.ok((await entitlement()).revoked_at);
  assert.equal((await review('consumed_reversal')).resolved_at,null);
  assert.equal((await review('partial_refund')).resolved_at instanceof Date,true,'a full refund supersedes the partial-refund review');
 }finally{await f.cleanup();}
});

test('a partial refund after fulfillment is recorded for review without revoking the bundle',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {attemptId}=await f.start(),intent=f.succeed(),check=()=>reconcileProviderPayment(f.pool,attemptId,f.adapter);
  assert.equal((await check()).state,'fulfilled');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM payment_reviews WHERE order_id=$1',[f.order])).rows[0].n,0);
  intent.latest_charge.amount_refunded=200;
  const outcomes=await Promise.all(Array.from({length:3},check));assert.ok(outcomes.every(r=>r.state==='fulfilled'));
  const reviews=(await f.pool.query('SELECT reason,resolved_at,charge_id FROM payment_reviews WHERE order_id=$1',[f.order])).rows;
  assert.deepEqual(reviews.map(r=>[r.reason,r.resolved_at]),[['partial_refund',null]]);
  assert.equal((await f.pool.query('SELECT revoked_at FROM purchase_entitlements WHERE order_id=$1',[f.order])).rows[0].revoked_at,null);
 }finally{await f.cleanup();}
});

test('a card-network inquiry that closes without a chargeback reinstates the original bundle',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {attemptId}=await f.start(),intent=f.succeed(),check=()=>reconcileProviderPayment(f.pool,attemptId,f.adapter);
  const entitlement=async()=>(await f.pool.query('SELECT id,revoked_at FROM purchase_entitlements WHERE order_id=$1',[f.order])).rows[0];
  assert.equal((await check()).state,'fulfilled');const original=(await entitlement()).id;
  const dispute={charge:intent.latest_charge.id,payment_intent:intent.id,livemode:false,status:'warning_needs_response'};
  f.adapter.client.disputes={list:async()=>({data:[dispute],has_more:false})};intent.latest_charge.disputed=true;
  assert.equal((await check()).state,'reversed','an open inquiry pauses access until it closes');
  assert.ok((await entitlement()).revoked_at);
  dispute.status='warning_closed';intent.latest_charge.disputed=false;
  assert.equal((await check()).state,'fulfilled');
  const restored=await entitlement();assert.equal(restored.id,original);assert.equal(restored.revoked_at,null);
  assert.equal((await f.pool.query("SELECT state FROM verified_charges WHERE order_id=$1",[f.order])).rows[0].state,'succeeded');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM paid_invoices WHERE order_id=$1',[f.order])).rows[0].n,1);
 }finally{await f.cleanup();}
});

test('a stale or paused Stripe checkout is cancelled instead of presented unless the customer is already authenticating',{skip:!url},async()=>{
 const stale=async f=>f.pool.query("UPDATE purchase_orders SET created_at=now()-interval '25 hours' WHERE id=$1",[f.order]);
 // An unpaid intent waiting for card details on a quote older than 24 hours.
 let f=await fixture();
 try{
  const {attemptId}=await f.start();assert.ok((await stripePresentation(f.pool,f.customer,attemptId,f.adapter))?.clientSecret);
  await stale(f);
  assert.deepEqual(await stripePresentation(f.pool,f.customer,attemptId,f.adapter),{closed:'checkout_expired'});
  const [intent]=[...f.intents.values()];assert.equal(intent.status,'canceled');
  assert.deepEqual(f.cancels.map(c=>[c.reference,c.reason,c.key]),[[intent.id,'abandoned',`pasofi-cancel-unpaid-${intent.id}`]]);
  assert.equal((await f.pool.query('SELECT state FROM payment_reconciliation_jobs WHERE attempt_id=$1',[attemptId])).rows[0].state,'pending');
  assert.equal((await reconcileProviderPayment(f.pool,attemptId,f.adapter)).state,'failed');
  assert.equal(await stripePresentation(f.pool,f.customer,attemptId,f.adapter),null);
 }finally{await f.cleanup();}
 // A paused sale closes a fresh unpaid intent too.
 f=await fixture();
 try{
  const {attemptId}=await f.start();
  assert.deepEqual(await stripePresentation(f.pool,f.customer,attemptId,f.adapter,{paused:true}),{closed:'checkout_paused'});
  assert.equal([...f.intents.values()][0].status,'canceled');
 }finally{await f.cleanup();}
 // Mid-authentication intents are still presented; processing ones present nothing; neither is cancelled.
 for(const status of ['requires_action','processing']){
  f=await fixture();
  try{
   const {attemptId}=await f.start();await stale(f);const [intent]=[...f.intents.values()];intent.status=status;
   for(const gate of [{},{paused:true}]){
    const shown=await stripePresentation(f.pool,f.customer,attemptId,f.adapter,gate);
    if(status==='requires_action')assert.equal(shown?.clientSecret,intent.client_secret);else assert.equal(shown,null);
   }
   assert.equal(intent.status,status);assert.equal(f.cancels.length,0);
  }finally{await f.cleanup();}
 }
});

test('invoice failure never blocks fulfillment and a durable retry issues exactly one invoice',{skip:!url},async()=>{
 const f=await fixture(),saved={id:process.env.VOUCHER_DELIVERY_ACTIVE_KEY_ID,keys:process.env.VOUCHER_DELIVERY_KEYS_JSON};
 const marker=async()=>(await f.pool.query('SELECT invoice_retry_at,invoice_retry_count,invoice_failure_code,invoice_retry_at>now()+interval \'45 seconds\' AS backed_off FROM verified_charges WHERE order_id=$1',[f.order])).rows[0];
 const invoices=async()=>(await f.pool.query('SELECT count(*)::int AS n FROM paid_invoices WHERE order_id=$1',[f.order])).rows[0].n;
 try{
  assert.ok(saved.id&&saved.keys,'the demo environment provides synthetic delivery keys');
  const client=await f.pool.connect();try{await saveOrderInvoiceIntent(client,f.order,{channel:'email',recipient:'buyer@example.test'});}finally{client.release();}
  const {attemptId}=await f.start();f.succeed();
  // Delivery keys become unavailable: the bundle is still granted.
  delete process.env.VOUCHER_DELIVERY_ACTIVE_KEY_ID;
  assert.equal((await reconcileProviderPayment(f.pool,attemptId,f.adapter)).state,'fulfilled');
  const entitlement=(await f.pool.query('SELECT revoked_at FROM purchase_entitlements WHERE order_id=$1',[f.order])).rows;
  assert.equal(entitlement.length,1);assert.equal(entitlement[0].revoked_at,null);
  assert.equal((await f.pool.query('SELECT status FROM purchase_orders WHERE id=$1',[f.order])).rows[0].status,'payment_confirmed');
  assert.equal(await invoices(),0);
  let m=await marker();assert.ok(m.invoice_retry_at);assert.equal(m.invoice_retry_count,1);assert.equal(m.invoice_failure_code,'invoice_delivery_unavailable');
  // Not yet due: nothing happens.
  assert.deepEqual(await retryDeferredInvoices(f.pool),{issued:0,deferred:0});
  // Due while keys are still missing: backs off again.
  await f.pool.query("UPDATE verified_charges SET invoice_retry_at=now()-interval '1 second' WHERE order_id=$1",[f.order]);
  assert.deepEqual(await retryDeferredInvoices(f.pool),{issued:0,deferred:1});
  m=await marker();assert.equal(m.invoice_retry_count,2);assert.equal(m.backed_off,true);assert.equal(await invoices(),0);
  // Keys restored: concurrent workers issue exactly one invoice.
  process.env.VOUCHER_DELIVERY_ACTIVE_KEY_ID=saved.id;
  await f.pool.query("UPDATE verified_charges SET invoice_retry_at=now()-interval '1 second' WHERE order_id=$1",[f.order]);
  const results=await Promise.all(Array.from({length:4},()=>retryDeferredInvoices(f.pool)));
  assert.equal(results.reduce((n,r)=>n+r.issued,0),1);assert.equal(await invoices(),1);
  m=await marker();assert.equal(m.invoice_retry_at,null);assert.equal(m.invoice_failure_code,null);
  const invoice=(await f.pool.query('SELECT id FROM paid_invoices WHERE order_id=$1',[f.order])).rows[0].id;
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM event_outbox WHERE event_type='invoice.issued' AND aggregate_id=$1",[invoice])).rows[0].n,1);
  assert.deepEqual(await retryDeferredInvoices(f.pool),{issued:0,deferred:0});
  assert.equal((await reconcileProviderPayment(f.pool,attemptId,f.adapter)).state,'fulfilled');assert.equal(await invoices(),1);
 }finally{
  if(saved.id===undefined)delete process.env.VOUCHER_DELIVERY_ACTIVE_KEY_ID;else process.env.VOUCHER_DELIVERY_ACTIVE_KEY_ID=saved.id;
  await f.cleanup();
 }
});

const attemptRow=async(f,id)=>(await f.pool.query('SELECT state,provider_reference FROM provider_payment_attempts WHERE id=$1',[id])).rows[0];
test('an account check that fails before creation leaves the order payable and cancellable',{skip:!url},async()=>{
 const f=await fixture();try{
  const {accounts}=f.adapter.client;f.adapter.client.accounts={retrieve:async()=>{throw Error('synthetic Stripe outage');}};
  const refused=await f.start();
  assert.equal(refused.state,'failed');assert.equal(refused.failureCode,undefined);assert.equal(f.calls.length,0);
  assert.deepEqual(await attemptRow(f,refused.attemptId),{state:'failed',provider_reference:null});
  f.adapter.client.accounts=accounts;
  const paid=await beginProviderPayment(f.pool,f.customer,f.order,randomUUID(),f.site,'STRIPE_CARD',eligibility,f.adapter);
  assert.equal(paid.state,'pending');assert.equal(f.intents.size,1);
 }finally{await f.cleanup();}
});

test('a failed account check on a retry never closes an attempt that may exist at Stripe',{skip:!url},async()=>{
 const f=await fixture();try{
  f.loseResponse(true);const first=await f.start();assert.equal(first.state,'unknown');
  f.adapter.client.accounts={retrieve:async()=>{throw Error('synthetic Stripe outage');}};
  const fresh=new StripeAdapter(f.adapter.config,f.adapter.client);
  const retry=await beginProviderPayment(f.pool,f.customer,f.order,f.key,f.site,'STRIPE_CARD',eligibility,fresh);
  assert.equal(retry.state,'unknown');assert.equal((await attemptRow(f,first.attemptId)).state,'unknown');
 }finally{await f.cleanup();}
});

for(const existed of [true,false])test(`a lost creation is ${existed?'recovered from':'closed by'} Stripe's list after the quote ends`,{skip:!url},async()=>{
 const f=await fixture();try{
  f.loseResponse(true);const {attemptId}=await f.start();
  let listing=async()=>{throw Error('synthetic Stripe outage');};
  f.adapter.client.paymentIntents.list=query=>listing(query);
  const cancel=()=>expireUnusedOrder(f.pool,f.customer,f.order,1,{providers:[f.adapter],beforeExpiry:true});
  const run=()=>createPaymentMaintenance(f.pool,[f.adapter])();
  listing=async()=>assert.fail('a quote that can still be retried is left alone');await run();
  assert.equal((await attemptRow(f,attemptId)).state,'unknown');
  await f.pool.query("UPDATE purchase_orders SET quote_expires_at=now()-interval '11 minutes' WHERE id=$1",[f.order]);
  await f.pool.query("UPDATE provider_payment_attempts SET created_at=now()-interval '26 minutes',updated_at=now()-interval '26 minutes' WHERE id=$1",[attemptId]);
  listing=async()=>{throw Error('synthetic Stripe outage');};await run();
  assert.equal((await attemptRow(f,attemptId)).state,'unknown','no answer proves nothing');
  await assert.rejects(cancel());
  listing=async()=>({data:existed?[...f.intents.values()]:[],has_more:false});await run();
  const reference=[...f.intents.values()][0].id;
  assert.deepEqual(await attemptRow(f,attemptId),existed?{state:'pending',provider_reference:reference}:{state:'failed',provider_reference:null});
  assert.equal((await cancel()).state,'expired_unused');assert.equal(f.calls.length,1);
 }finally{await f.cleanup();}
});
