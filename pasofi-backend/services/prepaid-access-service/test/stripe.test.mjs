import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import Stripe from 'stripe';
import Fastify from 'fastify';
import {StripeAdapter,stripeConfiguration,stripeMethod,registerStripeWebhook} from '../dist/stripe.js';
import {paymentConfiguration} from '../dist/checkout.js';

const synthetic=(kind,mode='test')=>[kind,mode,'SYNTHETIC'.repeat(4)].join('_');
const terms=()=>({referenceNumber:'pi_SyntheticPayment123',attemptId:randomUUID(),orderId:randomUUID(),customerId:randomUUID(),siteId:randomUUID(),methodCode:'STRIPE_CARD',amountMinor:500,currency:'USD'});
const config=()=>({secretKey:synthetic('sk'),publishableKey:synthetic('pk'),webhookSecret:['whsec','SYNTHETIC'.repeat(4)].join('_'),accountId:'acct_SyntheticMerchant123',country:'GB',live:false,siteIds:new Set(),applePayMerchantId:null,googlePay:false});
function intent(t,changes={}){return {id:t.referenceNumber,object:'payment_intent',amount:t.amountMinor,amount_received:t.amountMinor,currency:t.currency.toLowerCase(),livemode:false,capture_method:'automatic',payment_method_types:['card'],status:'succeeded',client_secret:`${t.referenceNumber}_secret_SYNTHETIC`,metadata:{pasofi_attempt_id:t.attemptId,pasofi_order_id:t.orderId,pasofi_customer_id:t.customerId,pasofi_site_id:t.siteId,pasofi_method_code:t.methodCode},latest_charge:{id:'ch_SyntheticCharge123',object:'charge',payment_intent:t.referenceNumber,amount:t.amountMinor,currency:t.currency.toLowerCase(),livemode:false,paid:true,captured:true,refunded:false,amount_refunded:0,disputed:false},...changes};}
function clientFor(c,t,change=()=>({}),requests=[]){
 return new Stripe(c.secretKey,{apiVersion:'2026-10-28.endive',maxNetworkRetries:0,httpClient:Stripe.createFetchHttpClient(async(url,options)=>{
  const u=new URL(url);assert.equal(u.origin,'https://api.stripe.com');
  requests.push({url:u,options});
  const body=u.pathname==='/v1/account'?{object:'account',id:c.accountId,country:c.country,charges_enabled:true}:intent(t,change());
  return new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json','request-id':'req_SYNTHETIC'}});
 })});
}

