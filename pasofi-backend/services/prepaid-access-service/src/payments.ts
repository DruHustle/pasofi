import {allowanceType,assertAllowanceContract,assertAllowanceSale,allowanceSaleAvailable,type AllowanceContractVersion} from './allowances.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {eligibleMethod,SETTLEMENT_PROVIDERS,type PaymentAdapter as Adapter,type MethodEligibility as Eligibility} from './payment-provider.js';
import {issueDigitalInvoice,InvoiceError} from './invoices.js';
import {requestPaymentReconciliation} from './reconciliation-jobs.js';
import {AgentCheckoutError,lockAgentCheckoutForOrder,reserveAgentCheckout,assertAgentAttemptReplay,fulfillAgentCheckout,releaseCanceledAgentCheckout,releaseRejectedAgentCheckout,type AgentCheckoutRow} from './agent-checkouts.js';
export class PaymentError extends Error {constructor(public readonly code:string){super(code);}}
async function tx<T>(pool:Pool,fn:(client:PoolClient)=>Promise<T>):Promise<T>{const client=await pool.connect();try{await client.query('BEGIN');const r=await fn(client);await client.query('COMMIT');return r;}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}}
// The checkout boundary authenticates ownership and supplies the server's
// merchant-enabled, site-qualified method and immutable order terms.
// persistContext runs in the attempt-creation transaction, so provider-specific
// context (e.g. a sealed payer number) is durable before any provider call.
export async function beginProviderPayment(pool:Pool,customerId:string,orderId:string,requestKey:string,siteId:string,methodCode:string,eligibility:Eligibility,adapter:Adapter,
 persistContext?:(client:PoolClient,attemptId:string)=>Promise<void>,authorizeAgent?:(row:AgentCheckoutRow)=>Promise<void>,siteAvailable?:(client:PoolClient)=>Promise<boolean>,allowanceVersion:AllowanceContractVersion=1){
 if(!SETTLEMENT_PROVIDERS.includes(adapter.provider))throw new PaymentError('provider_unavailable');
 customerId=customerId.toLowerCase();orderId=orderId.toLowerCase();requestKey=requestKey.toLowerCase();siteId=siteId.toLowerCase();
 const attempt=await tx(pool,async client=>{
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${customerId}:${requestKey}`]);
  const order=await client.query('SELECT * FROM purchase_orders WHERE id=$1 AND customer_id=$2 FOR UPDATE',[orderId,customerId]);
  if(!order.rowCount)throw new PaymentError('order_not_found');
  assertAllowanceContract(order.rows[0],allowanceVersion);
  const attribution=await lockAgentCheckoutForOrder(client,orderId);
  // PostgreSQL can evaluate a SELECT projection before waiting for its row lock.
  // Check the deadline on a fresh statement after acquiring the order.
  const payable=(await client.query(`SELECT status='awaiting_payment' AND expired_unused_at IS NULL
    AND quote_expires_at>clock_timestamp() AS payable FROM purchase_orders WHERE id=$1`,[orderId])).rows[0].payable;
  const previous=await client.query('SELECT * FROM provider_payment_attempts WHERE customer_id=$1 AND request_key=$2',[customerId,requestKey]);
  if(previous.rowCount){
   let row=previous.rows[0];
   if(row.order_id!==orderId||row.site_id!==siteId||row.method_code!==methodCode||row.provider!==adapter.provider)throw new PaymentError('idempotency_conflict');
   const agentReplayAllowed=attribution?assertAgentAttemptReplay(attribution,order.rows[0],siteId,methodCode,adapter.provider):true;
   // A lost response may still require remote creation. Recheck the site after
   // acquiring the order lock, while preserving read-only recovery of this
   // exact attempt when a concurrent pause has already committed.
   const canInitiate=payable&&agentReplayAllowed&&allowanceSaleAvailable(order.rows[0],siteId)&&(!siteAvailable||row.provider_reference||!['initiating','unknown'].includes(row.state)||await siteAvailable(client));
   const age=(Date.now()-new Date(row.created_at).getTime())/1000;
   if(canInitiate&&!row.provider_reference&&row.state==='initiating'&&adapter.initiationReplaySeconds!==undefined
    &&Number.isFinite(age)&&age>=0&&age<adapter.initiationReplaySeconds){
    // Persist overlap before allowing another remote request. A first request
    // that subsequently receives a validation error can no longer prove that
    // this attempt never created an intent. Stripe does not cache validation
    // failures in its idempotency layer, so every uncertain replay stays open.
    const marked=await client.query("UPDATE provider_payment_attempts SET state='unknown',updated_at=now() WHERE id=$1 AND state='initiating' AND provider_reference IS NULL RETURNING *",[row.id]);
    row=marked.rows[0]??(await client.query('SELECT * FROM provider_payment_attempts WHERE id=$1',[row.id])).rows[0];
   }
   return {created:false,payable:!!canInitiate,row,order:order.rows[0],attribution};
  }
  assertAllowanceSale(order.rows[0],allowanceVersion,siteId);
  if(!payable)throw new PaymentError('order_not_payable');
  // The boundary locks the current site row until this attempt commits. Its
  // earlier public availability read alone cannot serialize a site pause.
  if(siteAvailable&&!await siteAvailable(client))throw new PaymentError('site_unavailable');
  const method=eligibility?.method as {code?:unknown}|undefined;
  if(method?.code!==methodCode || !eligibleMethod(method,order.rows[0].currency,order.rows[0].price_minor,eligibility.merchantEnabledCodes,eligibility.siteQualifiedCodes))throw new PaymentError('method_not_qualified');
  const unresolved=await client.query("SELECT id FROM provider_payment_attempts WHERE order_id=$1 AND state IN ('initiating','unknown','pending','review')",[orderId]);
  if(unresolved.rowCount)throw new PaymentError('payment_pending');
  if(attribution){
   if(!authorizeAgent)throw new AgentCheckoutError('agent_checkout_unavailable');
   await authorizeAgent(attribution);
   await reserveAgentCheckout(client,attribution,order.rows[0],siteId,methodCode,adapter.provider);
  }
  const id=randomUUID();
  const created=await client.query("INSERT INTO provider_payment_attempts(id,order_id,customer_id,request_key,site_id,method_code,provider,allowance_contract_version,state) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'initiating') RETURNING *",[id,orderId,customerId,requestKey,siteId,methodCode,adapter.provider,allowanceVersion]);
  if(persistContext)await persistContext(client,id);
  return {created:true,payable,row:created.rows[0],order:order.rows[0],attribution};
 });
 const age=(Date.now()-new Date(attempt.row.created_at).getTime())/1000;
 const replay=!attempt.created && attempt.payable && !attempt.row.provider_reference && ['initiating','unknown'].includes(attempt.row.state)
  && adapter.initiationReplaySeconds!==undefined && Number.isFinite(age) && age>=0 && age<adapter.initiationReplaySeconds;
 if(!attempt.created&&!replay)return {attemptId:attempt.row.id,state:attempt.row.state,redirectUrl:attempt.row.redirect_url as string|null,
  ...(attempt.row.initiation_failure_code?{failureCode:attempt.row.initiation_failure_code as string}:{})};
  // A lost response may mean Stripe never received the original request. Reusing
  // its idempotency key can therefore create a new intent, so an ambiguous retry
  // must still satisfy today's merchant/method/site qualification. A known
  // reference remains readable above and can always reconcile existing money.
  if(replay){
   assertAllowanceSale(attempt.order,allowanceVersion,siteId);
   const method=eligibility?.method as {code?:unknown}|undefined;
   if(method?.code!==methodCode||!eligibleMethod(method,attempt.order.currency,attempt.order.price_minor,eligibility.merchantEnabledCodes,eligibility.siteQualifiedCodes))throw new PaymentError('method_not_qualified');
   if(attempt.attribution){if(!authorizeAgent)throw new AgentCheckoutError('agent_checkout_unavailable');await authorizeAgent(attempt.attribution);}
  }
 let initiated:Awaited<ReturnType<Adapter['initiate']>>;
 try{initiated=await adapter.initiate({attemptId:attempt.row.id,orderId,customerId,siteId,amountMinor:attempt.order.price_minor,currency:attempt.order.currency,methodCode,eligibility});}
 catch{initiated={state:'unknown'};}
 // An earlier request for this attempt may still have reached the provider. An
 // agent sale stays reserved too: failing it would close the agent's link, while
 // the same attempt can be retried and is settled below once its quote ends.
 if(initiated.state==='not_created'&&(!attempt.created||attempt.attribution))initiated={state:'unknown'};
 try {
  if(initiated.state==='not_created'||(initiated.state==='failed'&&initiated.failure)){
   const failure=initiated.state==='failed'?initiated.failure:undefined;
   return await tx(pool,async client=>{
    // Serialize the terminal decision against replay authorization and stock
    // reservation. Only our new, never-overlapped request is conclusive.
    await client.query('SELECT id FROM purchase_orders WHERE id=$1 FOR UPDATE',[orderId]);
    let rejected=false;
    if(attempt.created&&(adapter.provider==='stripe'||adapter.provider==='stripe_test')){
     rejected=!!(await client.query(`UPDATE provider_payment_attempts SET state='failed',initiation_failure_code=$2,
       initiation_provider_request_id=$3,updated_at=now()
      WHERE id=$1 AND state='initiating' AND provider_reference IS NULL RETURNING id`,
      [attempt.row.id,failure?.code??null,failure?.providerRequestId??null])).rowCount;
    }
    if(rejected)await releaseRejectedAgentCheckout(client,orderId,attempt.row.id);
    else await client.query("UPDATE provider_payment_attempts SET state='unknown',updated_at=now() WHERE id=$1 AND state='initiating' AND provider_reference IS NULL",[attempt.row.id]);
    const saved=(await client.query('SELECT state,redirect_url,initiation_failure_code FROM provider_payment_attempts WHERE id=$1',[attempt.row.id])).rows[0];
    return {attemptId:attempt.row.id,state:saved.state,redirectUrl:saved.redirect_url as string|null,
     ...(saved.initiation_failure_code?{failureCode:saved.initiation_failure_code as string}:{})};
   });
  }
  const row=await pool.query(`WITH updated AS (
    UPDATE provider_payment_attempts SET state=$2,provider_reference=$3,redirect_url=$4,updated_at=now()
    WHERE id=$1 AND state IN ('initiating','unknown') RETURNING id,state,redirect_url,provider_reference
   ), scheduled AS (
    INSERT INTO payment_reconciliation_jobs(attempt_id) SELECT id FROM updated WHERE provider_reference IS NOT NULL
    ON CONFLICT (attempt_id) DO NOTHING
   ) SELECT state,redirect_url FROM updated`,[attempt.row.id,initiated.state==='initiated'?'pending':initiated.state,initiated.referenceNumber??null,initiated.state==='initiated'?initiated.redirectUrl:null]);
  // A webhook or a simultaneous retry can bind the intent before this response arrives.
  // Read the committed outcome in a new statement, after the conditional update has waited.
  const saved = row.rows[0] ?? (await pool.query(
    'SELECT state,redirect_url FROM provider_payment_attempts WHERE id=$1', [attempt.row.id]
  )).rows[0];
  return {attemptId:attempt.row.id,state:saved.state,redirectUrl:saved.redirect_url};
 }catch(error){
  // The remote call may already have created a charge. Never initiate again.
  const pgError=error as {code?:string;constraint?:string};
  if(pgError.code==='23505' && pgError.constraint==='provider_payment_attempts_provider_reference_key') {
   await tx(pool,async client=>{
    await client.query("UPDATE provider_payment_attempts SET state='review',updated_at=now() WHERE id=$1 AND state IN ('initiating','unknown')",[attempt.row.id]);
    await client.query("INSERT INTO payment_reviews(id,order_id,reason) VALUES ($1,$2,'provider_reference_conflict')",[randomUUID(),orderId]);
   });
   return {attemptId:attempt.row.id,state:'review',redirectUrl:null};
  }
  await pool.query("UPDATE provider_payment_attempts SET state='unknown',updated_at=now() WHERE id=$1 AND state='initiating'",[attempt.row.id]);
  return {attemptId:attempt.row.id,state:'unknown',redirectUrl:null};
 }
}
// A customer may abandon an unpaid checkout. Without cancellation options only an
// expired quote with no provider attempt can be closed. With them, the customer may
// close it at any time: each open provider intent must first be cancelled by a
// provider that proves no money moved. Anything ambiguous keeps the order open.
export type UnpaidCancellation={providers:readonly Adapter[];beforeExpiry:boolean};
type ExpiryAttempt={id:string;provider:string;state:string;provider_reference:string|null;customer_id:string;site_id:string;method_code:string};
// Locks the order and applies every closure precondition. Returns null when an
// earlier request already closed it.
async function lockExpirableOrder(client:PoolClient,customerId:string,orderId:string,version:AllowanceContractVersion,cancellation:UnpaidCancellation|undefined){
 const found=await client.query(`SELECT purchase_mode,status,allowance_type,price_minor,currency,expired_unused_at,quote_expires_at<=clock_timestamp() AS expired
  FROM purchase_orders WHERE id=$1 AND customer_id=$2 FOR UPDATE`,[orderId,customerId]);
 if(!found.rowCount)throw new PaymentError('order_not_found');
 const order=found.rows[0];assertAllowanceContract(order,version);
 if(order.purchase_mode!=='checkout')throw new PaymentError('wrong_order_mode');
 if(order.expired_unused_at)return null;
 if(order.status!=='awaiting_payment')throw new PaymentError('order_not_expirable');
 if(!order.expired&&!cancellation?.beforeExpiry)throw new PaymentError('quote_still_valid');
 const settled=await client.query(`SELECT EXISTS(SELECT 1 FROM verified_charges WHERE order_id=$1)
   OR EXISTS(SELECT 1 FROM purchase_entitlements WHERE order_id=$1) AS present`,[orderId]);
 if(settled.rows[0].present)throw new PaymentError('payment_attempt_exists');
 const attempts:ExpiryAttempt[]=(await client.query(`SELECT id,provider,state,provider_reference,customer_id,site_id,method_code
   FROM provider_payment_attempts WHERE order_id=$1 ORDER BY created_at`,[orderId])).rows;
 // Agent-prepared card checkouts keep their reserved stock until the provider's
 // own terminal outcome; the customer cannot close them here.
 if(attempts.length&&(!cancellation||await lockAgentCheckoutForOrder(client,orderId)))throw new PaymentError('payment_attempt_exists');
 return {order,attempts};
}
const expiredResult=(orderId:string,replayed:boolean)=>({orderId,state:'expired_unused' as const,safeToRequote:true as const,replayed});
export async function expireUnusedOrder(pool:Pool,customerId:string,orderId:string,version:AllowanceContractVersion=1,cancellation?:UnpaidCancellation){
 // 1. Claim: decide under the order lock which open intents need a provider
 //    cancellation. With none, the quote closes in this same transaction.
 const plan=await tx(pool,async client=>{
  const locked=await lockExpirableOrder(client,customerId,orderId,version,cancellation);
  if(!locked)return {done:expiredResult(orderId,true)};
  const open:{attempt:ExpiryAttempt;provider:Adapter}[]=[];
  for(const attempt of locked.attempts){
   if(attempt.state==='failed')continue;
   const provider=cancellation!.providers.find(item=>item.provider===attempt.provider&&item.cancelUnpaid);
   if(attempt.state!=='pending'||!attempt.provider_reference||!provider)throw new PaymentError('payment_attempt_exists');
   open.push({attempt,provider});
  }
  if(!open.length){
   await client.query('UPDATE purchase_orders SET expired_unused_at=clock_timestamp() WHERE id=$1',[orderId]);
   return {done:expiredResult(orderId,false)};
  }
  return {open,priceMinor:locked.order.price_minor as number,currency:locked.order.currency as string};
 });
 if('done' in plan)return plan.done;
 // 2. Provider calls hold neither the order lock nor a pooled connection.
 //    Stripe cancellation is idempotent, so a concurrent close is harmless.
 const canceled=new Map<string,string>();
 for(const {attempt,provider} of plan.open){
  const outcome=await provider.cancelUnpaid!({referenceNumber:attempt.provider_reference!,amountMinor:plan.priceMinor,currency:plan.currency,
   attemptId:attempt.id,orderId,customerId:attempt.customer_id,siteId:attempt.site_id,methodCode:attempt.method_code});
  if(outcome!=='canceled')throw new PaymentError('payment_in_progress');
  canceled.set(attempt.id,attempt.provider_reference!);
 }
 // 3. Re-lock and apply only if nothing changed meanwhile: a new attempt,
 //    a charge or a different binding keeps the order open.
 return tx(pool,async client=>{
  const locked=await lockExpirableOrder(client,customerId,orderId,version,cancellation);
  if(!locked)return expiredResult(orderId,true);
  for(const attempt of locked.attempts){
   if(attempt.state==='failed')continue;
   if(attempt.state!=='pending'||canceled.get(attempt.id)!==attempt.provider_reference)throw new PaymentError('payment_attempt_exists');
  }
  // The provider's own verified status still settles each attempt, and releases
  // any reserved agent stock, through the ordinary reconciliation worker.
  for(const attemptId of canceled.keys())await requestPaymentReconciliation(client,attemptId);
  await client.query('UPDATE purchase_orders SET expired_unused_at=clock_timestamp() WHERE id=$1',[orderId]);
  return expiredResult(orderId,false);
 });
}
// An agent's card link reserves one stock unit when payment starts. Stripe keeps
// an abandoned or declined intent payable indefinitely, so after the link and
// quote have both expired plus a grace period, an intent still waiting for card
// details is cancelled at Stripe. The ordinary reconciliation worker then sees
// the verified cancellation and releases the unit. Intents that are processing,
// awaiting authentication or paid are never cancelled here.
export const AGENT_CHECKOUT_RELEASE_GRACE_SECONDS=60*60;
// asOf defaults to the database clock; an explicit instant is for evaluation only.
export async function sweepAbandonedAgentCheckouts(pool:Pool,adapter:Adapter,options:{graceSeconds?:number;limit?:number;skip?:readonly string[];asOf?:Date}={}){
 const graceSeconds=options.graceSeconds??AGENT_CHECKOUT_RELEASE_GRACE_SECONDS,limit=options.limit??20;
 if(!Number.isInteger(graceSeconds)||graceSeconds<0||!Number.isInteger(limit)||limit<1||limit>100)throw new PaymentError('invalid_sweep');
 const result={canceled:[] as string[],inProgress:[] as string[],unavailable:[] as string[]};
 if(!adapter.cancelUnpaid||(adapter.provider!=='stripe'&&adapter.provider!=='stripe_test'))return result;
 const candidates=(await pool.query(`SELECT a.id,a.provider_reference,a.order_id,a.customer_id,a.site_id,a.method_code,o.price_minor,o.currency
  FROM agent_checkouts c JOIN purchase_orders o ON o.id=c.order_id JOIN provider_payment_attempts a ON a.order_id=c.order_id
  WHERE c.stock_state='reserved' AND c.closed_at IS NULL AND o.status='awaiting_payment'
   AND a.provider=$1 AND a.state IN ('pending','unknown') AND a.provider_reference IS NOT NULL
   AND GREATEST(c.expires_at,o.quote_expires_at)<=COALESCE($5::timestamptz,now())-make_interval(secs=>$2)
   AND NOT EXISTS(SELECT 1 FROM verified_charges v WHERE v.order_id=c.order_id)
   AND a.id<>ALL($3::uuid[])
  ORDER BY c.reserved_at,a.id LIMIT $4`,[adapter.provider,graceSeconds,[...(options.skip??[])],limit,options.asOf??null])).rows;
 // No database connection or lock is held while Stripe is called.
 for(const row of candidates){
  try{
   const outcome=await adapter.cancelUnpaid({referenceNumber:row.provider_reference,amountMinor:row.price_minor,currency:row.currency,
    attemptId:row.id,orderId:row.order_id,customerId:row.customer_id,siteId:row.site_id,methodCode:row.method_code},{includeRequiresAction:false});
   if(outcome==='canceled'){await requestPaymentReconciliation(pool,row.id);result.canceled.push(row.id);}
   else result.inProgress.push(row.id);
  }catch{result.unavailable.push(row.id);}
 }
 return result;
}
// A create request whose response never arrived leaves no reference to check, so
// its order could be neither paid nor cancelled. Once the quote has been over
// for a while no retry can create anything, and the provider's own list says
// whether the payment exists. Only its complete answer closes the attempt; the
// customer never received the details needed to pay it in either case.
export const LOST_INITIATION_GRACE_SECONDS=600;
export async function settleLostInitiations(pool:Pool,adapter:Adapter,options:{skip?:readonly string[];limit?:number}={}){
 const result={recovered:[] as string[],closed:[] as string[],unavailable:[] as string[]};
 if(!adapter.findInitiated||(adapter.provider!=='stripe'&&adapter.provider!=='stripe_test'))return result;
 const candidates=(await pool.query(`SELECT a.id,a.order_id,a.customer_id,a.site_id,a.method_code,a.created_at,o.quote_expires_at,o.price_minor,o.currency
  FROM provider_payment_attempts a JOIN purchase_orders o ON o.id=a.order_id
  WHERE a.provider=$1 AND a.state='unknown' AND a.provider_reference IS NULL AND o.status='awaiting_payment'
   AND GREATEST(a.updated_at,o.quote_expires_at)<=now()-make_interval(secs=>$2) AND a.id<>ALL($3::uuid[])
  ORDER BY a.created_at,a.id LIMIT $4`,[adapter.provider,LOST_INITIATION_GRACE_SECONDS,[...(options.skip??[])],options.limit??20])).rows;
 // No database connection or lock is held while Stripe is called.
 for(const row of candidates){
  try{
   const reference=await adapter.findInitiated({attemptId:row.id,orderId:row.order_id,customerId:row.customer_id,siteId:row.site_id,methodCode:row.method_code,
    amountMinor:row.price_minor,currency:row.currency},new Date(row.created_at.getTime()-300_000),new Date(Math.max(row.created_at.getTime(),row.quote_expires_at.getTime())+300_000));
   await tx(pool,async client=>{
    await client.query('SELECT id FROM purchase_orders WHERE id=$1 FOR UPDATE',[row.order_id]);
    const changed=await client.query(`UPDATE provider_payment_attempts SET state=$2,provider_reference=$3,updated_at=now()
     WHERE id=$1 AND state='unknown' AND provider_reference IS NULL RETURNING id`,[row.id,reference?'pending':'failed',reference]);
    if(!changed.rowCount)return;
    if(reference)await client.query('INSERT INTO payment_reconciliation_jobs(attempt_id) VALUES($1) ON CONFLICT(attempt_id) DO NOTHING',[row.id]);
    else await releaseRejectedAgentCheckout(client,row.order_id,row.id);
    (reference?result.recovered:result.closed).push(row.id);
   });
  }catch{result.unavailable.push(row.id);}
 }
 return result;
}
export async function markStaleInitiationsUnknown(pool:Pool,minimumAgeSeconds:number,attemptId?:string){
 if(!Number.isInteger(minimumAgeSeconds)||minimumAgeSeconds<60)throw new PaymentError('invalid_stale_age');
 const rows=await pool.query("UPDATE provider_payment_attempts SET state='unknown',updated_at=now() WHERE state='initiating' AND updated_at<now()-make_interval(secs=>$1) AND ($2::uuid IS NULL OR id=$2) RETURNING id",[minimumAgeSeconds,attemptId??null]);return rows.rowCount??0;
}
// The customer keeps the full bundle after a partial refund, so a person must
// review it. Agent commission is flagged in the same transaction.
async function settleFulfilledCharge(client:PoolClient,orderId:string,chargeId:string,entitlementId:string,refundedMinor:number|undefined){
 const partial=(refundedMinor??0)>0;
 await fulfillAgentCheckout(client,orderId,chargeId,entitlementId,partial);
 if(partial)await client.query("INSERT INTO payment_reviews(id,order_id,charge_id,reason) VALUES ($1,$2,$3,'partial_refund') ON CONFLICT(charge_id,reason) DO NOTHING",[randomUUID(),orderId,chargeId]);
}
// Invoice issuance runs in a savepoint. A failure (for example missing or
// unreadable delivery keys) rolls back only the invoice and leaves a durable
// retry marker on the charge; the charge, entitlement and agent settlement
// still commit. paid_invoices.order_id stays unique, so retries never issue a
// second invoice for the order.
const INVOICE_RETRY_FIRST_SECONDS=30,INVOICE_RETRY_MAX_SECONDS=3600;
const invoiceFailureCode=(error:unknown)=>error instanceof InvoiceError&&/^[a-z_]{1,64}$/.test(error.code)?error.code:'invoice_unavailable';
async function issueInvoiceOrDefer(client:PoolClient,chargeId:string):Promise<boolean>{
 await client.query('SAVEPOINT digital_invoice');
 try{await issueDigitalInvoice(client,chargeId);await client.query('RELEASE SAVEPOINT digital_invoice');return true;}
 catch(error){
  await client.query('ROLLBACK TO SAVEPOINT digital_invoice');
  await client.query(`UPDATE verified_charges SET invoice_retry_at=now()+make_interval(secs=>LEAST($3::integer,$4::integer*power(2,LEAST(invoice_retry_count,7))::integer)),
    invoice_retry_count=invoice_retry_count+1,invoice_failure_code=$2 WHERE id=$1`,[chargeId,invoiceFailureCode(error),INVOICE_RETRY_MAX_SECONDS,INVOICE_RETRY_FIRST_SECONDS]);
  console.error('Digital invoice issuance deferred');
  return false;
 }
}
// Issues invoices whose first attempt was deferred. The order and charge are
// locked in the fulfillment transaction's order; an already-issued invoice is
// returned unchanged and simply clears the marker.
export async function retryDeferredInvoices(pool:Pool,limit=10):Promise<{issued:number;deferred:number}>{
 const due=(await pool.query(`SELECT id FROM verified_charges WHERE invoice_retry_at<=now() AND state='succeeded' AND fulfilled_entitlement_id IS NOT NULL
  ORDER BY invoice_retry_at,id LIMIT $1`,[limit])).rows as {id:string}[];
 let issued=0,deferred=0;
 for(const {id} of due){
  const outcome=await tx(pool,async client=>{
   const locked=await client.query(`SELECT c.id FROM provider_payment_attempts a JOIN purchase_orders o ON o.id=a.order_id JOIN verified_charges c ON c.attempt_id=a.id
     WHERE c.id=$1 FOR UPDATE OF a,o`,[id]);
   if(!locked.rowCount)return 'skipped';
   const charge=(await client.query(`SELECT invoice_retry_at<=now() AS due FROM verified_charges WHERE id=$1 AND state='succeeded'
     AND fulfilled_entitlement_id IS NOT NULL AND invoice_retry_at IS NOT NULL FOR UPDATE`,[id])).rows[0];
   if(!charge?.due)return 'skipped';
   if(!await issueInvoiceOrDefer(client,id))return 'deferred';
   await client.query('UPDATE verified_charges SET invoice_retry_at=NULL,invoice_failure_code=NULL WHERE id=$1',[id]);
   return 'issued';
  });
  if(outcome==='issued')issued++;else if(outcome==='deferred')deferred++;
 }
 return {issued,deferred};
}
// Only a direct server-to-server status check may reach the fulfillment transaction.
// Callback and browser payloads must never be passed as payment evidence.
export async function reconcileProviderPayment(pool:Pool,attemptId:string,adapter:Adapter){
 const known=await pool.query(`SELECT a.provider,a.provider_reference,a.order_id,a.customer_id,a.site_id,a.method_code,o.price_minor,o.currency,c.state AS prior_charge_state,c.updated_at::text AS prior_charge_version
  FROM provider_payment_attempts a JOIN purchase_orders o ON o.id=a.order_id LEFT JOIN verified_charges c ON c.attempt_id=a.id WHERE a.id=$1`,[attemptId]);
 if(!known.rowCount||!known.rows[0].provider_reference)throw new PaymentError('reference_unavailable');
 const initial=known.rows[0];
 if(initial.provider!==adapter.provider)throw new PaymentError('provider_mismatch');
 const status=await adapter.check({referenceNumber:initial.provider_reference,amountMinor:initial.price_minor,currency:initial.currency,
  attemptId,orderId:initial.order_id,customerId:initial.customer_id,siteId:initial.site_id,methodCode:initial.method_code,verifyPriorReversal:initial.prior_charge_state==='reversed'});
 if(status.state==='unknown')return {state:'unable_to_verify'};
 if(status.state==='pending')return {state:'pending'};
 if(!['verified_success','failed','reversed'].includes(status.state))return {state:'unable_to_verify'};
 return tx(pool,async client=>{
  const rows=await client.query(`SELECT a.*,o.price_minor,o.currency,o.bundle_id,o.byte_limit::text,o.validity_seconds,o.allowance_type,o.status AS order_status
    FROM provider_payment_attempts a JOIN purchase_orders o ON o.id=a.order_id WHERE a.id=$1 FOR UPDATE OF a,o`,[attemptId]);
  if(!rows.rowCount)throw new PaymentError('reference_unavailable');
  const a=rows.rows[0];
  if(a.provider!==adapter.provider||a.provider_reference!==initial.provider_reference||a.price_minor!==initial.price_minor||a.currency!==initial.currency||a.order_id!==initial.order_id||a.customer_id!==initial.customer_id||a.site_id!==initial.site_id||a.method_code!==initial.method_code)throw new PaymentError('payment_changed');
  const previous=await client.query('SELECT *,updated_at::text AS charge_version FROM verified_charges WHERE attempt_id=$1 FOR UPDATE',[attemptId]);
  // The fulfillment belongs to this exact charge, not merely to its order.
  // Preserve a review or reversal on retries and out-of-order provider replies.
  async function previousOutcome():Promise<'fulfilled'|'pending_review'|'reversed'> {
   const charge=previous.rows[0];
   if(charge.state==='reversed') {
    const review=await client.query("SELECT 1 FROM payment_reviews WHERE charge_id=$1 AND reason='consumed_reversal' AND resolved_at IS NULL LIMIT 1",[charge.id]);
    return review.rowCount?'pending_review':'reversed';
   }
   return charge.fulfilled_entitlement_id?'fulfilled':'pending_review';
  }
  if(status.state==='failed'){
   if(!previous.rowCount)await client.query("UPDATE provider_payment_attempts SET state='failed',updated_at=now() WHERE id=$1",[attemptId]);
   if(!previous.rowCount&&(a.provider==='stripe'||a.provider==='stripe_test')&&status.providerStatus==='canceled')await releaseCanceledAgentCheckout(client,a.order_id);
   const prior=previous.rowCount?await previousOutcome():null;
   return {state:prior==='fulfilled'?'previously_verified':prior??'failed'};
  }
  if(status.state==='reversed'){
   if(!previous.rowCount) {
    // A reversal can arrive before the first successful status check. Persist it
    // so a delayed SUCCESS response cannot subsequently create free access.
    await client.query("INSERT INTO verified_charges(id,order_id,attempt_id,provider_reference,amount_minor,currency,state) VALUES ($1,$2,$3,$4,$5,$6,'reversed')",[randomUUID(),a.order_id,attemptId,a.provider_reference,a.price_minor,a.currency]);
    await client.query("UPDATE provider_payment_attempts SET state='reversed',updated_at=now() WHERE id=$1",[attemptId]);
    return {state:'reversed'};
   }
   const charge=previous.rows[0];
   if(charge.state==='reversed'){
    if(a.provider==='stripe'||a.provider==='stripe_test'){
     await client.query('UPDATE verified_charges SET updated_at=clock_timestamp() WHERE id=$1',[charge.id]);
    }
    return {state:await previousOutcome()};
   }
   await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[a.customer_id]);
   const entitlement=charge.fulfilled_entitlement_id?await client.query('SELECT * FROM purchase_entitlements WHERE id=$1 FOR UPDATE',[charge.fulfilled_entitlement_id]):{rowCount:0,rows:[]};
   const grants=entitlement.rowCount?await client.query("SELECT id FROM access_grants WHERE entitlement_id=$1 AND state <> 'closed'",[entitlement.rows[0].id]):{rowCount:0};
   // An admin reverses a staff-checked EcoCash payment by name and with a reason.
   // That decision is the review, so it must not wait for a second one.
   const decided=a.provider==='ecocash_manual'||a.provider==='ecocash_manual_test';
   const safe=decided||(entitlement.rowCount && !entitlement.rows[0].activated_at && BigInt(entitlement.rows[0].consumed_bytes)===0n && !grants.rowCount);
   if(entitlement.rowCount) {
     // A reversed charge no longer funds future traffic, whether or not its
     // allowance has already been used. Review records are not access gates.
     await client.query('UPDATE purchase_entitlements SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1',[entitlement.rows[0].id]);
     if(grants.rowCount) {
       // A live NAS session may continue using its previously granted quota.
       // Fence issuance and request a physical disconnect until reconciled.
       await client.query(`INSERT INTO network_account_holds(customer_id,grant_id,reason)
         SELECT $1,id,'payment_reversal_active_access' FROM access_grants
         WHERE entitlement_id=$2 AND state<>'closed' ORDER BY issued_at LIMIT 1
         ON CONFLICT(customer_id) DO NOTHING`,[a.customer_id,entitlement.rows[0].id]);
       await client.query(`UPDATE access_grants SET state='uncertain',
         disconnect_requested_at=COALESCE(disconnect_requested_at,now())
         WHERE entitlement_id=$1 AND state<>'closed'`,[entitlement.rows[0].id]);
     }
   }
   if(!safe && entitlement.rowCount)await client.query("INSERT INTO payment_reviews(id,order_id,charge_id,reason) VALUES ($1,$2,$3,'consumed_reversal') ON CONFLICT(charge_id,reason) DO UPDATE SET resolved_at=NULL",[randomUUID(),a.order_id,charge.id]);
   await client.query("UPDATE verified_charges SET state='reversed',updated_at=now() WHERE id=$1",[charge.id]);
   // A full refund is permanent and supersedes an earlier partial refund.
   if(status.providerStatus==='fully_refunded')await client.query("UPDATE payment_reviews SET resolved_at=now() WHERE charge_id=$1 AND reason='partial_refund' AND resolved_at IS NULL",[charge.id]);
   await client.query("UPDATE provider_payment_attempts SET state='reversed',updated_at=now() WHERE id=$1",[attemptId]);
   return {state:safe||!entitlement.rowCount?'reversed':'pending_review'};
  }
  let chargeId:string;
  if(previous.rowCount){
   const charge=previous.rows[0];
   const reinstated=(a.provider==='stripe'||a.provider==='stripe_test')&&charge.state==='reversed'&&
    ['dispute_won','inquiry_closed','partially_refunded'].includes(status.providerStatus??'');
   if(!reinstated){
    if(charge.state==='succeeded'&&charge.fulfilled_entitlement_id)await settleFulfilledCharge(client,a.order_id,charge.id,charge.fulfilled_entitlement_id,status.refundedMinor);
    return {state:await previousOutcome()};
   }
   if(initial.prior_charge_version!==charge.charge_version)return {state:'unable_to_verify'};
   chargeId=charge.id;
   await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[a.customer_id]);
   if(charge.fulfilled_entitlement_id){
    // The exact original Stripe entitlement is restored. Usage, validity
    // and pending NAS accounting all retain their original state.
    const restored=await client.query(`UPDATE purchase_entitlements SET revoked_at=NULL
     WHERE id=$1 AND order_id=$2 AND customer_id=$3 AND source_voucher_id IS NULL RETURNING id`,
     [charge.fulfilled_entitlement_id,a.order_id,a.customer_id]);
    if(!restored.rowCount)throw new PaymentError('payment_changed');
   }
   await client.query("UPDATE payment_reviews SET resolved_at=now() WHERE charge_id=$1 AND reason='consumed_reversal' AND resolved_at IS NULL",[chargeId]);
   await client.query("UPDATE verified_charges SET state='succeeded',updated_at=now() WHERE id=$1",[chargeId]);
   if(charge.fulfilled_entitlement_id){
    await settleFulfilledCharge(client,a.order_id,chargeId,charge.fulfilled_entitlement_id,status.refundedMinor);
    await client.query("UPDATE provider_payment_attempts SET state='succeeded',updated_at=now() WHERE id=$1",[attemptId]);
    return {state:'fulfilled'};
   }
  }else{
   chargeId=randomUUID();
   await client.query("INSERT INTO verified_charges(id,order_id,attempt_id,provider_reference,amount_minor,currency,state) VALUES ($1,$2,$3,$4,$5,$6,'succeeded')",[chargeId,a.order_id,attemptId,a.provider_reference,a.price_minor,a.currency]);
  }
  if(a.order_status==='payment_confirmed'){
   await client.query("INSERT INTO payment_reviews(id,order_id,charge_id,reason) VALUES ($1,$2,$3,'duplicate_charge') ON CONFLICT DO NOTHING",[randomUUID(),a.order_id,chargeId]);
   await client.query("UPDATE provider_payment_attempts SET state='review',updated_at=now() WHERE id=$1",[attemptId]);return {state:'pending_review'};
  }
  const entitlementId=randomUUID();
  await client.query("INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,allowance_type,start_by) VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '30 days')",[entitlementId,a.order_id,a.customer_id,a.bundle_id,a.byte_limit,a.validity_seconds,allowanceType(a)]);
  await client.query('UPDATE verified_charges SET fulfilled_entitlement_id=$2 WHERE id=$1',[chargeId,entitlementId]);
  await client.query("UPDATE purchase_orders SET status='payment_confirmed' WHERE id=$1",[a.order_id]);
  await client.query("UPDATE provider_payment_attempts SET state='succeeded',updated_at=now() WHERE id=$1",[attemptId]);
  await settleFulfilledCharge(client,a.order_id,chargeId,entitlementId,status.refundedMinor);
  // Access never waits for the invoice. A failed issuance is retried later.
  await issueInvoiceOrDefer(client,chargeId);
  return {state:'fulfilled'};
 });
}
