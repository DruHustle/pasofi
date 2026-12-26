// EcoCash "Send Money", checked by a person.
//
// The customer sends the exact price to PasoFi's own EcoCash number and enters
// the approval code from their EcoCash message. A named admin or support user
// finds that code in the wallet's own history and confirms it. The ordinary
// payment ledger then adds the bundle and issues the receipt.
//
// Built for later activation and switched OFF by default; see ECOCASH_MANUAL.md.
// It never shares a switch with the automatic EcoCash checkout.
//
// Trust rules:
// - A code, message or screenshot from a customer is a claim, never evidence.
// - Only a staff decision recorded here can settle a payment, and it must state
//   at least the full price. Selling agents cannot take that decision.
// - One EcoCash payment releases one bundle: the database keeps codes unique.
// - A waiting payment has no reconciliation job. Nothing can change until a
//   person decides, so repeated checks would only raise false alarms.
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import type {Pool,PoolClient} from 'pg';
import {randomUUID} from 'node:crypto';
import {normalizeEcoCashMsisdn} from './ecocash.js';
import type {ClientRateLimits} from './client-rate-limits.js';
import type {PaymentAdapter,PaymentInput,PaymentTerms,VerifiedStatus} from './payment-provider.js';
import {requestPaymentReconciliation} from './reconciliation-jobs.js';
import {reconcileProviderPayment} from './payments.js';

export const ECOCASH_MANUAL_METHOD_CODE='ECOCASH_MANUAL';
export const ECOCASH_MANUAL_METHOD={active:true,code:ECOCASH_MANUAL_METHOD_CODE,name:'EcoCash',currencies:['USD'],minimumAmount:'0.50',maximumAmount:'500.00'};
const maximumMinor=50_000;
export const ECOCASH_MANUAL_SUBMISSIONS=5;
// Codes one customer may have waiting at once, so nobody can bury the queue.
const waitingPerCustomer=3;
export const ECOCASH_MANUAL_UNUSED_DAYS=7;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};

export class EcoCashManualError extends Error {constructor(public readonly code:string,public readonly status=409){super(code);}}
type Wallet={number:string;name:string;hours:{from:string;to:string}};
export type EcoCashManualConfiguration={live:boolean;wallet:Wallet|null;siteIds:Set<string>;newCheckout:boolean};

function readWallet():Wallet|null{
 const env=process.env,name=env.PAMOFI_ECOCASH_MANUAL_NAME??'',hours=/^((?:[01]\d|2[0-3]):[0-5]\d)-((?:[01]\d|2[0-3]):[0-5]\d)$/.exec(env.PAMOFI_ECOCASH_MANUAL_HOURS??'');
 if(name.trim()!==name||name.length<2||name.length>80||/[\x00-\x1f\x7f]/.test(name)||!hours||hours[1]>=hours[2])return null;
 try{return {number:normalizeEcoCashMsisdn(env.PAMOFI_ECOCASH_MANUAL_NUMBER??''),name,hours:{from:hours[1],to:hours[2]}};}catch{return null;}
}
function readSites():Set<string>{
 try{
  const sites:unknown=JSON.parse(process.env.PAMOFI_ECOCASH_MANUAL_SITE_IDS_JSON??'[]');
  if(Array.isArray(sites)&&sites.length<=1000&&sites.every(id=>typeof id==='string'&&uuid.test(id)))return new Set(sites.map(id=>id.toLowerCase()));
 }catch{/* an unreadable list approves no location */}
 return new Set();
}
// Null means this deployment never offered the method. Any other value, also
// with new payments switched off, keeps the checking screen and settlement
// available for money that customers have already sent.
export function ecocashManualConfiguration(demo:boolean):EcoCashManualConfiguration|null{
 const env=process.env;
 if(env.PAMOFI_ECOCASH_MANUAL_ENABLED===undefined)return null;
 const wallet=readWallet(),siteIds=readSites();
 // Real money needs the same production and physical-network gates as cards.
 const ready=demo||(env.APP_ENV==='production'&&env.NODE_ENV==='production'&&env.PAMOFI_PAYMENT_MODE==='production'
  &&env.PAMOFI_CUSTOMER_NETWORK_ENABLED==='true'&&env.PAMOFI_RADIUS_QUALIFIED==='true'&&env.PAMOFI_ROUTER_CONTROL_QUALIFIED==='true');
 return {live:!demo,wallet,siteIds,newCheckout:env.PAMOFI_ECOCASH_MANUAL_ENABLED==='true'&&env.PAMOFI_PAYMENTS_ENABLED==='true'&&!!wallet&&siteIds.size>0&&ready};
}