test('Stripe configuration fails closed across environment, key mode, merchant and site qualification',()=>{
 const c=config(),env={PAMOFI_PAYMENTS_ENABLED:'true',PAMOFI_PAYMENT_PROVIDER:'stripe',PAMOFI_PAYMENT_MODE:'sandbox',APP_ENV:'demo',NODE_ENV:'development',
  PAMOFI_CUSTOMER_NETWORK_ENABLED:'false',PAMOFI_RADIUS_QUALIFIED:'false',PAMOFI_ROUTER_CONTROL_QUALIFIED:'false',
  STRIPE_SECRET_KEY:c.secretKey,STRIPE_PUBLISHABLE_KEY:c.publishableKey,STRIPE_WEBHOOK_SECRET:c.webhookSecret,STRIPE_ACCOUNT_ID:c.accountId,
  STRIPE_MERCHANT_COUNTRY:c.country,STRIPE_MINIMUM_USD_MINOR:'50',STRIPE_QUALIFIED_SITE_IDS_JSON:JSON.stringify([randomUUID()]),STRIPE_PRODUCTION_QUALIFIED:'false',STRIPE_APPLE_PAY_ENABLED:'false',STRIPE_APPLE_PAY_MERCHANT_ID:'',STRIPE_GOOGLE_PAY_ENABLED:'false'};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
 try{
  Object.assign(process.env,env);assert.deepEqual(paymentConfiguration(true),{enabled:true,mode:'sandbox'});
  delete process.env.STRIPE_MINIMUM_USD_MINOR;
  assert.equal(stripeMethod(stripeConfiguration(true)).minimumAmount,'0.50','isolated checkout retains the $0.50 test floor');
  assert.equal(stripeConfiguration(true).webWallets,false,'website wallets wait for the registered domains');
  process.env.STRIPE_WEB_WALLETS_ENABLED='true';assert.equal(stripeConfiguration(true).webWallets,true);
  delete process.env.STRIPE_WEB_WALLETS_ENABLED;
  process.env.STRIPE_MINIMUM_USD_MINOR='100';
  assert.equal(stripeMethod(stripeConfiguration(true)).minimumAmount,'1.00','the settlement-currency floor controls method eligibility');
  for(const value of ['', '0', '49', '050', '-100', '1.00', '100.5', '1e2', '100000000', 'invalid']){
   process.env.STRIPE_MINIMUM_USD_MINOR=value;assert.equal(stripeConfiguration(true),null,`invalid minimum ${value} fails closed`);
  }
  Object.assign(process.env,env);
  for(const restricted of ['rk','rkcs']){
   Object.assign(process.env,env,{STRIPE_SECRET_KEY:synthetic(restricted)});
   assert.deepEqual(paymentConfiguration(true),{enabled:true,mode:'sandbox'},`${restricted} only enables isolated test checkout`);
   assert.equal(stripeConfiguration(false),null);
  }
  for(const [name,value]of [['STRIPE_SECRET_KEY',synthetic('sk','live')],['STRIPE_SECRET_KEY',synthetic('rk','live')],['STRIPE_SECRET_KEY',synthetic('rkcs','live')],['STRIPE_PUBLISHABLE_KEY',synthetic('pk','live')],['STRIPE_WEBHOOK_SECRET',''],['STRIPE_ACCOUNT_ID',''],['STRIPE_MERCHANT_COUNTRY',''],['STRIPE_QUALIFIED_SITE_IDS_JSON','[]'],['STRIPE_QUALIFIED_SITE_IDS_JSON','["not-a-site"]'],['STRIPE_APPLE_PAY_ENABLED','true']]){
   Object.assign(process.env,env,{[name]:value});assert.equal(stripeConfiguration(true),null,`${name} must fail closed`);
  }
  Object.assign(process.env,env);assert.equal(stripeConfiguration(false),null,'test mode cannot issue production access');
  Object.assign(process.env,env,{PAMOFI_PAYMENTS_ENABLED:'false'});
  assert.deepEqual(paymentConfiguration(true),{enabled:false,mode:'disabled'});
  assert.ok(stripeConfiguration(true),'pausing new payments retains verification of existing attempts');
  Object.assign(process.env,env,{PAMOFI_PAYMENT_MODE:'production',APP_ENV:'production',NODE_ENV:'production',STRIPE_SECRET_KEY:synthetic('sk','live'),STRIPE_PUBLISHABLE_KEY:synthetic('pk','live')});
  assert.equal(stripeConfiguration(false),null,'credentials alone cannot qualify live checkout');
  process.env.STRIPE_PRODUCTION_QUALIFIED='true';
  delete process.env.STRIPE_MINIMUM_USD_MINOR;
  assert.equal(stripeMethod(stripeConfiguration(false)).minimumAmount,'1.00');
  process.env.STRIPE_MINIMUM_USD_MINOR='50';
  assert.equal(stripeMethod(stripeConfiguration(false)).minimumAmount,'1.00','old production configuration cannot reopen sub-dollar online checkout');
  process.env.STRIPE_MINIMUM_USD_MINOR='125';
  assert.equal(stripeMethod(stripeConfiguration(false)).minimumAmount,'1.25');
  process.env.STRIPE_MINIMUM_USD_MINOR='100';
  assert.ok(stripeConfiguration(false),'verified merchant configuration remains available for existing-money reconciliation');
  for(const gate of ['PAMOFI_CUSTOMER_NETWORK_ENABLED','PAMOFI_RADIUS_QUALIFIED','PAMOFI_ROUTER_CONTROL_QUALIFIED']){
   for(const value of ['false',undefined]){
    if(value===undefined)delete process.env[gate];else process.env[gate]=value;
    assert.ok(stripeConfiguration(false),`${gate} must not stop signed reconciliation of existing money`);
    assert.deepEqual(paymentConfiguration(false),{enabled:false,mode:'disabled'},`${gate} must block new live checkout`);
   }
   process.env[gate]='true';
  }
  assert.deepEqual(paymentConfiguration(false),{enabled:true,mode:'production'});
  // A restricted live key is a drop-in replacement; test and claimable keys never enable live checkout.
  process.env.STRIPE_SECRET_KEY=synthetic('rk','live');
  assert.deepEqual(paymentConfiguration(false),{enabled:true,mode:'production'},'restricted live key enables qualified live checkout');
  for(const key of [synthetic('rkcs','live'),synthetic('rk','test'),synthetic('sk','test'),synthetic('pk','live')]){
   process.env.STRIPE_SECRET_KEY=key;
   assert.equal(stripeConfiguration(false),null,`${key.split('_').slice(0,2).join('_')} cannot be a live secret key`);
  }
 }finally{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});

test('official Stripe SDK sends one bound card intent with a stable server attempt idempotency key',async()=>{
 const c=config(),t=terms(),requests=[],adapter=new StripeAdapter(c,clientFor(c,t,()=>({status:'requires_payment_method',latest_charge:null,amount_received:0}),requests));
 const input={...t,eligibility:{method:{},merchantEnabledCodes:new Set(),siteQualifiedCodes:new Set()}};
 assert.equal((await adapter.initiate(input)).referenceNumber,t.referenceNumber);
 await adapter.initiate(input);
 const created=requests.filter(r=>r.options.method==='POST');assert.equal(created.length,2);
 for(const request of created){
  const body=new URLSearchParams(request.options.body),headers=new Headers(request.options.headers);
  assert.equal(request.url.pathname,'/v1/payment_intents');assert.equal(body.get('amount'),'500');assert.equal(body.get('currency'),'usd');
  assert.equal(body.get('allowed_payment_method_types[0]'),'card');assert.equal(body.get('capture_method'),'automatic');
  assert.equal(body.has('automatic_payment_methods[enabled]'),false,'Endive forbids combining an allowlist with automatic methods');
  assert.equal(body.get('metadata[pasofi_attempt_id]'),t.attemptId);assert.equal(body.get('metadata[pasofi_order_id]'),t.orderId);
  assert.equal(body.get('metadata[pasofi_customer_id]'),t.customerId);assert.equal(body.get('metadata[pasofi_site_id]'),t.siteId);
  assert.equal(headers.get('idempotency-key'),`pasofi-payment-${t.attemptId}`);assert.equal(headers.get('stripe-version'),'2026-10-28.endive');
  assert.equal(body.has('confirm'),false);assert.equal(body.has('payment_method'),false);
 }
 assert.equal(adapter.initiationReplaySeconds,23*60*60);assert.equal(requests.filter(r=>r.url.pathname==='/v1/account').length,1);
});

test('wrong merchant identity prevents any PaymentIntent creation',async()=>{
 const c=config(),t=terms(),requests=[],client=clientFor({...c,accountId:'acct_DifferentMerchant123'},t,()=>({}),requests);
 const adapter=new StripeAdapter(c,client);assert.deepEqual(await adapter.initiate({...t,eligibility:{}}),{state:'not_created'});
 assert.equal(requests.some(r=>r.options.method==='POST'),false);
});

test('a lost creation is found or ruled out only from a complete Stripe listing',async()=>{
 const c=config(),t=terms(),{referenceNumber:_reference,...identity}=t,asked=[];let pages;
 const client={accounts:{retrieve:async()=>({id:c.accountId,country:c.country})},paymentIntents:{list:async query=>{asked.push(query);return pages.shift();}}};
 const adapter=new StripeAdapter(c,client),from=new Date(1_000_000_000_000),to=new Date(1_000_000_900_000);
 const other=intent(t,{id:'pi_Unrelated1234567890',metadata:{}});
 pages=[{data:[other],has_more:true},{data:[intent(t)],has_more:false}];
 assert.equal(await adapter.findInitiated(identity,from,to),t.referenceNumber);
 assert.deepEqual(asked,[{limit:100,created:{gte:1_000_000_000,lte:1_000_000_900}},{limit:100,created:{gte:1_000_000_000,lte:1_000_000_900},starting_after:other.id}]);
 pages=[{data:[other],has_more:false}];assert.equal(await adapter.findInitiated(identity,from,to),null);
 pages=[{data:[intent(t,{amount:499})],has_more:false}];await assert.rejects(adapter.findInitiated(identity,from,to),/stripe_intent_mismatch/);
 pages=Array.from({length:30},()=>({data:[other],has_more:true}));await assert.rejects(adapter.findInitiated(identity,from,to),/stripe_listing_incomplete/);
});

test('only a definite official Stripe amount validation rejection is classified as a failed creation',async t=>{
 const c=config(),input={...terms(),eligibility:{}};
 const rejection={type:'invalid_request_error',code:'amount_too_small',param:'amount',message:'Synthetic minimum rejection'};
 const cases=[
  ['minimum rejection',400,rejection,'req_SYNTHETIC',true],
  ['server error',500,{...rejection,type:'api_error'},'req_SYNTHETIC',false],
  ['another validation code',400,{...rejection,code:'parameter_invalid_integer'},'req_SYNTHETIC',false],
  ['another parameter',400,{...rejection,param:'currency'},'req_SYNTHETIC',false],
  ['no provider request evidence',400,rejection,null,false],
  ['error carrying an intent',400,{...rejection,payment_intent:intent(input)},'req_SYNTHETIC',false],
  ['conflicting request',409,{...rejection,code:'idempotency_key_in_use'},'req_SYNTHETIC',false],
 ];
 for(const [name,status,error,requestId,definite]of cases)await t.test(name,async()=>{
  const client=new Stripe(c.secretKey,{apiVersion:'2026-10-28.endive',maxNetworkRetries:0,httpClient:Stripe.createFetchHttpClient(async url=>{
   if(new URL(url).pathname==='/v1/account')return new Response(JSON.stringify({id:c.accountId,country:c.country}),{status:200,headers:{'content-type':'application/json'}});
   return new Response(JSON.stringify({error}),{status,headers:{'content-type':'application/json',...(requestId?{'request-id':requestId}:{})}});
  })});
  const adapter=new StripeAdapter(c,client);
  if(definite)assert.deepEqual(await adapter.initiate(input),{state:'failed',failure:{code:'amount_too_small',providerRequestId:requestId}});
  else await assert.rejects(adapter.initiate(input));
 });
 const forged={type:'StripeInvalidRequestError',statusCode:400,code:'amount_too_small',param:'amount',requestId:'req_SYNTHETIC'};
 const adapter=new StripeAdapter(c,{accounts:{retrieve:async()=>({id:c.accountId,country:c.country})},paymentIntents:{create:async()=>{throw forged;}}});
 await assert.rejects(adapter.initiate(input),error=>error===forged,'a lookalike thrown object is not provider evidence');
});

test('merchant charge restrictions preserve captured-payment and refund reconciliation while blocking new intents',async()=>{
 const c={...config(),live:true},t=terms();let enabled=false,refunded=false,created=0;
 const account={id:c.accountId,country:c.country};
 const value=()=>intent(t,{livemode:true,latest_charge:{...intent(t).latest_charge,livemode:true,refunded,amount_refunded:refunded?500:0}});
 const client={accounts:{retrieve:async()=>({...account,charges_enabled:enabled})},paymentIntents:{
  retrieve:async()=>value(),create:async()=>{created++;return value();}
 }};
 const adapter=new StripeAdapter(c,client);
 assert.equal((await adapter.check(t)).state,'verified_success','a restriction after restart cannot hide already captured money');
 refunded=true;assert.equal((await adapter.check(t)).state,'reversed');
 assert.deepEqual(await adapter.initiate({...t,eligibility:{}}),{state:'not_created'});assert.equal(created,0);
 enabled=true;refunded=false;
 assert.equal((await adapter.initiate({...t,eligibility:{}})).referenceNumber,t.referenceNumber,'lifting the restriction is not trapped by a cached denial');
 assert.equal(created,1);
});

test('only fully captured exact bound terms count as verified money; declines remain safely retryable',async t=>{
 const c=config(),termsValue=terms();
 const cases=[
  ['captured',{},'verified_success'],['still authenticating',{status:'requires_action',amount_received:0,latest_charge:null},'pending'],
  ['declined but reusable',{status:'requires_payment_method',amount_received:0,latest_charge:null},'pending'],
  ['cancelled',{status:'canceled',latest_charge:null,amount_received:0},'failed'],
  ['cancelled with received funds',{status:'canceled',latest_charge:null},'unknown'],
  ['cancelled with captured charge',{status:'canceled',amount_received:0},'unknown'],['wrong currency',{currency:'eur'},'unknown'],
  ['wrong amount',{amount:499},'unknown'],['short receipt',{amount_received:499},'unknown'],['wrong mode',{livemode:true},'unknown'],
  ['wrong customer',{metadata:{...intent(termsValue).metadata,pasofi_customer_id:randomUUID()}},'unknown'],
  ['wrong order',{metadata:{...intent(termsValue).metadata,pasofi_order_id:randomUUID()}},'unknown'],
  ['uncaptured',{latest_charge:{...intent(termsValue).latest_charge,captured:false}},'unknown'],
  ['partial refund',{latest_charge:{...intent(termsValue).latest_charge,amount_refunded:100}},'verified_success'],
  ['full refund',{latest_charge:{...intent(termsValue).latest_charge,amount_refunded:500,refunded:true}},'reversed'],

 ];
 for(const [name,changes,state]of cases)await t.test(name,async()=>{
  const adapter=new StripeAdapter(c,clientFor(c,termsValue,()=>changes));assert.equal((await adapter.check(termsValue)).state,state);
 });
});

test('presentation returns only publishable configuration and an ephemeral client secret for the original intent',async()=>{
 const c=config(),t=terms();let state='requires_payment_method';
 const adapter=new StripeAdapter(c,clientFor(c,t,()=>({status:state})));
 const result=await adapter.presentation(t);assert.equal(result.clientSecret,`${t.referenceNumber}_secret_SYNTHETIC`);assert.equal(result.publishableKey,c.publishableKey);
 assert.equal(JSON.stringify(result).includes(c.secretKey),false);assert.equal(JSON.stringify(result).includes(c.webhookSecret),false);
 assert.deepEqual(Object.keys(result).sort(),['applePayMerchantId','clientSecret','googlePay','merchantCountryCode','merchantDisplayName','provider','publishableKey','testMode'].sort());
 // Before there is an order, a phone learns the same without any secret.
 assert.deepEqual(adapter.walletSetup(),{publishableKey:c.publishableKey,testMode:true,merchantCountryCode:c.country,applePayMerchantId:c.applePayMerchantId,googlePay:c.googlePay});
 state='succeeded';assert.equal(await adapter.presentation(t),null);
 await assert.rejects(adapter.presentation({...t,customerId:randomUUID()}),/stripe_intent_mismatch/);
});

test('webhook uses original raw bytes, rejects invalid/stale signatures and leaves other JSON routes intact',async()=>{
 const c=config(),t=terms(),adapter=new StripeAdapter(c,clientFor(c,t)),app=Fastify();
 const pool={connect:()=>{throw Error('unrelated events cannot access the ledger');}};
 registerStripeWebhook(app,pool,adapter);app.post('/ordinary',async request=>({parsed:request.body.value}));
 try{
  const raw='{ "id": "evt_SyntheticEvent123", "type":"customer.created", "livemode":false, "data":{"object":{}} }';
  const sign=payload=>adapter.client.webhooks.generateTestHeaderString({payload,secret:c.webhookSecret});
  assert.equal((await app.inject({method:'POST',url:'/callbacks/stripe',headers:{'content-type':'application/json','stripe-signature':sign(raw)},payload:raw})).statusCode,204);
  for(const [body,signature]of [[raw,undefined],[raw,'invalid'],[raw+' ',sign(raw)],[raw,adapter.client.webhooks.generateTestHeaderString({payload:raw,secret:c.webhookSecret,timestamp:Math.floor(Date.now()/1000)-600})]]){
   assert.equal((await app.inject({method:'POST',url:'/callbacks/stripe',headers:{'content-type':'application/json',...(signature?{'stripe-signature':signature}:{})},payload:body})).statusCode,400);
  }
  assert.deepEqual((await app.inject({method:'POST',url:'/ordinary',payload:{value:'json parser preserved'}})).json(),{parsed:'json parser preserved'});
 }finally{await app.close();}
});

test('Stripe distinguishes a won dispute from a current contest and rejects foreign dispute evidence',async()=>{
 const c=config(),t=terms(),value=intent(t);
 let dispute={charge:value.latest_charge.id,payment_intent:t.referenceNumber,livemode:false,status:'under_review'};
 value.latest_charge.disputed=true;
 const adapter=new StripeAdapter(c,{accounts:{retrieve:async()=>({id:c.accountId,country:c.country})},paymentIntents:{retrieve:async()=>value},
  disputes:{list:async request=>{assert.equal(request.charge,value.latest_charge.id);return {has_more:false,data:[dispute]};}}
 });
 assert.equal((await adapter.check(t)).state,'reversed');
 dispute.status='won';
 assert.deepEqual(await adapter.check(t),{state:'verified_success',providerStatus:'dispute_won'});
 value.latest_charge.disputed=false;
 assert.equal((await adapter.check({...t,verifyPriorReversal:true})).providerStatus,'dispute_won');
 dispute.charge='ch_Foreign';
 assert.equal((await adapter.check({...t,verifyPriorReversal:true})).state,'unknown');
});

test('a card-network inquiry closed without a chargeback is reported like a won dispute',async()=>{
 const c=config(),t=terms(),value=intent(t);
 const disputes=[{charge:value.latest_charge.id,payment_intent:t.referenceNumber,livemode:false,status:'warning_needs_response'}];
 value.latest_charge.disputed=true;
 const adapter=new StripeAdapter(c,{accounts:{retrieve:async()=>({id:c.accountId,country:c.country})},paymentIntents:{retrieve:async()=>value},
  disputes:{list:async()=>({has_more:false,data:disputes})}});
 for(const status of ['warning_needs_response','warning_under_review']){disputes[0].status=status;assert.deepEqual(await adapter.check(t),{state:'reversed',providerStatus:'disputed'},status);}
 disputes[0].status='warning_closed';value.latest_charge.disputed=false;
 assert.deepEqual(await adapter.check({...t,verifyPriorReversal:true}),{state:'verified_success',providerStatus:'inquiry_closed'});
 value.latest_charge.amount_refunded=100;
 assert.deepEqual(await adapter.check({...t,verifyPriorReversal:true}),{state:'verified_success',providerStatus:'inquiry_closed',refundedMinor:100});
 value.latest_charge.amount_refunded=0;
 // An inquiry that escalates into a chargeback is a separate, open dispute.
 disputes.push({charge:value.latest_charge.id,payment_intent:t.referenceNumber,livemode:false,status:'needs_response'});value.latest_charge.disputed=true;
 assert.deepEqual(await adapter.check(t),{state:'reversed',providerStatus:'disputed'});
 disputes[1].status='won';value.latest_charge.disputed=false;
 assert.equal((await adapter.check({...t,verifyPriorReversal:true})).providerStatus,'dispute_won');
 disputes[1].status='lost';
 assert.equal((await adapter.check({...t,verifyPriorReversal:true})).state,'reversed');
});

test('an unpaid checkout intent is cancelled only when Stripe proves no money moved',async t=>{
 const c=config(),termsValue=terms();
 const unpaid={amount_received:0,latest_charge:null};
 const cases=[
  ['awaiting card details',{...unpaid,status:'requires_payment_method'},'canceled',true],
  ['awaiting authentication',{...unpaid,status:'requires_action'},'canceled',true],
  ['already cancelled',{...unpaid,status:'canceled'},'canceled',false],
  ['processing',{...unpaid,status:'processing'},'in_progress',false],
  ['succeeded',{status:'succeeded'},'in_progress',false],
  ['charge attached',{status:'requires_payment_method',amount_received:0},'in_progress',false],
  ['declined card',{...unpaid,status:'requires_payment_method',latest_charge:{id:'ch_SyntheticDecline123',object:'charge',payment_intent:termsValue.referenceNumber,status:'failed',paid:false,captured:false,amount_captured:0}},'canceled',true],
  ['charge pending',{...unpaid,status:'requires_payment_method',latest_charge:{id:'ch_SyntheticPending123',object:'charge',payment_intent:termsValue.referenceNumber,status:'pending',paid:false,captured:false,amount_captured:0}},'in_progress',false],
  ['failed charge with captured amount',{...unpaid,status:'requires_payment_method',latest_charge:{id:'ch_SyntheticOdd123',object:'charge',payment_intent:termsValue.referenceNumber,status:'failed',paid:false,captured:false,amount_captured:1}},'in_progress',false],
  ['foreign declined charge',{...unpaid,status:'requires_payment_method',latest_charge:{id:'ch_SyntheticForeign123',object:'charge',payment_intent:'pi_Foreign',status:'failed',paid:false,captured:false,amount_captured:0}},'in_progress',false],
  ['unexpanded charge',{...unpaid,status:'requires_payment_method',latest_charge:'ch_SyntheticCharge123'},'in_progress',false],
 ];
 for(const [name,changes,expected,cancels]of cases)await t.test(name,async()=>{
  const requests=[];let cancelled=false;
  const adapter=new StripeAdapter(c,clientFor(c,termsValue,()=>cancelled?{...unpaid,status:'canceled'}:changes,requests));
  const original=adapter.client.paymentIntents.cancel.bind(adapter.client.paymentIntents);
  adapter.client.paymentIntents.cancel=async(...args)=>{cancelled=true;return original(...args);};
  assert.equal(await adapter.cancelUnpaid(termsValue),expected);
  const posts=requests.filter(r=>r.url.pathname.endsWith('/cancel'));
  assert.equal(posts.length,cancels?1:0);
  if(cancels){
   assert.equal(posts[0].url.pathname,`/v1/payment_intents/${termsValue.referenceNumber}/cancel`);
   assert.match(String(posts[0].options.body),/cancellation_reason=abandoned/);
   assert.equal(new Headers(posts[0].options.headers).get('idempotency-key'),`pasofi-cancel-unpaid-${termsValue.referenceNumber}`);
  }
 });
 await assert.rejects(new StripeAdapter(c,clientFor(c,termsValue,()=>({...unpaid,status:'requires_payment_method'}))).cancelUnpaid({...termsValue,orderId:randomUUID()}),/stripe_intent_mismatch/);
 // Automatic closures never interrupt a customer who is authenticating.
 for(const [status,expected,cancels] of [['requires_payment_method','canceled',1],['requires_confirmation','canceled',1],['requires_action','in_progress',0],['processing','in_progress',0]])await t.test(`automatic closure: ${status}`,async()=>{
  const requests=[];let cancelled=false;
  const adapter=new StripeAdapter(c,clientFor(c,termsValue,()=>cancelled?{...unpaid,status:'canceled'}:{...unpaid,status},requests));
  const original=adapter.client.paymentIntents.cancel.bind(adapter.client.paymentIntents);
  adapter.client.paymentIntents.cancel=async(...args)=>{cancelled=true;return original(...args);};
  assert.equal(await adapter.cancelUnpaid(termsValue,{includeRequiresAction:false}),expected);
  assert.equal(requests.filter(r=>r.url.pathname.endsWith('/cancel')).length,cancels);
 });
});

test('presentation can be limited to a customer already authenticating',async()=>{
 const c=config(),t=terms();let state='requires_payment_method';
 const adapter=new StripeAdapter(c,clientFor(c,t,()=>({status:state,amount_received:0,latest_charge:null})));
 assert.equal(await adapter.presentation(t,{statuses:['requires_action']}),null);
 state='requires_action';assert.ok((await adapter.presentation(t,{statuses:['requires_action']}))?.clientSecret);
});
