import {allowanceType,assertAllowanceContract,assertAllowanceSale,allowanceFailure} from './allowances.js';
import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import type {Pool} from 'pg';
import type Stripe from 'stripe';
import {eligibleMethod,parseMinorUnits,type PaymentAdapter,type PaymentInput,type PaymentTerms} from './payment-provider.js';
import {beginProviderPayment,reconcileProviderPayment,expireUnusedOrder,PaymentError} from './payments.js';
import {processPaymentReconciliation,createPaymentMaintenance} from './payment-reconciliation.js';
import {StripeAdapter,stripeMethod,stripeConfiguration,stripePresentation,registerStripeWebhook} from './stripe.js';
import {AgentCheckoutError,assertCurrentCheckoutAgent,withAgentCheckoutSources} from './agent-checkouts.js';
import {ECOCASH_METHOD,EcoCashCheckoutAdapter,EcoCashCheckoutError,ecocashCheckoutConfiguration,ecocashPresentation,payerNumber,persistEcoCashContext} from './ecocash-checkout.js';
import {ECOCASH_MANUAL_METHOD,EcoCashManualAdapter,EcoCashManualError,ecocashManualConfiguration,ecocashManualPresentation,openEcoCashManualPayment,submitApprovalCode} from './ecocash-manual.js';
import {SIMULATED_PROVIDERS} from './payment-provider.js';
import {clientRateLimits} from './client-rate-limits.js';
import {endOtherWindows,IdentityError} from './identity-internal.js';
import {lockGuestWindows} from './vouchers.js';
import {withPhones} from './own-phone.js';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Configuration={enabled:boolean;mode:'disabled'|'mock'|'sandbox'|'production'};
type Customer=(request:FastifyRequest)=>Promise<string|null>;
const object=(v:unknown):Record<string,any>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:{};
export function paymentConfiguration(demo:boolean):Configuration {
 const raw=process.env.PAMOFI_PAYMENT_MODE;
 if(process.env.PAMOFI_PAYMENTS_ENABLED!=='true')return {enabled:false,mode:'disabled'};
 // Refuse unsupported selections and keep the legacy mock selector demo-only.
 const provider=process.env.PAMOFI_PAYMENT_PROVIDER;
 if(provider!==undefined&&provider!=='stripe'&&(provider!=='mock'||!demo))return {enabled:false,mode:'disabled'};
 // EcoCash checkout has its own switch (PAMOFI_ECOCASH_CHECKOUT_ENABLED) and
 // is never selected through PAMOFI_PAYMENT_PROVIDER, so a provider typo can
 // never turn it on. Its gates are evaluated in ecocashCheckoutConfiguration.
 const ecocash=ecocashCheckoutConfiguration(demo);
 // EcoCash Send Money checked by staff has another switch of its own; its gates
 // are evaluated in ecocashManualConfiguration.
 const open=[ecocash,ecocashManualConfiguration(demo)].find(item=>item?.newCheckout);
 const ecocashMode:Configuration|null=open?{enabled:true,mode:open.live?'production':'sandbox'}:null;
 if(provider==='stripe'){
  const stripe=stripeConfiguration(demo);if(!stripe)return ecocashMode??{enabled:false,mode:'disabled'};
  // These are new-sale gates only. Keep the Stripe adapter configured for
  // signed callbacks and reconciliation of money already received when a site
  // or router is paused, but never expose a new checkout without live service.
  if(stripe.live&&(process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED!=='true'||process.env.PAMOFI_RADIUS_QUALIFIED!=='true'||process.env.PAMOFI_ROUTER_CONTROL_QUALIFIED!=='true'))return {enabled:false,mode:'disabled'};
  return {enabled:true,mode:stripe.live?'production':'sandbox'};
 }
 // An unset selector preserves the existing demo-only mock configuration.
 if(raw==='mock'&&demo)return {enabled:true,mode:'mock'};
 // Unqualified legacy providers stay disabled; only the explicitly selected,
 // independently verified Stripe path above or fully gated EcoCash can enable settlement.
 return ecocashMode??{enabled:false,mode:'disabled'};
}
// New EcoCash checkout availability, for capabilities and method listing.
// paymentConfiguration already refuses unsupported provider selectors.
export function ecocashCheckoutAvailable(demo:boolean):boolean{
 return paymentConfiguration(demo).enabled&&ecocashCheckoutConfiguration(demo)?.newCheckout===true;
}
// New EcoCash Send Money payments, which staff check in the wallet history.
export function ecocashManualAvailable(demo:boolean):boolean{
 return paymentConfiguration(demo).enabled&&ecocashManualConfiguration(demo)?.newCheckout===true;
}
// This selects sale attribution only. A qualified online sale location does
// not restrict the locations where the resulting entitlement can be used.
export function paymentSiteQualifier(demo:boolean):(siteId:string)=>boolean{
 const config=paymentConfiguration(demo),stripe=stripeConfiguration(demo),ecocash=ecocashCheckoutConfiguration(demo),manual=ecocashManualConfiguration(demo);
 return siteId=>config.enabled&&(config.mode==='mock'||stripe?.siteIds.has(siteId)===true
  ||(ecocash?.newCheckout===true&&ecocash.siteIds.has(siteId))||(manual?.newCheckout===true&&manual.siteIds.has(siteId)));
}
type MethodItem={active:boolean;code:string;name:string;currencies:string[];minimumAmount:string;maximumAmount:string};
type Offered={adapter:PaymentAdapter;item:MethodItem;siteQualified:(siteId:string)=>boolean};
function offered(adapters:PaymentAdapter[],ecocashOpen:boolean,manualOpen:boolean):Offered[]{
 const list:Offered[]=[];
 for(const adapter of adapters){
  if(adapter instanceof StripeAdapter)list.push({adapter,item:stripeMethod(adapter.config),siteQualified:siteId=>adapter.config.siteIds.has(siteId)});
  else if(adapter instanceof EcoCashCheckoutAdapter&&ecocashOpen){
   const item=adapter.config.live?{...ECOCASH_METHOD,minimumAmount:'1.00'}:ECOCASH_METHOD;
   list.push({adapter,item,siteQualified:siteId=>adapter.config.siteIds.has(siteId.toLowerCase())});
  }
  else if(adapter instanceof EcoCashManualAdapter&&manualOpen)list.push({adapter,item:ECOCASH_MANUAL_METHOD,siteQualified:siteId=>adapter.config.siteIds.has(siteId.toLowerCase())});
  else if(adapter.provider==='mock')list.push({adapter,item:{active:true,code:'MOCKPAY',name:'Simulated payment',currencies:['USD'],minimumAmount:'0.01',maximumAmount:'10000000.00'},siteQualified:()=>true});
 }
 return list;
}
function methods(list:Offered[],siteId:string){
 return {items:list.map(o=>o.item),merchant:new Set(list.map(o=>o.item.code)),site:new Set(list.filter(o=>o.siteQualified(siteId)).map(o=>o.item.code))};
}
function mockAdapter(pool:Pool):PaymentAdapter{return {
 provider:'mock',
 initiate:async(input:PaymentInput)=>{const ref=`MOCK-${randomUUID()}`;await pool.query('INSERT INTO mock_provider_payments(reference,order_id) VALUES($1,$2)',[ref,input.orderId]);return {state:'initiated' as const,referenceNumber:ref,redirectUrl:''};},
 check:async(terms:PaymentTerms)=>{const r=await pool.query('SELECT m.state,o.price_minor,o.currency FROM mock_provider_payments m JOIN purchase_orders o ON o.id=m.order_id WHERE m.reference=$1',[terms.referenceNumber]);if(!r.rowCount||r.rows[0].price_minor!==terms.amountMinor||r.rows[0].currency!==terms.currency)return {state:'unknown' as const,providerStatus:null};return {state:r.rows[0].state as 'pending'|'verified_success'|'failed'|'reversed',providerStatus:`MOCK_${r.rows[0].state}`};}
};}
export function registerCheckout(app:FastifyInstance,pool:Pool|null,demo:boolean,customer:Customer,originAllowed:(request:FastifyRequest)=>boolean,demoStripeClient?:Stripe):()=>Promise<void>{
 const config=paymentConfiguration(demo);if(!pool)return async()=>{};
 // Counted per customer session: a site's customers share one address.
 const limits=clientRateLimits(app,demo);
 const stripe=stripeConfiguration(demo),ecocash=ecocashCheckoutConfiguration(demo),ecocashOpen=ecocashCheckoutAvailable(demo),manual=ecocashManualConfiguration(demo);
 // Pausing new sales must not stop signed callbacks or reconciliation of money already received.
 const adapters:PaymentAdapter[]=[];
 if(stripe)adapters.push(new StripeAdapter(stripe,demo?demoStripeClient:undefined));else if(config.enabled&&config.mode==='mock')adapters.push(mockAdapter(pool));
 if(ecocash)adapters.push(new EcoCashCheckoutAdapter(ecocash,pool));
 if(manual)adapters.push(new EcoCashManualAdapter(manual,pool));
 const stripeAdapter=adapters.find((a):a is StripeAdapter=>a instanceof StripeAdapter);
 const mock=adapters.find(a=>a.provider==='mock');
 const offers=offered(adapters,ecocashOpen,ecocashManualAvailable(demo));
 const adapter=adapters[0]??null;
 if(stripeAdapter)registerStripeWebhook(app,pool,stripeAdapter);
 async function account(request:FastifyRequest,reply:FastifyReply){if(request.method!=='GET'&&!originAllowed(request)){reply.code(403).send({error:'origin_rejected'});return null;}try{const id=await customer(request);if(!id)reply.code(401).send({error:'not_authenticated'});return id;}catch{reply.code(503).send({error:'identity_unavailable'});return null;}}
 for(const version of [1,2] as const) app.get(`/v${version}/payments/methods`,async(request,reply)=>{
  if(!config.enabled||!adapter)return reply.code(404).send({error:'payments_disabled'});
  const q=object(request.query);if(typeof q.siteId!=='string'||!uuid.test(q.siteId)||typeof q.bundleId!=='string')return reply.code(400).send({error:'site_and_bundle_required'});
  try{
   const product=(await pool.query('SELECT b.* FROM bundle_versions b,sales_locations s WHERE b.id=$1 AND b.published AND s.id=$2 AND s.enabled',[q.bundleId,q.siteId])).rows[0];
   if(!product)return reply.code(404).send({error:'site_or_bundle_unavailable'});
   assertAllowanceSale(product,version,q.siteId.toLowerCase());
   const compatibleOffers=allowanceType(product)==='time_only'?offers.filter(offer=>!(offer.adapter instanceof EcoCashCheckoutAdapter)):offers;
   const list=methods(compatibleOffers,q.siteId.toLowerCase());
   const available=list.items.filter(m=>eligibleMethod(m,product.currency,product.price_minor,list.merchant,list.site));
   const qualified=list.items.filter(m=>m.active&&list.merchant.has(m.code)&&list.site.has(m.code));
   const currencyMethods=qualified.filter(m=>m.currencies.includes(product.currency));
   const bounds=currencyMethods.map(m=>({min:parseMinorUnits(m.minimumAmount),max:parseMinorUnits(m.maximumAmount)})).filter((b):b is {min:number;max:number}=>b.min!==null&&b.max!==null&&b.min<=b.max);
   let unavailableReason:string|null=null,minimumMinor:number|undefined,maximumMinor:number|undefined;
   if(!available.length){
    if(!qualified.length)unavailableReason='site_not_qualified';
    else if(!currencyMethods.length)unavailableReason='currency_not_supported';
    else if(bounds.length&&bounds.every(b=>product.price_minor<b.min)){unavailableReason='amount_below_minimum';minimumMinor=Math.min(...bounds.map(b=>b.min));}
    else if(bounds.length&&bounds.every(b=>product.price_minor>b.max)){unavailableReason='amount_above_maximum';maximumMinor=Math.max(...bounds.map(b=>b.max));}
    else unavailableReason='no_qualified_method';
   }
   const present=(m:typeof list.items[number])=>({code:m.code,name:m.name,currency:product.currency,minMinor:parseMinorUnits(m.minimumAmount),maxMinor:parseMinorUnits(m.maximumAmount)});
   // Apart from `methods`: apps from before Send Money could neither show the number nor take the code.
   const manualMethods=available.filter(m=>m===ECOCASH_MANUAL_METHOD).map(present);
   // Which wallets the card method can take, so a customer is only offered one that works.
   const taken=stripeAdapter&&available.some(m=>m.code==='STRIPE_CARD')?{web:stripeAdapter.config.webWallets===true,appleApp:stripeAdapter.config.applePayMerchantId!==null,googleApp:stripeAdapter.config.googlePay}:null;
   // With `setup` the phone finds out by itself, before it offers the wallet, whether a card is in it.
   const wallets=taken&&{...taken,...(stripeAdapter&&Object.values(taken).includes(true)?{setup:stripeAdapter.walletSetup()}:{})};
   return {enabled:true,mode:config.mode,simulation:config.mode!=='production',unavailableReason,
    ...(minimumMinor!==undefined?{minimumMinor,currency:product.currency}:{}),...(maximumMinor!==undefined?{maximumMinor,currency:product.currency}:{}),
    methods:available.filter(m=>m!==ECOCASH_MANUAL_METHOD).map(present),
    ...(manualMethods.length?{manualMethods}:{}),...(wallets?{cardWallets:wallets}:{})};
  }catch(error){return allowanceFailure(reply,error)??reply.code(503).send({error:'payment_methods_unavailable'});}
 });
 for(const version of [1,2] as const) app.post<{Params:{id:string}}>(`/v${version}/orders/:id/checkout`,{
  onRequest:limits.customer(10),
  preValidation:async(_request,reply)=>{if(!adapter||(!config.enabled&&!stripeAdapter&&!manual))return reply.code(404).send({error:'payments_disabled'});},
  schema:{body:{type:'object',required:['siteId','methodCode'],additionalProperties:false,properties:{siteId:{type:'string'},methodCode:{type:'string',maxLength:40},payerMsisdn:{type:'string',maxLength:16}}}},
 },async(request,reply)=>{
  if(!adapter)return reply.code(404).send({error:'payments_disabled'});
  const id=await account(request,reply);if(!id)return;
  const b=object(request.body),key=request.headers['idempotency-key'];
  if(!uuid.test(request.params.id)||typeof key!=='string'||!uuid.test(key)||typeof b.siteId!=='string'||!uuid.test(b.siteId)||typeof b.methodCode!=='string')return reply.code(400).send({error:'invalid_checkout'});
  try{
   const order=(await pool.query('SELECT purchase_mode,allowance_type FROM purchase_orders WHERE id=$1 AND customer_id=$2',[request.params.id,id])).rows[0];
   if(!order)return reply.code(404).send({error:'order_not_found'});
   assertAllowanceContract(order,version);
   if(order.purchase_mode!=='checkout')return reply.code(409).send({error:'wrong_order_mode'});
   const previous=(await pool.query('SELECT * FROM provider_payment_attempts WHERE customer_id=$1 AND request_key=$2',[id,key.toLowerCase()])).rows[0];
   if(previous&&(previous.order_id!==request.params.id.toLowerCase()||previous.site_id!==b.siteId.toLowerCase()||previous.method_code!==b.methodCode))throw new PaymentError('idempotency_conflict');
   const location=await pool.query('SELECT 1 FROM sales_locations WHERE id=$1 AND enabled',[b.siteId]);
   const list=methods(offers,b.siteId),offer=offers.find(o=>o.item.code===b.methodCode),method=offer?.item;
   const chosen=(previous?adapters.find(a=>a.provider===previous.provider):undefined)??offer?.adapter??adapter;
   if(previous&&chosen.provider!==previous.provider)throw new PaymentError('provider_unavailable');
   if(!previous&&allowanceType(order)==='time_only'&&chosen instanceof EcoCashCheckoutAdapter)throw new EcoCashCheckoutError('time_only_ecocash_unsupported');
   // A payment that was begun before may be shown again, long after another window was opened.
   if(previous)await endOtherWindows(request,demo);
   let result:{attemptId:string;state:string;redirectUrl:string|null;failureCode?:string};
   if(!config.enabled||!location.rowCount){
    if(!previous)return reply.code(!config.enabled?404:409).send({error:!config.enabled?'payments_disabled':'site_unavailable'});
    // Exact read-only recovery precedes new-sale gates. In particular an
    // unknown attempt cannot re-initiate while checkout or its site is paused.
    result={attemptId:previous.id,state:previous.state,redirectUrl:previous.redirect_url,...(previous.initiation_failure_code?{failureCode:previous.initiation_failure_code}:{})};
   }else{
    let persist:((client:import('pg').PoolClient,attemptId:string)=>Promise<void>)|undefined;
    if(chosen instanceof EcoCashCheckoutAdapter&&!previous){const msisdn=payerNumber(b.payerMsisdn);persist=(client,attemptId)=>persistEcoCashContext(client,chosen.config,attemptId,msisdn);}
    if(chosen instanceof EcoCashManualAdapter)persist=(client,attemptId)=>openEcoCashManualPayment(client,chosen.config,attemptId);
    // Last before a new attempt is saved and its provider asked: if this fails, there is no payment.
    const payAlone=async(client:import('pg').PoolClient,attemptId:string)=>{await persist?.(client,attemptId);await lockGuestWindows(client,id);await endOtherWindows(request,demo);};
    result=await beginProviderPayment(pool,id,request.params.id,key,b.siteId,b.methodCode,{method,merchantEnabledCodes:list.merchant,siteQualifiedCodes:list.site},chosen,payAlone,row=>assertCurrentCheckoutAgent(request,demo,row),async client=>
     !!(await client.query('SELECT id FROM sales_locations WHERE id=$1 AND enabled FOR SHARE',[b.siteId])).rowCount,version);
   }
   // A stale quote, or a sale paused since the intent was created, closes an
   // intent that is still waiting for card details instead of presenting it.
   const card=chosen instanceof StripeAdapter?await stripePresentation(pool,id,result.attemptId,chosen,{paused:!config.enabled||!location.rowCount}):null;
   if(card&&'closed' in card)return reply.code(409).send({error:card.closed});
   return {...result,redirectUrl:null,simulation:SIMULATED_PROVIDERS.includes(chosen.provider),
    ...(chosen instanceof StripeAdapter?{stripe:card}:{}),
    ...(chosen instanceof EcoCashCheckoutAdapter?{ecocash:await ecocashPresentation(pool,id,result.attemptId)}:{}),
    ...(chosen instanceof EcoCashManualAdapter?{ecocashManual:await ecocashManualPresentation(pool,manual,id,request.params.id)}:{}),
   };
  }catch(error){
   if(allowanceFailure(reply,error))return reply;
   if(error instanceof IdentityError)return reply.code(error.status).send({error:error.code});
   if(error instanceof EcoCashCheckoutError)return reply.code(400).send({error:error.code});
   if(error instanceof EcoCashManualError)return reply.code(error.status).send({error:error.code});
   return reply.code(error instanceof AgentCheckoutError?error.status:error instanceof PaymentError?409:503).send({error:error instanceof PaymentError||error instanceof AgentCheckoutError?error.code:'payment_unavailable'});
  }
 });
 for(const version of [1,2] as const) app.get<{Params:{id:string}}>(`/v${version}/orders/:id/status`,async(request,reply)=>{
  const id=await account(request,reply);if(!id)return;
  if(!uuid.test(request.params.id))return reply.code(404).send({error:'order_not_found'});
  try {
   const order=(await pool.query('SELECT id,bundle_id,price_minor,currency,byte_limit::text,validity_seconds,allowance_type,phones,status,created_at,quote_expires_at,purchase_mode,expired_unused_at FROM purchase_orders WHERE id=$1 AND customer_id=$2',[request.params.id,id])).rows[0];
   if(!order)return reply.code(404).send({error:'order_not_found'});
   const attempts=(await pool.query('SELECT id,provider,state,initiation_failure_code AS "failureCode",created_at AS "createdAt",updated_at AS "updatedAt" FROM provider_payment_attempts WHERE order_id=$1 AND customer_id=$2 ORDER BY created_at DESC LIMIT 10',[order.id,id])).rows;
   const provenance=(await pool.query("SELECT COALESCE(bool_and(provider=ANY($3::text[])),false) AS simulated FROM provider_payment_attempts WHERE order_id=$1 AND customer_id=$2",[order.id,id,SIMULATED_PROVIDERS])).rows[0];
   const e=(await pool.query('SELECT id,revoked_at FROM purchase_entitlements WHERE order_id=$1 AND customer_id=$2',[order.id,id])).rows[0];
   // A partial refund is an operator review; the customer keeps the full bundle.
   const review=(await pool.query("SELECT 1 FROM payment_reviews WHERE order_id=$1 AND resolved_at IS NULL AND reason<>'partial_refund' LIMIT 1",[order.id])).rowCount;
   const charges=(await pool.query('SELECT state,fulfilled_entitlement_id FROM verified_charges WHERE order_id=$1',[order.id])).rows;
   const fulfillmentState=review?'pending_review':e?.revoked_at?'reversed':charges.some(c=>c.state==='succeeded'&&c.fulfilled_entitlement_id===e?.id)?'fulfilled':charges.some(c=>c.state==='reversed')?'reversed':'unconfirmed';
   return {order:(await withAgentCheckoutSources(pool,[withPhones(order,version)]))[0],attempts,entitlementId:e&&!e.revoked_at?e.id:null,entitlementRevokedAt:e?.revoked_at??null,fulfillmentState,safeToRequote:!!order.expired_unused_at,
    ...(attempts.some(a=>a.provider.startsWith('ecocash_manual'))?{ecocashManual:await ecocashManualPresentation(pool,manual,id,order.id)}:{}),simulation:order.purchase_mode==='demo'||provenance.simulated};
  }catch(error){return allowanceFailure(reply,error)??reply.code(503).send({error:'payment_unavailable'});}
 });
 for(const version of [1,2] as const) app.post<{Params:{id:string}}>(`/v${version}/orders/:id/expire-unused`,{onRequest:limits.customer(10),schema:{body:{type:'object',additionalProperties:false}}},async(request,reply)=>{
  const id=await account(request,reply);if(!id)return;
  if(!uuid.test(request.params.id))return reply.code(404).send({error:'order_not_found'});
  try{return await expireUnusedOrder(pool,id,request.params.id,version,{providers:adapters,beforeExpiry:true});}
  catch(error){return allowanceFailure(reply,error)??reply.code(error instanceof PaymentError?(error.code==='order_not_found'?404:409):503).send({error:error instanceof PaymentError?error.code:'payment_unavailable'});}
 });
 // The code stays accepted while new payments are paused: the money may already
 // have been sent. It is a claim for staff to check and settles nothing.
 if(manual)for(const version of [1,2] as const) app.post<{Params:{id:string}}>(`/v${version}/orders/:id/ecocash-code`,{onRequest:limits.customer(10),
  schema:{body:{type:'object',required:['code'],additionalProperties:false,properties:{code:{type:'string',maxLength:64}}}}},async(request,reply)=>{
  const id=await account(request,reply);if(!id)return;
  if(!uuid.test(request.params.id))return reply.code(404).send({error:'order_not_found'});
  try{
   const order=(await pool.query('SELECT allowance_type FROM purchase_orders WHERE id=$1 AND customer_id=$2',[request.params.id,id])).rows[0];
   if(!order)return reply.code(404).send({error:'order_not_found'});
   assertAllowanceContract(order,version);
   // The code says that the money was sent, perhaps long after the payment was begun.
   await endOtherWindows(request,demo);
   await submitApprovalCode(pool,id,request.params.id,object(request.body).code);
   return {ecocashManual:await ecocashManualPresentation(pool,manual,id,request.params.id)};
  }catch(error){
   const known=error instanceof EcoCashManualError||error instanceof IdentityError;
   return allowanceFailure(reply,error)??reply.code(known?error.status:503).send({error:known?error.code:'payment_unavailable'});
  }
 });
 if(mock)for(const version of [1,2] as const) app.post<{Params:{id:string}}>(`/v${version}/orders/:id/mock-payment`,{onRequest:limits.customer(10)},async(request,reply)=>{const id=await account(request,reply);if(!id)return;const b=object(request.body);if(!uuid.test(request.params.id)||!['success','failed','reversed'].includes(b.outcome))return reply.code(400).send({error:'invalid_mock_outcome'});try{const target=(await pool.query('SELECT m.reference,m.state,a.id AS attempt_id,o.allowance_type FROM mock_provider_payments m JOIN provider_payment_attempts a ON a.provider_reference=m.reference JOIN purchase_orders o ON o.id=m.order_id WHERE o.id=$1 AND o.customer_id=$2 AND o.purchase_mode=\'checkout\' AND a.provider=\'mock\' ORDER BY a.created_at DESC LIMIT 1',[request.params.id,id])).rows[0];if(!target)return reply.code(404).send({error:'order_not_found'});assertAllowanceContract(target,version);const next=b.outcome==='success'?'verified_success':b.outcome;if(target.state==='reversed'&&next!=='reversed')return reply.code(409).send({error:'reversal_is_final'});await pool.query("UPDATE mock_provider_payments SET state=$2 WHERE reference=$1 AND (state<>'reversed' OR $2='reversed')",[target.reference,next]);return {...await reconcileProviderPayment(pool,target.attempt_id,mock),simulation:true};}catch(error){return allowanceFailure(reply,error)??reply.code(503).send({error:'payment_unavailable'});}});
 let running:Promise<void>|undefined,timer:ReturnType<typeof setInterval>|undefined;
 // Each provider's worker claims only its own jobs; one provider's outage
 // cannot block reconciliation for another.
 const tick=()=>{if(running||!adapters.length)return;running=Promise.all(adapters.map(a=>processPaymentReconciliation(pool,a).catch(()=>{console.error('Payment reconciliation unavailable');}))).then(()=>{}).finally(()=>{running=undefined;});};
 // Housekeeping (stale initiations, abandoned agent links, deferred invoices)
 // runs once a minute beside the reconciliation worker, never overlapping itself.
 const maintain=createPaymentMaintenance(pool,adapters);
 let maintaining:Promise<void>|undefined,maintenanceTimer:ReturnType<typeof setInterval>|undefined;
 const housekeeping=()=>{if(maintaining||!adapters.length)return;maintaining=maintain().finally(()=>{maintaining=undefined;});};
 if(adapter&&process.env.PAYMENT_RECONCILIATION_WORKER_ENABLED!=='false')app.addHook('onReady',async()=>{tick();timer=setInterval(tick,2000);timer.unref();maintenanceTimer=setInterval(housekeeping,60000);maintenanceTimer.unref();});
 return async()=>{if(timer)clearInterval(timer);if(maintenanceTimer)clearInterval(maintenanceTimer);await running;await maintaining;};
}