// Keeps the characters staff will compare, without the spaces people type.
export function approvalCode(value:unknown):{code:string;key:string}{
 const code=typeof value==='string'&&value.length<=64?value.replace(/\s+/g,'').toUpperCase():'';
 const invalid=!/^[A-Z0-9][A-Z0-9.-]{6,38}[A-Z0-9]$/.test(code)||(code.match(/\d/g)?.length??0)<4
  // A phone number is the most likely wrong entry.
  ||/^(?:263|0)?7\d{8}$/.test(code);
 // O/0 and I/L/1 look alike in a message, so they never make a second code.
 const key=code.replace(/[.-]/g,'').replace(/O/g,'0').replace(/[IL]/g,'1');
 if(invalid||key.length<8)throw new EcoCashManualError('invalid_ecocash_code',400);
 return {code,key};
}

async function transaction<T>(pool:Pool,run:(client:PoolClient)=>Promise<T>):Promise<T>{
 const client=await pool.connect();
 try{await client.query('BEGIN');const result=await run(client);await client.query('COMMIT');return result;}
 catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}

// Runs in the attempt-creation transaction. The attempt is bound to itself at
// once: there is no remote request whose answer could be lost.
export async function openEcoCashManualPayment(client:PoolClient,config:EcoCashManualConfiguration,attemptId:string){
 if(!config.newCheckout||!config.wallet)throw new EcoCashManualError('ecocash_payments_paused');
 const opened=await client.query(`INSERT INTO ecocash_manual_payments(attempt_id,order_id,amount_minor,currency,wallet_number,wallet_name)
  SELECT a.id,o.id,o.price_minor,o.currency,$2,$3 FROM provider_payment_attempts a JOIN purchase_orders o ON o.id=a.order_id WHERE a.id=$1`,[attemptId,config.wallet.number,config.wallet.name]);
 if(!opened.rowCount)throw new EcoCashManualError('payment_unavailable',503);
 await client.query("UPDATE provider_payment_attempts SET state='pending',provider_reference=id::text,updated_at=now() WHERE id=$1 AND state='initiating'",[attemptId]);
}

