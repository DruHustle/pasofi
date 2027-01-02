import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {jwtVerify} from 'jose';
import pg from 'pg';
import {buildApp} from '../dist/app.js';
import {StripeAdapter,stripeConfiguration,enqueueStripeEvent} from '../dist/stripe.js';
import {beginProviderPayment,reconcileProviderPayment} from '../dist/payments.js';
import {createAgentStripeFixture} from './fixtures/agent-stripe.mjs';
import {cleanupAgentPaymentEvidence} from './fixtures/agent-checkouts.mjs';

const database=process.env.PAMOFI_TEST_DATABASE_URL,origin='http://localhost:5173';
const eligibility={method:{active:true,code:'STRIPE_CARD',currencies:['USD'],minimumAmount:'0.50',maximumAmount:'999999.99'},merchantEnabledCodes:new Set(['STRIPE_CARD']),siteQualifiedCodes:new Set(['STRIPE_CARD'])};

async function fixture(t,provider='stripe'){
 const pool=new pg.Pool({connectionString:database,max:8}),site=randomUUID(),customer=randomUUID(),otherCustomer=randomUUID(),agent=randomUUID();
 const bundle='timed-digital-'+randomUUID().replaceAll('-','').slice(0,12),secret=randomBytes(32).toString('hex'),stripe=createAgentStripeFixture();
 const staff={staffId:agent,role:'agent',status:'approved',siteIds:[site],version:1,mfaVerified:true,mfaVerifiedAt:new Date().toISOString()};
 const identity=createServer(async(request,response)=>{
  try{
   const {payload}=await jwtVerify((request.headers.authorization??'').replace(/^Bearer /,''),new TextEncoder().encode(secret),{issuer:'prepaid-access',subject:'prepaid-access',audience:'identity'});
   const cookie=request.headers.cookie??'';let result;
   if(request.url==='/internal/v1/session'&&payload.scope==='identity:resolve'&&['customer=owner','customer=other'].includes(cookie))result={customerId:cookie==='customer=owner'?customer:otherCustomer,guest:false};
   else if(request.url==='/internal/v1/guest-sessions/end-others'&&payload.scope==='identity:end-others'&&cookie.startsWith('customer='))result={ended:0};
   else if(request.url==='/internal/v1/staff/session'&&payload.scope==='staff:resolve'&&cookie==='staff=agent')result=staff;
   else if(request.url===`/internal/v1/staff/users/${agent}`&&payload.scope==='staff:read')result=staff;
   else throw Error('Unsupported synthetic identity request');
   response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(result));
  }catch{response.writeHead(401);response.end('{}');}
 });
 await new Promise(resolve=>identity.listen(0,'127.0.0.1',resolve));
 const env={DATABASE_URL:database,APP_ENV:'demo',NODE_ENV:'development',PAMOFI_TEST_CONFIRM_ISOLATED:'1',IDENTITY_URL:`http://127.0.0.1:${identity.address().port}`,INTERNAL_IDENTITY_SECRET:secret,PUBLIC_ORIGIN:origin,PUBLIC_ORIGIN_ALIASES:'[]',
  PAMOFI_COMMERCE_ENABLED:'true',PAMOFI_AGENT_COMMISSION_BPS:'1000',VOUCHER_DELIVERY_ACTIVE_KEY_ID:'synthetic',VOUCHER_DELIVERY_KEYS_JSON:JSON.stringify({synthetic:randomBytes(32).toString('base64')}),
  PAMOFI_SMS_DELIVERY_ENABLED:'false',OUTBOX_DISPATCH_ENABLED:'false',PAYMENT_RECONCILIATION_WORKER_ENABLED:'false',PAMOFI_ECOCASH_CHECKOUT_ENABLED:'false',
  PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED:'true',PAMOFI_TIME_ONLY_SALES_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:JSON.stringify([site]),...stripe.environment([site]),
  ...(provider==='mock'?{PAMOFI_PAYMENT_PROVIDER:'mock',PAMOFI_PAYMENT_MODE:'mock',STRIPE_SECRET_KEY:'',STRIPE_PUBLISHABLE_KEY:'',STRIPE_WEBHOOK_SECRET:'',STRIPE_ACCOUNT_ID:''}:{})};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 const app=buildApp(stripe.client),adapter=provider==='stripe'?new StripeAdapter(stripeConfiguration(true),stripe.client):null;
 t.after(async()=>{
  try{
   await app.close();await new Promise(resolve=>identity.close(resolve));
   const orders=(await pool.query('SELECT id FROM purchase_orders WHERE customer_id=ANY($1::uuid[])',[[customer,otherCustomer]])).rows.map(row=>row.id);
   await cleanupAgentPaymentEvidence(pool,{agentIds:[agent],customerIds:[customer,otherCustomer],orderIds:orders});
   await pool.query('DELETE FROM agent_stock WHERE agent_id=$1',[agent]);
   await pool.query('DELETE FROM commerce_audit WHERE actor_id=$1',[agent]);
   await pool.query('DELETE FROM sales_locations WHERE id=$1',[site]);await pool.query('DELETE FROM bundle_versions WHERE id=$1',[bundle]);
  }finally{await pool.end();for(const[key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
 });
 await pool.query("INSERT INTO sales_locations(id,name,enabled) VALUES($1,'Synthetic time-only payment site',true)",[site]);
 await pool.query("INSERT INTO bundle_versions(id,price_minor,currency,byte_limit,validity_seconds,published,allowance_type) VALUES($1,75,'USD',NULL,3600,true,'time_only')",[bundle]);
 await pool.query('INSERT INTO agent_stock(agent_id,bundle_id,quantity) VALUES($1,$2,1)',[agent,bundle]);
 const call=(method,path,payload,cookie='customer=owner',key=randomUUID())=>app.inject({method,url:path,payload,headers:{origin,cookie,'idempotency-key':key}});
 const expect=(response,status)=>{assert.equal(response.statusCode,status,response.body);return response.json();};
 const quote=async({version=2,key=randomUUID(),mode='checkout',source}={})=>{
  const body={bundleId:bundle,mode,invoiceDelivery:{channel:'download'},...(source?{agentCheckout:source}:{})};
  return {response:await call('POST',`/v${version}/orders`,body,'customer=owner',key),body,key};
 };
 const start=(order,key=randomUUID(),version=2)=>call('POST',`/v${version}/orders/${order.id}/checkout`,{siteId:site,methodCode:provider==='mock'?'MOCKPAY':'STRIPE_CARD'},'customer=owner',key);
 const reference=async attemptId=>(await pool.query('SELECT provider_reference FROM provider_payment_attempts WHERE id=$1',[attemptId])).rows[0].provider_reference;
 async function deliver(reference,type){const hook=stripe.webhook(reference,type),response=await app.inject({method:'POST',url:'/callbacks/stripe',headers:{'content-type':'application/json','stripe-signature':hook.signature},payload:hook.raw});assert.equal(response.statusCode,204,response.body);return hook;}
 const pause=()=>{process.env.PAMOFI_TIME_ONLY_SALES_ENABLED='false';process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='false';};
 const resume=()=>{process.env.PAMOFI_TIME_ONLY_SALES_ENABLED='true';process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='true';};
 const count=async(table,orderId)=>Number((await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE order_id=$1`,[orderId])).rows[0].n);
 async function terms(orderId){
  const entitlement=(await pool.query('SELECT id,bundle_id,allowance_type,byte_limit::text,validity_seconds,consumed_bytes::text,activated_at FROM purchase_entitlements WHERE order_id=$1',[orderId])).rows[0];
  assert.ok(entitlement);assert.equal(entitlement.bundle_id,bundle);assert.equal(entitlement.allowance_type,'time_only');assert.equal(entitlement.byte_limit,null);assert.equal(entitlement.validity_seconds,3600);assert.equal(entitlement.consumed_bytes,'0');assert.equal(entitlement.activated_at,null);
  const invoice=(await pool.query('SELECT id,snapshot FROM paid_invoices WHERE order_id=$1',[orderId])).rows[0];assert.ok(invoice);
  assert.equal(invoice.snapshot.schemaVersion,2);assert.equal(invoice.snapshot.currency,'USD');assert.equal(invoice.snapshot.totalMinor,75);
  assert.deepEqual(invoice.snapshot.line,{bundleId:bundle,description:'Prepaid Wi-Fi data',quantity:1,allowanceType:'time_only',byteLimit:null,validitySeconds:3600,unitAmountMinor:75,totalMinor:75});
  return {entitlement,invoice};
 }
 return {pool,app,customer,otherCustomer,site,agent,bundle,stripe,adapter,call,expect,quote,start,reference,deliver,pause,resume,count,terms};
}

test('manual v2 payment and agent requests cannot bypass an unqualified contract rollout',{skip:!database},async t=>{
 const f=await fixture(t),order=f.expect((await f.quote()).response,201).order;
 process.env.PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED='false';
 assert.equal(f.expect(await f.call('GET','/v1/capabilities'),200).allowanceContractVersion,1);
 assert.deepEqual(f.expect((await f.quote()).response,409),{error:'time_only_unavailable'});
 assert.deepEqual(f.expect(await f.call('GET',`/v2/payments/methods?siteId=${f.site}&bundleId=${f.bundle}`),409),{error:'time_only_unavailable'});
 assert.deepEqual(f.expect(await f.start(order),409),{error:'time_only_unavailable'});
 assert.deepEqual(f.expect(await f.call('POST','/v2/staff/agent-checkouts',{siteId:f.site,bundleId:f.bundle},'staff=agent'),409),{error:'time_only_unavailable'});
 assert.equal(f.stripe.createCalls.length,0);
 assert.equal(await f.count('provider_payment_attempts',order.id),0);
 assert.equal((await f.pool.query('SELECT id FROM purchase_orders WHERE customer_id=$1',[f.customer])).rowCount,1);
 assert.equal((await f.pool.query('SELECT id FROM agent_checkouts WHERE agent_id=$1',[f.agent])).rowCount,0);
 assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,f.bundle])).rows[0].quantity,1);
 assert.equal(f.expect(await f.call('GET',`/v2/orders/${order.id}/status`),200).order.id,order.id);
});

test('v2 mock payment preserves time-only terms while legacy calls fail before quote, provider or fulfillment writes',{skip:!database},async t=>{
 const f=await fixture(t,'mock');
 const refused=await f.quote({version:1});assert.deepEqual(f.expect(refused.response,426),{error:'upgrade_required'});
 assert.equal((await f.pool.query('SELECT id FROM purchase_orders WHERE customer_id=$1',[f.customer])).rowCount,0);
 assert.equal((await f.call('GET',`/v1/payments/methods?siteId=${f.site}&bundleId=${f.bundle}`)).statusCode,426);
 const created=await f.quote(),order=f.expect(created.response,201).order;assert.equal(order.allowance_type,'time_only');assert.equal(order.byte_limit,null);assert.equal(order.price_minor,75);
 assert.deepEqual(f.expect(await f.start(order,randomUUID(),1),426),{error:'upgrade_required'});
 assert.equal(await f.count('provider_payment_attempts',order.id),0);assert.equal(await f.count('mock_provider_payments',order.id),0);
 const key=randomUUID(),started=f.expect(await f.start(order,key),200);
 const attempt=(await f.pool.query('SELECT allowance_contract_version FROM provider_payment_attempts WHERE id=$1',[started.attemptId])).rows[0];assert.equal(attempt.allowance_contract_version,2);
 await assert.rejects(f.pool.query('UPDATE provider_payment_attempts SET allowance_contract_version=1 WHERE id=$1',[started.attemptId]),{code:'23514'});
 await assert.rejects(f.pool.query("INSERT INTO provider_payment_attempts(id,order_id,customer_id,request_key,site_id,method_code,provider,state) VALUES($1,$2,$3,$4,$5,'MOCKPAY','mock','initiating')",[randomUUID(),order.id,f.customer,randomUUID(),f.site]),{code:'23514'},'an older process cannot initiate an unsupported order');
 assert.equal((await f.call('POST',`/v1/orders/${order.id}/mock-payment`,{outcome:'success'})).statusCode,426);
 assert.equal(await f.count('purchase_entitlements',order.id),0);
 f.pause();
 assert.equal((await f.quote()).response.statusCode,409);
 assert.equal(f.expect(await f.call('POST','/v2/orders',created.body,'customer=owner',created.key),200).order.id,order.id);
 assert.equal(f.expect(await f.start(order,key),200).attemptId,started.attemptId);assert.equal(await f.count('mock_provider_payments',order.id),1);
 const paid=f.expect(await f.call('POST',`/v2/orders/${order.id}/mock-payment`,{outcome:'success'}),200);assert.equal(paid.state,'fulfilled');
 const original=await f.terms(order.id);
 assert.equal(f.expect(await f.call('POST',`/v2/orders/${order.id}/mock-payment`,{outcome:'success'}),200).state,'fulfilled');
 assert.deepEqual(await f.terms(order.id),original);assert.equal(await f.count('purchase_entitlements',order.id),1);assert.equal(await f.count('paid_invoices',order.id),1);
 assert.equal((await f.call('GET',`/v1/orders/${order.id}/status`)).statusCode,426);
 assert.equal(f.expect(await f.call('GET',`/v2/orders/${order.id}/status`),200).fulfillmentState,'fulfilled');
});

test('v2 Stripe uses immutable server terms and recovers a known paid purchase after time-only sales pause',{skip:!database},async t=>{
 const f=await fixture(t),created=await f.quote(),order=f.expect(created.response,201).order,key=randomUUID();
 await assert.rejects(beginProviderPayment(f.pool,f.customer,order.id,key,f.site,'STRIPE_CARD',eligibility,f.adapter),{code:'upgrade_required',status:426});
 assert.equal(f.stripe.createCalls.length,0);assert.equal(await f.count('provider_payment_attempts',order.id),0);
 const started=f.expect(await f.start(order,key),200),ref=await f.reference(started.attemptId),intent=f.stripe.get(ref);
 assert.equal(intent.amount,75);assert.equal(intent.currency,'usd');assert.equal(intent.metadata.pasofi_order_id,order.id);assert.equal(intent.metadata.pasofi_customer_id,f.customer);assert.equal(intent.metadata.pasofi_site_id,f.site);
 assert.equal(f.stripe.createCalls.length,1);assert.ok(started.stripe?.clientSecret);
 f.pause();
 process.env.PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED='false';
 const recovered=f.expect(await f.start(order,key),200);assert.equal(recovered.attemptId,started.attemptId);assert.equal(recovered.stripe.clientSecret,started.stripe.clientSecret);assert.equal(f.stripe.createCalls.length,1);
 assert.equal((await f.start(order,randomUUID())).statusCode,409);assert.equal(f.stripe.createCalls.length,1);
 f.stripe.succeed(ref);await f.deliver(ref);
 const results=await Promise.all(Array.from({length:3},()=>reconcileProviderPayment(f.pool,started.attemptId,f.adapter)));assert.ok(results.every(result=>result.state==='fulfilled'));
 const original=await f.terms(order.id);assert.equal(original.invoice.snapshot.payment.provider,'stripe_test');assert.equal(original.invoice.snapshot.payment.evidence,'provider_verified');
 await f.deliver(ref);assert.equal((await reconcileProviderPayment(f.pool,started.attemptId,f.adapter)).state,'fulfilled');assert.deepEqual(await f.terms(order.id),original);
 assert.equal(await f.count('paid_invoices',order.id),1);assert.equal(await f.count('purchase_entitlements',order.id),1);assert.equal(f.stripe.createCalls.length,1);
});

test('an ambiguous time-only Stripe attempt cannot create again while paused and a verified late webhook fulfills its original terms',{skip:!database},async t=>{
 const f=await fixture(t),order=f.expect((await f.quote()).response,201).order,key=randomUUID();
 f.stripe.loseResponse(true);const started=f.expect(await f.start(order,key),200);assert.equal(started.state,'unknown');
 const ref=[...f.stripe.intents.keys()][0];assert.ok(ref);assert.equal(await f.reference(started.attemptId),null);
 f.pause();
 const retry=f.expect(await f.start(order,key),200);assert.equal(retry.attemptId,started.attemptId);assert.equal(retry.state,'unknown');assert.equal(f.stripe.createCalls.length,1);
 assert.equal((await f.start(order,randomUUID())).statusCode,409);assert.equal(f.stripe.createCalls.length,1);
 await f.deliver(ref,'payment_intent.created');
 const recovered=f.expect(await f.start(order,key),200);assert.equal(recovered.attemptId,started.attemptId);assert.ok(recovered.stripe?.clientSecret);assert.equal(await f.reference(started.attemptId),ref);
 f.stripe.succeed(ref);await f.deliver(ref);assert.equal((await reconcileProviderPayment(f.pool,started.attemptId,f.adapter)).state,'fulfilled');
 await f.terms(order.id);assert.equal(f.stripe.createCalls.length,1);
 assert.equal((await f.pool.query('SELECT allowance_contract_version FROM provider_payment_attempts WHERE id=$1',[started.attemptId])).rows[0].allowance_contract_version,2);
});

test('Stripe provider term mismatch cannot fulfill a time-only entitlement or invoice',{skip:!database},async t=>{
 const f=await fixture(t),order=f.expect((await f.quote()).response,201).order,started=f.expect(await f.start(order),200),ref=await f.reference(started.attemptId);
 const intent=f.stripe.succeed(ref);intent.metadata.pasofi_customer_id=f.otherCustomer;
 await assert.rejects(enqueueStripeEvent(f.pool,f.adapter,f.stripe.event(ref)),/stripe_event_terms_mismatch/);
 assert.equal((await reconcileProviderPayment(f.pool,started.attemptId,f.adapter)).state,'unable_to_verify');
 assert.equal(await f.count('purchase_entitlements',order.id),0);assert.equal(await f.count('paid_invoices',order.id),0);assert.equal(await f.count('verified_charges',order.id),0);
});

test('an attributed time-only Stripe sale preserves the customer terms, stock and one commission through a sales pause',{skip:!database},async t=>{
 const f=await fixture(t),offerBody={siteId:f.site,bundleId:f.bundle};
 assert.equal((await f.call('POST','/v1/staff/agent-checkouts',offerBody,'staff=agent')).statusCode,426);
 assert.equal((await f.pool.query('SELECT id FROM agent_checkouts WHERE agent_id=$1',[f.agent])).rowCount,0);
 const offer=f.expect(await f.call('POST','/v2/staff/agent-checkouts',offerBody,'staff=agent'),201);
 assert.equal(offer.checkout.quote.allowanceType,'time_only');assert.equal(offer.checkout.quote.byteLimit,null);
 const source={id:offer.checkout.id,code:offer.handoff.code};
 assert.equal((await f.quote({version:1,source})).response.statusCode,426);
 const order=f.expect((await f.quote({source})).response,201).order,key=randomUUID();
 assert.equal((await f.start(order,key,1)).statusCode,426);assert.equal(f.stripe.createCalls.length,0);
 const quantity=async()=>Number((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,f.bundle])).rows[0].quantity);
 assert.equal(await quantity(),1);
 const started=f.expect(await f.start(order,key),200),ref=await f.reference(started.attemptId);assert.equal(await quantity(),0);
 f.pause();f.stripe.succeed(ref);await f.deliver(ref);
 assert.equal((await reconcileProviderPayment(f.pool,started.attemptId,f.adapter)).state,'fulfilled');
 assert.equal((await reconcileProviderPayment(f.pool,started.attemptId,f.adapter)).state,'fulfilled');
 const invoice=await f.terms(order.id);assert.equal(invoice.entitlement.bundle_id,f.bundle);assert.equal(await quantity(),0);
 const status=f.expect(await f.call('GET',`/v2/staff/agent-checkouts/${offer.checkout.id}`,undefined,'staff=agent'),200).checkout;
 assert.equal(status.status,'paid');assert.equal(status.stockState,'consumed');assert.equal(status.commission.state,'earned');assert.equal(status.commission.amountMinor,7);
 assert.equal(status.quote.allowanceType,'time_only');assert.equal(status.quote.byteLimit,null);
 assert.equal((await f.call('GET',`/v1/staff/agent-checkouts/${offer.checkout.id}`,undefined,'staff=agent')).statusCode,426);
 assert.equal(await f.count('provider_payment_attempts',order.id),1);assert.equal(await f.count('paid_invoices',order.id),1);
});

test('legacy expiry cannot mutate time-only quotes and a new demo confirmation obeys the pause while paid replay survives',{skip:!database},async t=>{
 const f=await fixture(t,'mock'),order=f.expect((await f.quote()).response,201).order;
 await f.pool.query("UPDATE purchase_orders SET quote_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[order.id]);
 assert.equal((await f.call('POST',`/v1/orders/${order.id}/expire-unused`,{})).statusCode,426);
 assert.equal((await f.pool.query('SELECT expired_unused_at FROM purchase_orders WHERE id=$1',[order.id])).rows[0].expired_unused_at,null);
 assert.equal(f.expect(await f.call('POST',`/v2/orders/${order.id}/expire-unused`,{}),200).state,'expired_unused');
 const simulated=f.expect((await f.quote({mode:'demo'})).response,201).order;
 f.pause();assert.equal((await f.call('POST',`/v2/orders/${simulated.id}/demo-confirm`,{})).statusCode,409);
 assert.equal(await f.count('mock_payment_records',simulated.id),0);assert.equal(await f.count('purchase_entitlements',simulated.id),0);
 f.resume();assert.equal(f.expect(await f.call('POST',`/v2/orders/${simulated.id}/demo-confirm`,{}),200).status,'payment_confirmed');
 f.pause();assert.equal(f.expect(await f.call('POST',`/v2/orders/${simulated.id}/demo-confirm`,{}),200).status,'payment_confirmed');
 assert.equal((await f.call('POST',`/v1/orders/${simulated.id}/demo-confirm`,{})).statusCode,426);
 assert.equal(await f.count('mock_payment_records',simulated.id),1);assert.equal(await f.count('purchase_entitlements',simulated.id),1);
 const entitlement=(await f.pool.query('SELECT allowance_type,byte_limit::text,validity_seconds FROM purchase_entitlements WHERE order_id=$1',[simulated.id])).rows[0];
 assert.deepEqual(entitlement,{allowance_type:'time_only',byte_limit:null,validity_seconds:3600});
});