export class EcoCashManualAdapter implements PaymentAdapter {
 readonly provider:'ecocash_manual'|'ecocash_manual_test';
 constructor(readonly config:EcoCashManualConfiguration,private readonly pool:Pool){this.provider=config.live?'ecocash_manual':'ecocash_manual_test';}
 async initiate(input:PaymentInput){return {state:'initiated' as const,referenceNumber:input.attemptId,redirectUrl:''};}
 async check(terms:PaymentTerms):Promise<VerifiedStatus>{
  if(!terms.attemptId||terms.referenceNumber!==terms.attemptId||terms.methodCode!==ECOCASH_MANUAL_METHOD_CODE)return {state:'unknown',providerStatus:null};
  const row=(await this.pool.query('SELECT state,order_id,amount_minor,currency,received_minor FROM ecocash_manual_payments WHERE attempt_id=$1',[terms.attemptId])).rows[0];
  if(!row||row.order_id!==terms.orderId||row.amount_minor!==terms.amountMinor||row.currency!==terms.currency)return {state:'unknown',providerStatus:null};
  const providerStatus=row.state as string;
  if(row.state==='confirmed')return row.received_minor>=row.amount_minor?{state:'verified_success',providerStatus}:{state:'unknown',providerStatus:null};
  if(row.state==='reversed')return {state:'reversed',providerStatus};
  return {state:row.state==='cancelled'?'failed':'pending',providerStatus};
 }
 // A payment closes only while no code waits for a decision.
 async cancelUnpaid(terms:PaymentTerms):Promise<'canceled'|'in_progress'>{
  return transaction(this.pool,async client=>{
   const row=(await client.query('SELECT state FROM ecocash_manual_payments WHERE attempt_id=$1 FOR UPDATE',[terms.attemptId])).rows[0];
   if(row?.state==='cancelled')return 'canceled';
   if(row?.state!=='awaiting_code'&&row?.state!=='not_found')return 'in_progress';
   await closeUnused(client,[terms.attemptId!]);
   return 'canceled';
  });
 }
 // Payments left without a usable code are closed after a week. A customer who
 // did pay can still enter the same code on a new order of the same price.
 async maintain():Promise<void>{
  await transaction(this.pool,async client=>{
   const rows=(await client.query(`SELECT m.attempt_id FROM ecocash_manual_payments m JOIN provider_payment_attempts a ON a.id=m.attempt_id
    WHERE m.state IN ('awaiting_code','not_found') AND m.updated_at<now()-make_interval(days=>$1) AND a.provider=$2
    ORDER BY m.updated_at,m.attempt_id LIMIT 50 FOR UPDATE OF m SKIP LOCKED`,[ECOCASH_MANUAL_UNUSED_DAYS,this.provider])).rows;
   await closeUnused(client,rows.map(row=>row.attempt_id));
  });
 }
}
async function closeUnused(client:PoolClient,attemptIds:string[]){
 for(const id of attemptIds){
  await client.query("UPDATE ecocash_manual_payments SET state='cancelled',updated_at=now() WHERE attempt_id=$1 AND state IN ('awaiting_code','not_found')",[id]);
  await requestPaymentReconciliation(client,id);
 }
}

const localNumber=(number:string)=>`0${number}`;
// What the paying customer may see about their own payment, or null when the
// order has none. `open` is false once new payments are paused or the wallet
// changed: the page then stops asking for money but still accepts a code.
export async function ecocashManualPresentation(db:Pool|PoolClient,config:EcoCashManualConfiguration|null,customerId:string,orderId:string){
 const row=(await db.query(`SELECT m.* FROM ecocash_manual_payments m JOIN provider_payment_attempts a ON a.id=m.attempt_id
  WHERE m.order_id=$1 AND a.customer_id=$2 ORDER BY m.created_at DESC,m.attempt_id DESC LIMIT 1`,[orderId,customerId])).rows[0];
 if(!row)return null;
 const wallet=config?.wallet??null;
 return {state:row.state as string,amountMinor:row.amount_minor as number,currency:row.currency as string,number:localNumber(row.wallet_number),name:row.wallet_name as string,
  open:config?.newCheckout===true&&wallet?.number===row.wallet_number&&wallet?.name===row.wallet_name,hours:wallet?.hours??null,
  code:row.approval_code as string|null,reason:row.state==='not_found'?row.not_found_reason as string:null,submittedAt:row.submitted_at as Date|null,
  submissionsLeft:ECOCASH_MANUAL_SUBMISSIONS-row.submissions};
}
// Lets a customer who left the page to pay find that order again.
export async function withEcoCashManualStates<T extends {id:string}>(db:Pool,rows:T[]):Promise<T[]>{
 if(!rows.length)return rows;
 const found=(await db.query('SELECT DISTINCT ON (order_id) order_id,state FROM ecocash_manual_payments WHERE order_id=ANY($1::uuid[]) ORDER BY order_id,created_at DESC,attempt_id DESC',[rows.map(row=>row.id)])).rows;
 const states=new Map(found.map(row=>[row.order_id,row.state]));
 return rows.map(row=>states.has(row.id)?{...row,ecocash_manual_state:states.get(row.id)}:row);
}
// Records or corrects the customer's approval code. It never settles anything.
export async function submitApprovalCode(pool:Pool,customerId:string,orderId:string,value:unknown){
 const {code,key}=approvalCode(value);
 await transaction(pool,async client=>{
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`ecocash-code:${customerId.toLowerCase()}`]);
  const row=(await client.query(`SELECT m.attempt_id,m.state,m.code_key,m.submissions FROM ecocash_manual_payments m JOIN provider_payment_attempts a ON a.id=m.attempt_id
   WHERE m.order_id=$1 AND a.customer_id=$2 ORDER BY m.created_at DESC,m.attempt_id DESC LIMIT 1 FOR UPDATE OF m`,[orderId,customerId])).rows[0];
  if(!row)throw new EcoCashManualError('order_not_found',404);
  if(row.state==='cancelled')throw new EcoCashManualError('ecocash_payment_closed');
  if(!['awaiting_code','not_found'].includes(row.state)){
   // A repeated tap or a lost answer changes nothing.
   if(row.code_key===key)return;
   throw new EcoCashManualError(row.state==='to_check'?'ecocash_code_being_checked':'ecocash_payment_closed');
  }
  if(row.submissions>=ECOCASH_MANUAL_SUBMISSIONS)throw new EcoCashManualError('ecocash_code_limit');
  const waiting=(await client.query("SELECT count(*)::int AS count FROM ecocash_manual_payments m JOIN provider_payment_attempts a ON a.id=m.attempt_id WHERE a.customer_id=$1 AND m.state='to_check'",[customerId])).rows[0].count;
  if(waiting>=waitingPerCustomer)throw new EcoCashManualError('ecocash_checks_waiting');
  await client.query(`UPDATE ecocash_manual_payments SET state='to_check',approval_code=$2,code_key=$3,submissions=submissions+1,submitted_at=now(),
   not_found_reason=NULL,checked_by=NULL,checked_at=NULL,check_key=NULL,updated_at=now() WHERE attempt_id=$1`,[row.attempt_id,code,key]);
 });
}

type Staff={staffId:string;role:'admin'|'agent'|'support'};
export type EcoCashStaffResolver=(request:FastifyRequest,reply:FastifyReply,roles:Staff['role'][],recentVerification:boolean)=>Promise<Staff|null>;
const paymentSelect=`SELECT m.*,o.bundle_id,o.byte_limit::text,o.validity_seconds,o.allowance_type,l.name AS site_name,a.state AS attempt_state,
  EXISTS(SELECT 1 FROM ecocash_manual_payments d WHERE d.code_key=m.code_key AND d.attempt_id<>m.attempt_id
   AND (d.state='confirmed' OR (d.state='reversed' AND d.reversal_kind='money_returned'))) AS code_used,
  (SELECT count(*)::int FROM ecocash_manual_payments d WHERE d.code_key=m.code_key AND d.attempt_id<>m.attempt_id AND d.state='to_check') AS same_code_waiting
 FROM ecocash_manual_payments m JOIN provider_payment_attempts a ON a.id=m.attempt_id JOIN purchase_orders o ON o.id=m.order_id LEFT JOIN sales_locations l ON l.id=a.site_id`;
// Staff see the payment, never the customer's account.
function staffDto(row:Record<string,any>,staffId:string){
 return {id:row.attempt_id,orderId:row.order_id,state:row.state,code:row.approval_code,submission:row.submissions,submittedAt:row.submitted_at,
  amountMinor:row.amount_minor,currency:row.currency,number:localNumber(row.wallet_number),name:row.wallet_name,
  bundleId:row.bundle_id,byteLimit:row.byte_limit,validitySeconds:row.validity_seconds,allowanceType:row.allowance_type,siteName:row.site_name,
  codeUsed:row.code_used,sameCodeWaiting:row.same_code_waiting,reason:row.not_found_reason,receivedMinor:row.received_minor,
  checkedAt:row.checked_at,checkedByYou:row.checked_by?row.checked_by===staffId:null,checkedBy:row.checked_by,
  reversalKind:row.reversal_kind,reversalNote:row.reversal_note,reversedAt:row.reversed_at,bundleAdded:row.attempt_state==='succeeded'};
}
const listSchema={querystring:{type:'object',additionalProperties:false,properties:{
 view:{type:'string',enum:['waiting','checked'],default:'waiting'},code:{type:'string',minLength:4,maxLength:64},
 before:{type:'string',pattern:'^[0-9a-fA-F-]{36}$'},limit:{type:'integer',minimum:1,maximum:50,default:50},
}}};
type ListQuery={view:'waiting'|'checked';code?:string;before?:string;limit:number};

export function registerEcoCashManualStaff(app:FastifyInstance,pool:Pool|null,demo:boolean,staff:EcoCashStaffResolver,limits:ClientRateLimits){
 const config=ecocashManualConfiguration(demo);if(!pool||!config)return;
 const adapter=new EcoCashManualAdapter(config,pool);
 const fail=(reply:FastifyReply,error:unknown)=>{
  const used=(error as {code?:string;constraint?:string})?.code==='23505'&&(error as {constraint?:string}).constraint==='ecocash_manual_code_used_once';
  if(used)return reply.code(409).send({error:'ecocash_code_used'});
  return reply.code(error instanceof EcoCashManualError?error.status:503).send({error:error instanceof EcoCashManualError?error.code:'unavailable'});
 };
 const read=async(db:Pool|PoolClient,id:string,staffId:string)=>staffDto((await db.query(`${paymentSelect} WHERE m.attempt_id=$1`,[id])).rows[0],staffId);
 // The decision is committed with a reconciliation job, so a crash here only
 // delays the bundle. Settling now means the customer does not wait for it.
 const settle=async(id:string)=>{try{await reconcileProviderPayment(pool,id,adapter);}catch{console.error('EcoCash payment settlement deferred');}};
 const record=(client:PoolClient,actor:string,action:string,id:string,reason:string,details:unknown)=>
  client.query('INSERT INTO commerce_audit(id,actor_id,action,target_id,reason,details) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),actor,action,id,reason,JSON.stringify(details)]);
 const decision=(request:FastifyRequest<{Params:{id:string}}>)=>{
  const key=request.headers['idempotency-key'];
  if(!uuid.test(request.params.id)||typeof key!=='string'||!uuid.test(key))throw new EcoCashManualError('invalid_ecocash_decision',400);
  return {id:request.params.id.toLowerCase(),key:key.toLowerCase(),body:object(request.body)};
 };
 const locked=async(client:PoolClient,id:string)=>{
  const row=(await client.query('SELECT m.*,a.state AS attempt_state FROM ecocash_manual_payments m JOIN provider_payment_attempts a ON a.id=m.attempt_id WHERE m.attempt_id=$1 AND a.provider=$2 FOR UPDATE OF m',[id,adapter.provider])).rows[0];
  if(!row)throw new EcoCashManualError('ecocash_payment_not_found',404);
  return row;
 };
 app.get<{Querystring:ListQuery}>('/v1/staff/ecocash-payments',{schema:listSchema},async(request,reply)=>{
  const s=await staff(request,reply,['admin','support'],false);if(!s)return;
  const {view,code,before,limit}=request.query;
  try{
   let key:string|null=null;if(code!==undefined)key=approvalCode(code).key;
   const rows=(await pool.query(key?`${paymentSelect} WHERE a.provider=$1 AND m.code_key=$3 ORDER BY m.created_at DESC,m.attempt_id DESC LIMIT $2`
    :view==='waiting'?`${paymentSelect} WHERE a.provider=$1 AND m.state='to_check' ORDER BY m.submitted_at,m.attempt_id LIMIT $2`
    :`${paymentSelect} WHERE a.provider=$1 AND m.checked_at IS NOT NULL
      AND ($3::uuid IS NULL OR (m.checked_at,m.attempt_id)<(SELECT p.checked_at,p.attempt_id FROM ecocash_manual_payments p WHERE p.attempt_id=$3))
      ORDER BY m.checked_at DESC,m.attempt_id DESC LIMIT $2`,
    key?[adapter.provider,limit,key]:view==='waiting'?[adapter.provider,limit+1]:[adapter.provider,limit+1,before??null])).rows;
   const page=rows.slice(0,limit);
   const waitingCount=(await pool.query("SELECT count(*)::int AS count FROM ecocash_manual_payments m JOIN provider_payment_attempts a ON a.id=m.attempt_id WHERE a.provider=$1 AND m.state='to_check'",[adapter.provider])).rows[0].count;
   // Totals to compare with the wallet, by the day in Zimbabwe on which each
   // payment was confirmed or its money went back.
   const days=view==='checked'&&!key&&!before?(await pool.query(`SELECT to_char(day,'YYYY-MM-DD') AS day,sum(payments)::int AS payments,sum(received)::text AS "receivedMinor",sum(returned)::text AS "returnedMinor" FROM (
     SELECT (m.checked_at AT TIME ZONE 'Africa/Harare')::date AS day,1 AS payments,m.received_minor AS received,0 AS returned FROM ecocash_manual_payments m JOIN provider_payment_attempts a ON a.id=m.attempt_id
      WHERE a.provider=$1 AND (m.state='confirmed' OR (m.state='reversed' AND m.reversal_kind='money_returned')) AND m.checked_at>now()-interval '14 days'
     UNION ALL SELECT (m.reversed_at AT TIME ZONE 'Africa/Harare')::date,0,0,m.received_minor FROM ecocash_manual_payments m JOIN provider_payment_attempts a ON a.id=m.attempt_id
      WHERE a.provider=$1 AND m.state='reversed' AND m.reversal_kind='money_returned' AND m.reversed_at>now()-interval '14 days') AS movements GROUP BY day ORDER BY day DESC`,[adapter.provider])).rows:undefined;
   return {open:config.newCheckout,simulation:!config.live,hours:config.wallet?.hours??null,waitingCount,payments:page.map(row=>staffDto(row,s.staffId)),
    ...(days?{days}:{}),nextCursor:!key&&view==='checked'&&rows.length>limit?page[limit-1].attempt_id:null};
  }catch(error){return fail(reply,error);}
 });
 app.post<{Params:{id:string}}>('/v1/staff/ecocash-payments/:id/confirm',{onRequest:limits.staff(30)},async(request,reply)=>{
  const s=await staff(request,reply,['admin','support'],false);if(!s)return;
  try{
   const {id,key,body}=decision(request),received=body.receivedMinor;
   if(body.confirmed!==true||!Number.isSafeInteger(body.submission)||!Number.isSafeInteger(received)||Number(received)<1||Number(received)>maximumMinor)throw new EcoCashManualError('invalid_ecocash_decision',400);
   const replayed=await transaction(pool,async client=>{
    const row=await locked(client,id);
    if(row.checked_by===s.staffId&&row.check_key===key&&row.received_minor===received&&row.submissions===body.submission)return true;
    if(['confirmed','reversed'].includes(row.state))throw new EcoCashManualError('ecocash_payment_already_checked');
    if(!['to_check','not_found'].includes(row.state)||row.attempt_state!=='pending')throw new EcoCashManualError('ecocash_payment_closed');
    if(row.submissions!==body.submission)throw new EcoCashManualError('ecocash_code_changed');
    if(Number(received)<row.amount_minor)throw new EcoCashManualError('ecocash_amount_too_low');
    await client.query(`UPDATE ecocash_manual_payments SET state='confirmed',not_found_reason=NULL,received_minor=$2,checked_by=$3,checked_at=now(),check_key=$4,updated_at=now() WHERE attempt_id=$1`,[id,received,s.staffId,key]);
    await record(client,s.staffId,'ecocash_payment_confirmed',id,'Found in the EcoCash wallet history',{orderId:row.order_id,code:row.approval_code,amountMinor:row.amount_minor,receivedMinor:received,currency:row.currency,walletNumber:localNumber(row.wallet_number),after:row.state});
    await requestPaymentReconciliation(client,id);
    return false;
   });
   await settle(id);
   return {payment:await read(pool,id,s.staffId),replayed};
  }catch(error){return fail(reply,error);}
 });
 app.post<{Params:{id:string}}>('/v1/staff/ecocash-payments/:id/not-found',{onRequest:limits.staff(30)},async(request,reply)=>{
  const s=await staff(request,reply,['admin','support'],false);if(!s)return;
  try{
   const {id,key,body}=decision(request),reason=String(body.reason);
   if(!['code_not_found','wrong_amount','code_used'].includes(reason)||!Number.isSafeInteger(body.submission))throw new EcoCashManualError('invalid_ecocash_decision',400);
   const replayed=await transaction(pool,async client=>{
    const row=await locked(client,id);
    if(row.state==='not_found'&&row.checked_by===s.staffId&&row.check_key===key&&row.not_found_reason===reason&&row.submissions===body.submission)return true;
    if(['confirmed','reversed','not_found'].includes(row.state))throw new EcoCashManualError('ecocash_payment_already_checked');
    if(row.state!=='to_check')throw new EcoCashManualError('ecocash_payment_closed');
    if(row.submissions!==body.submission)throw new EcoCashManualError('ecocash_code_changed');
    await client.query("UPDATE ecocash_manual_payments SET state='not_found',not_found_reason=$2,checked_by=$3,checked_at=now(),check_key=$4,updated_at=now() WHERE attempt_id=$1",[id,reason,s.staffId,key]);
    await record(client,s.staffId,'ecocash_payment_not_found',id,reason,{orderId:row.order_id,code:row.approval_code,amountMinor:row.amount_minor,currency:row.currency});
    return false;
   });
   return {payment:await read(pool,id,s.staffId),replayed};
  }catch(error){return fail(reply,error);}
 });
 // Withdraws the bundle after the money went back, or after a wrong decision.
 app.post<{Params:{id:string}}>('/v1/admin/ecocash-payments/:id/reverse',{onRequest:limits.staff(10)},async(request,reply)=>{
  const s=await staff(request,reply,['admin'],true);if(!s)return;
  try{
   const {id,key,body}=decision(request),kind=String(body.kind),note=typeof body.note==='string'?body.note.trim():'';
   if(!['money_returned','confirmed_by_mistake'].includes(kind)||note.length<10||note.length>500)throw new EcoCashManualError('invalid_ecocash_decision',400);
   const replayed=await transaction(pool,async client=>{
    const row=await locked(client,id);
    if(row.state==='reversed'){
     if(row.reversed_by===s.staffId&&row.reverse_key===key&&row.reversal_kind===kind&&row.reversal_note===note)return true;
     throw new EcoCashManualError('ecocash_payment_already_reversed');
    }
    if(row.state!=='confirmed')throw new EcoCashManualError('ecocash_payment_not_confirmed');
    await client.query("UPDATE ecocash_manual_payments SET state='reversed',reversal_kind=$2,reversal_note=$3,reversed_by=$4,reversed_at=now(),reverse_key=$5,updated_at=now() WHERE attempt_id=$1",[id,kind,note,s.staffId,key]);
    await record(client,s.staffId,'ecocash_payment_reversed',id,note,{orderId:row.order_id,code:row.approval_code,kind,receivedMinor:row.received_minor,currency:row.currency});
    await requestPaymentReconciliation(client,id);
    return false;
   });
   await settle(id);
   return {payment:await read(pool,id,s.staffId),replayed};
  }catch(error){return fail(reply,error);}
 });
}
