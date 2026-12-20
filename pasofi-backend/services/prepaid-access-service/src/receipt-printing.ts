import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {isIPv4} from 'node:net';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import type {Pool,PoolClient} from 'pg';
import {cashTransaction,type CashStaffResolver} from './cash-shifts.js';
import type {DeliveryKeys} from './delivery-crypto.js';
import {readVoucher,VoucherError} from './vouchers.js';
import {bodyField,clientRateLimits,credentialKey,opaqueKey,SITE_CEILING,siteRateLimit} from './client-rate-limits.js';

type Staff = NonNullable<Awaited<ReturnType<CashStaffResolver>>>;
type Transport = 'system'|'epson_epos';
type Kind = 'receipt'|'test';
type Status = 'queued'|'printing'|'confirmed'|'failed'|'unknown';
type Outcome = Exclude<Status,'queued'|'printing'>;
type Params = {Params:{id:string}};
type Printer = {
 id:string; site_id:string; name:string; transport:Transport; address:string|null;
 paper_width:58|80; copies:number; auto_print:boolean; is_default:boolean; enabled:boolean;
 created_by:string; creation_hash:Buffer; removed_at:Date|null; last_seen_at:Date|null;
 device_status:string|null; device_status_at:Date|null;
};
type Job = {
 id:string; site_id:string; printer_id:string; sale_id:string|null; voucher_id:string|null;
 requested_by:string; kind:Kind; reprint:boolean; transport:Transport; paper_width:58|80; copies:number;
 status:Status; created_at:Date; started_at:Date|null; completed_at:Date|null;
 error_code:string|null; claim_token_hash:Buffer|null;
};
type Settings = ReturnType<typeof settings>;
const roles:Staff['role'][]=['admin','agent'];
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tokenFormat=/^[0-9a-f]{64}$/;
const nativeTicketFormat=/^[A-Za-z0-9_-]{43}$/;
const settingNames=['name','transport','address','paperWidth','copies','autoPrint','isDefault','enabled'];
const workerCodes=['paper_out','cover_open','offline','timeout','device_error','submission_unverified','configuration_mismatch'];
const verifiedDeviceCodes=['paper_out','cover_open','offline','device_error'];
const jobScope=`($1::boolean OR (j.site_id=ANY($2::uuid[]) AND
 ((j.kind='test' AND j.requested_by=$3) OR EXISTS (SELECT 1 FROM agent_sales s WHERE s.id=j.sale_id AND s.agent_id=$3))))`;

class PrintError extends Error {
 constructor(readonly status:number,readonly code:string,readonly job?:Job){super(code);}
}
function object(value:unknown,keys:string[]) {
 if(value===undefined)value={};
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!keys.includes(key))){
  throw new PrintError(400,'invalid_print_request');
 }
 return value as Record<string,unknown>;
}
function id(value:unknown) {
 if(typeof value!=='string'||!uuid.test(value))throw new PrintError(400,'invalid_print_request');
 return value.toLowerCase();
}
function requestKey(request:FastifyRequest) {return id(request.headers['idempotency-key']);}
function canAccess(staff:Staff,siteId:string) {
 return staff.role==='admin'||staff.siteIds.some(site=>site.toLowerCase()===siteId);
}
function scope(actor:Staff) {return [actor.role==='admin',actor.siteIds,actor.staffId];}
function hash(value:string) {return createHash('sha256').update(value).digest();}
function nativeRequest(request:FastifyRequest,extraKeys:string[]=[]) {
 if(request.headers.origin!==undefined||request.headers.cookie!==undefined||request.headers.authorization!==undefined||
    request.headers['x-pasofi-native-customer']!==undefined)throw new PrintError(403,'native_print_request_rejected');
 object(request.query,[]);
 const {ticket,...fields}=object(request.body,['ticket',...extraKeys]);
 if(typeof ticket!=='string'||!nativeTicketFormat.test(ticket)||Buffer.from(ticket,'base64url').toString('base64url')!==ticket){
  throw new PrintError(400,'invalid_print_request');
 }
 return {ticketHash:hash(ticket),fields};
}
function receiptPrinterAddress(address:unknown):address is string {
 if(typeof address!=='string'||!isIPv4(address))return false;
 const [first,second]=address.split('.').map(Number);
 return first===10||(first===172&&second>=16&&second<=31)||(first===192&&second===168);
}
function settings(input:Record<string,unknown>) {
 const {name,transport,paperWidth,copies,autoPrint=false,isDefault=false,enabled=false}=input;
 const address=input.address??null;
 if(typeof name!=='string'||name.trim().length<1||name.trim().length>80||/[\u0000-\u001f\u007f]/.test(name)||
    (transport!=='system'&&transport!=='epson_epos')||
    (transport==='system'?address!==null:!receiptPrinterAddress(address))||
    (paperWidth!==58&&paperWidth!==80)||typeof copies!=='number'||!Number.isInteger(copies)||copies<1||copies>5||
    typeof autoPrint!=='boolean'||typeof isDefault!=='boolean'||typeof enabled!=='boolean'){
  throw new PrintError(400,'invalid_printer_settings');
 }
 return {name:name.trim(),transport,address:address as string|null,paperWidth,copies,autoPrint,isDefault:enabled&&isDefault,enabled};
}
function printerDto(row:Printer) {
 return {id:row.id,siteId:row.site_id,name:row.name,transport:row.transport,address:row.address?.split('/')[0]??null,
  paperWidth:row.paper_width,copies:row.copies,autoPrint:row.auto_print,isDefault:row.is_default,enabled:row.enabled,
  lastSeenAt:row.last_seen_at,deviceStatus:row.device_status,deviceStatusAt:row.device_status_at};
}
function jobDto(row:Job) {
 return {id:row.id,siteId:row.site_id,printerId:row.printer_id,saleId:row.sale_id,voucherId:row.voucher_id,
  requestedBy:row.requested_by,kind:row.kind,reprint:row.reprint,transport:row.transport,paperWidth:row.paper_width,
  copies:row.copies,status:row.status,createdAt:row.created_at,startedAt:row.started_at,completedAt:row.completed_at,errorCode:row.error_code};
}
async function handle<T>(reply:FastifyReply,work:()=>Promise<T>) {
 try{return await work();}
 catch(error){
  if(error instanceof PrintError)return reply.code(error.status).send({error:error.code,...(error.job&&{job:jobDto(error.job)})});
  return reply.code(503).send({error:'printing_unavailable'});
 }
}
async function lockSite(client:PoolClient,siteId:string) {
 if(!(await client.query('SELECT id FROM sales_locations WHERE id=$1 FOR UPDATE',[siteId])).rowCount){
  throw new PrintError(404,'site_not_found');
 }
}
async function lockPrinter(client:PoolClient,printerId:string,staff?:Staff) {
 const printer=(await client.query<Printer>('SELECT * FROM receipt_printers WHERE id=$1 AND removed_at IS NULL FOR UPDATE',[printerId])).rows[0];
 if(!printer||(staff&&!canAccess(staff,printer.site_id)))throw new PrintError(404,'printer_not_found');
 return printer;
}
async function configPrinter(client:PoolClient,printerId:string,staff:Staff) {
 const printer=(await client.query<Printer>('SELECT * FROM receipt_printers WHERE id=$1 AND removed_at IS NULL',[printerId])).rows[0];
 if(!printer||!canAccess(staff,printer.site_id))throw new PrintError(404,'printer_not_found');
 await lockSite(client,printer.site_id);
 return lockPrinter(client,printerId,staff);
}
async function setDefault(client:PoolClient,printerId:string,siteId:string,config:Settings) {
 if(config.isDefault)await client.query('UPDATE receipt_printers SET is_default=false WHERE site_id=$1 AND is_default AND id<>$2',[siteId,printerId]);
}
async function auditPrinter(client:PoolClient,staff:Staff,printer:Printer,action:string) {
 await client.query(`INSERT INTO commerce_audit(id,actor_id,action,target_id,reason,details)
  VALUES($1,$2,$3,$4,'Receipt printer configuration',$5)`,
 [randomUUID(),staff.staffId,action,printer.id,JSON.stringify({siteId:printer.site_id,transport:printer.transport})]);
}
async function printerForWorker(client:PoolClient,request:FastifyRequest) {
 const authorization=request.headers.authorization;
 if(request.headers.origin!==undefined||request.headers.cookie!==undefined||
    request.headers['x-pasofi-native-customer']!==undefined||typeof authorization!=='string'||
    !authorization.startsWith('Bearer ')||!tokenFormat.test(authorization.slice(7))){
  throw new PrintError(401,'printer_not_authenticated');
 }
 const printer=(await client.query<Printer>(`SELECT * FROM receipt_printers
  WHERE credential_hash=$1 AND removed_at IS NULL AND transport='epson_epos' FOR UPDATE`,[hash(authorization.slice(7))])).rows[0];
 if(!printer)throw new PrintError(401,'printer_not_authenticated');
 return printer;
}
async function lockPaidPaperSale(client:PoolClient,saleId:string,demo:boolean,staff?:Staff) {
 // Replacement and refund approval lock the sale too, so printing cannot
 // acquire a voucher from a concurrently invalidated sale.
 const sale=(await client.query('SELECT *,start_by>=clock_timestamp() AS print_usable FROM agent_sales WHERE id=$1 FOR UPDATE',[saleId])).rows[0];
 if(!sale||sale.simulation!==demo||(staff&&(!canAccess(staff,sale.site_id)||(staff.role==='agent'&&sale.agent_id!==staff.staffId)))){
  throw new PrintError(404,'sale_not_found');
 }
 if(sale.delivery!=='paper'||sale.payment_method!=='cash'||!sale.cash_confirmed_at||sale.cash_received_minor!==sale.price_minor){
  throw new PrintError(409,'paid_paper_receipt_required');
 }
 return sale;
}
async function printableVoucher(client:PoolClient,saleId:string,keys:DeliveryKeys,usable:boolean,voucherId?:string) {
 try {
  const voucher=await readVoucher(client,saleId,keys,voucherId);
  if(voucher.code&&((voucher.state==='valid'&&usable)||voucher.state==='redeemed'))return voucher;
 }catch(error){if(!(error instanceof VoucherError))throw error;}
 throw new PrintError(409,'print_voucher_unavailable');
}
async function expireClaims(client:Pick<PoolClient,'query'>,scope:string,args:unknown[]) {
 await client.query(`UPDATE receipt_print_jobs j SET status='unknown',completed_at=clock_timestamp(),error_code='claim_expired'
  WHERE j.status='printing' AND j.lease_expires_at<=clock_timestamp() AND ${scope}`,args);
}
async function activeJob(client:PoolClient,printerId:string) {
 return (await client.query("SELECT 1 FROM receipt_print_jobs WHERE printer_id=$1 AND status='printing'",[printerId])).rowCount;
}
async function browserJob(client:PoolClient,jobId:string,actor:Staff) {
 const job=(await client.query<Job>(`SELECT j.* FROM receipt_print_jobs j WHERE ${jobScope}
  AND j.id=$4 AND j.requested_by=$3 AND j.transport='system'`,[...scope(actor),jobId])).rows[0];
 if(!job)throw new PrintError(404,'print_job_not_found');
 return job;
}
async function claimJob(client:PoolClient,jobId:string,claimToken?:string) {
 return (await client.query<Job>(`UPDATE receipt_print_jobs SET status='printing',started_at=clock_timestamp(),
  lease_expires_at=clock_timestamp()+interval '2 minutes',claim_token_hash=$2 WHERE id=$1 AND status='queued' RETURNING *`,
 [jobId,claimToken?hash(claimToken):null])).rows[0];
}
async function finishJob(client:PoolClient,jobId:string,status:Outcome,code:string|null) {
 return (await client.query<Job>(`UPDATE receipt_print_jobs SET status=$2,completed_at=clock_timestamp(),error_code=$3
  WHERE id=$1 RETURNING *`,[jobId,status,code])).rows[0];
}
async function reportOutcome(client:PoolClient,job:Job,status:Outcome,code:string|null) {
 if(job.status===status&&job.error_code===code)return {job,replayed:true};
 if(job.status!=='printing')throw new PrintError(409,'print_job_not_active',job);
 return {job:await finishJob(client,job.id,status,code),replayed:false};
}

export function registerReceiptPrinting(app:FastifyInstance,pool:Pool,keys:DeliveryKeys,demo:boolean,staff:CashStaffResolver,
 recentAdmin:(request:FastifyRequest,reply:FastifyReply)=>Promise<Staff|null>,saleDto:(row:Record<string,any>)=>unknown,
 nativePrinting:boolean) {
 // Agents, the phone holding a print ticket and each site printer have their
 // own budgets; all of them share the site's public address with customers.
 const limits=clientRateLimits(app,demo);
 const printerKey=(request:FastifyRequest)=>{
  const header=request.headers.authorization;
  return typeof header==='string'&&header.startsWith('Bearer ')&&tokenFormat.test(header.slice(7))?credentialKey('printer',header.slice(7)):null;
 };
 const mutate=()=>({onRequest:limits.staff(45),bodyLimit:1024});
 const ticketLimit=()=>({preValidation:siteRateLimit(app,{max:45,ceiling:SITE_CEILING,key:request=>opaqueKey('print-ticket',bodyField(request,'ticket'))}),bodyLimit:1024});
 const workerLimit=(max:number,ceiling:number)=>({onRequest:siteRateLimit(app,{max,ceiling,key:printerKey}),bodyLimit:1024});
 async function receipt(client:PoolClient,job:Job,actor?:Staff) {
  if(job.kind==='test')return null;
  const sale=await lockPaidPaperSale(client,job.sale_id!,demo,actor);
  return {sale:saleDto(sale),voucher:await printableVoucher(client,sale.id,keys,sale.print_usable,job.voucher_id!)};
 }
 async function startSystemJob(client:PoolClient,job:Job,actor?:Staff) {
  try {
   const payload=await receipt(client,job,actor);
   return {job:await claimJob(client,job.id),receipt:payload};
  }catch(error){
   if(!(error instanceof PrintError))throw error;
   return {job:await finishJob(client,job.id,'failed','voucher_unavailable'),reason:error.code};
  }
 }

 app.get('/v1/staff/printers',async(request,reply)=>{
  const actor=await staff(request,reply,roles);if(!actor)return;
  return handle(reply,async()=>{
   const query=object(request.query,['siteId']),siteId=query.siteId===undefined?null:id(query.siteId);
   if(siteId&&!canAccess(actor,siteId))throw new PrintError(404,'site_not_found');
   const {rows}=await pool.query<Printer>(`SELECT * FROM receipt_printers
    WHERE removed_at IS NULL AND ($1::boolean OR site_id=ANY($2::uuid[]))
      AND ($3::uuid IS NULL OR site_id=$3) ORDER BY is_default DESC,name,id`,[actor.role==='admin',actor.siteIds,siteId]);
   return {printers:rows.map(printerDto)};
  });
 });
 app.post('/v1/staff/printers',mutate(),async(request,reply)=>{
  const actor=await staff(request,reply,roles);if(!actor)return;
  return handle(reply,async()=>{
   const printerId=requestKey(request),body=object(request.body,['siteId',...settingNames]);
   const siteId=id(body.siteId),config=settings(body),fingerprint=hash(JSON.stringify({siteId,...config}));
   if(!canAccess(actor,siteId))throw new PrintError(404,'site_not_found');
   const result=await cashTransaction(pool,async client=>{
    await lockSite(client,siteId);
    const prior=(await client.query<Printer>('SELECT * FROM receipt_printers WHERE id=$1',[printerId])).rows[0];
    if(prior){
     if(prior.created_by!==actor.staffId||!prior.creation_hash.equals(fingerprint))throw new PrintError(409,'idempotency_conflict');
     if(prior.removed_at)throw new PrintError(404,'printer_not_found');
     return {printer:prior,created:false};
    }
    await setDefault(client,printerId,siteId,config);
    const {rows}=await client.query<Printer>(`INSERT INTO receipt_printers
     (id,site_id,name,transport,address,paper_width,copies,auto_print,is_default,enabled,created_by,creation_hash)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(id) DO NOTHING RETURNING *`,
    [printerId,siteId,config.name,config.transport,config.address,config.paperWidth,config.copies,config.autoPrint,
     config.isDefault,config.enabled,actor.staffId,fingerprint]);
    if(!rows[0])throw new PrintError(409,'idempotency_conflict');
    await auditPrinter(client,actor,rows[0],'printer.create');
    return {printer:rows[0],created:true};
   });
   return reply.code(result.created?201:200).send({printer:printerDto(result.printer)});
  });
 });
 app.patch<Params>('/v1/staff/printers/:id',mutate(),async(request,reply)=>{
  const actor=await staff(request,reply,roles);if(!actor)return;
  return handle(reply,async()=>{
   const printerId=id(request.params.id),body=object(request.body,settingNames);
   const printer=await cashTransaction(pool,async client=>{
    const current=await configPrinter(client,printerId,actor),before=printerDto(current);
    const config=settings({...before,...body});
    if(config.transport!==before.transport||config.address!==before.address)throw new PrintError(409,'printer_endpoint_immutable');
    await setDefault(client,printerId,current.site_id,config);
    const {rows}=await client.query<Printer>(`UPDATE receipt_printers
     SET name=$2,paper_width=$3,copies=$4,auto_print=$5,is_default=$6,enabled=$7 WHERE id=$1 RETURNING *`,
    [printerId,config.name,config.paperWidth,config.copies,config.autoPrint,config.isDefault,config.enabled]);
    await auditPrinter(client,actor,rows[0],'printer.update');
    return rows[0];
   });
   return {printer:printerDto(printer)};
  });
 });
 app.delete<Params>('/v1/staff/printers/:id',mutate(),async(request,reply)=>{
  const actor=await staff(request,reply,roles);if(!actor)return;
  return handle(reply,async()=>{
   const printerId=id(request.params.id);
   await cashTransaction(pool,async client=>{
    const printer=await configPrinter(client,printerId,actor);
    await client.query(`UPDATE receipt_printers SET removed_at=clock_timestamp(),enabled=false,is_default=false,
     credential_hash=NULL WHERE id=$1`,[printerId]);
    await client.query(`UPDATE receipt_print_jobs SET status=CASE WHEN status='queued' THEN 'failed' ELSE 'unknown' END,
     completed_at=clock_timestamp(),error_code='printer_removed' WHERE printer_id=$1 AND status IN ('queued','printing')`,[printerId]);
    await auditPrinter(client,actor,printer,'printer.archive');
   });
   return {removed:true};
  });
 });
 app.post<Params>('/v1/staff/printers/:id/credentials',mutate(),async(request,reply)=>{
  const actor=await recentAdmin(request,reply);if(!actor)return;
  return handle(reply,async()=>{
   const printerId=id(request.params.id);object(request.body,[]);
   const token=randomBytes(32).toString('hex');
   await cashTransaction(pool,async client=>{
    const printer=await lockPrinter(client,printerId,actor);
    if(printer.transport!=='epson_epos'||!printer.enabled)throw new PrintError(409,'printer_not_available');
    await client.query(`UPDATE receipt_printers SET credential_hash=$2,last_seen_at=NULL,
     device_status=NULL,device_status_at=NULL WHERE id=$1`,[printerId,hash(token)]);
    // Keep an active lease until its deadline to avoid overlapping physical
    // submission when replacing a worker with an in-flight job.
    await auditPrinter(client,actor,printer,'printer.credentials.rotate');
   });
   return reply.code(201).send({token});
  });
 });

 const visibleJobs=`${jobScope} AND ($4::uuid IS NULL OR j.site_id=$4) AND ($5::uuid IS NULL OR j.sale_id=$5)`;
 app.get('/v1/staff/print-jobs',async(request,reply)=>{
  const actor=await staff(request,reply,roles);if(!actor)return;
  return handle(reply,async()=>{
   const query=object(request.query,['siteId','saleId','offset','limit']);
   const siteId=query.siteId===undefined?null:id(query.siteId),saleId=query.saleId===undefined?null:id(query.saleId);
   const offset=Number(query.offset??0),limit=Number(query.limit??50);
   if(!Number.isSafeInteger(offset)||offset<0||offset>1000000||!Number.isSafeInteger(limit)||limit<1||limit>100){
    throw new PrintError(400,'invalid_print_request');
   }
   if(siteId&&!canAccess(actor,siteId))throw new PrintError(404,'site_not_found');
   const filter=[...scope(actor),siteId,saleId];
   await expireClaims(pool,visibleJobs,filter);
   const {rows}=await pool.query<Job>(`SELECT j.* FROM receipt_print_jobs j WHERE ${visibleJobs}
    ORDER BY j.created_at DESC,j.id DESC LIMIT $6 OFFSET $7`,[...filter,limit+1,offset]);
   const hasMore=rows.length>limit;
   return {jobs:rows.slice(0,limit).map(jobDto),hasMore,nextOffset:hasMore?offset+limit:null};
  });
 });
 app.post('/v1/staff/print-jobs',mutate(),async(request,reply)=>{
  const actor=await staff(request,reply,roles);if(!actor)return;
  return handle(reply,async()=>{
   const key=requestKey(request),body=object(request.body,['kind','printerId','saleId','reprint']);
   const {kind}=body,printerId=id(body.printerId),reprint=body.reprint??false;
   if((kind!=='receipt'&&kind!=='test')||typeof reprint!=='boolean'||(kind==='test'&&(body.saleId!==undefined||reprint))){
    throw new PrintError(400,'invalid_print_request');
   }
   const saleId=kind==='receipt'?id(body.saleId):null;
   const result=await cashTransaction(pool,async client=>{
    // A replay can refer to an archived printer. Serialize request keys before
    // checking live settings and return only immutable job metadata on replay.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[actor.staffId+key]);
    const prior=(await client.query<Job>(`SELECT j.* FROM receipt_print_jobs j WHERE ${jobScope}
     AND j.requested_by=$3 AND j.request_key=$4`,[...scope(actor),key])).rows[0];
    if(prior){
     if(prior.kind!==kind||prior.printer_id!==printerId||prior.sale_id!==saleId||prior.reprint!==reprint){
      throw new PrintError(409,'idempotency_conflict');
     }
     await expireClaims(client,'j.id=$1',[prior.id]);
     const job=(await client.query<Job>('SELECT * FROM receipt_print_jobs WHERE id=$1',[prior.id])).rows[0];
     return {job,created:false};
    }
    const printer=await lockPrinter(client,printerId,actor);
    if(!printer.enabled)throw new PrintError(409,'printer_not_available');
    let voucherId:null|string=null;
    if(saleId){
     const sale=await lockPaidPaperSale(client,saleId,demo,actor);
     if(sale.site_id!==printer.site_id)throw new PrintError(409,'printer_site_mismatch');
     await expireClaims(client,'j.sale_id=$1',[saleId]);
     const original=(await client.query<Job>('SELECT * FROM receipt_print_jobs WHERE sale_id=$1 AND NOT reprint',[saleId])).rows[0];
     if(original&&!reprint)throw new PrintError(409,'print_job_exists',original);
     if(!original&&reprint)throw new PrintError(409,'original_print_required');
     const pending=(await client.query<Job>("SELECT * FROM receipt_print_jobs WHERE sale_id=$1 AND status IN ('queued','printing')",[saleId])).rows[0];
     if(pending)throw new PrintError(409,'print_job_pending',pending);
     voucherId=(await printableVoucher(client,saleId,keys,sale.print_usable,original?.voucher_id??undefined)).id;
    }
    const {rows}=await client.query<Job>(`INSERT INTO receipt_print_jobs
     (id,site_id,printer_id,sale_id,voucher_id,requested_by,request_key,kind,reprint,transport,paper_width,copies)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(requested_by,request_key) DO NOTHING RETURNING *`,
    [randomUUID(),printer.site_id,printer.id,saleId,voucherId,actor.staffId,key,kind,reprint,printer.transport,printer.paper_width,printer.copies]);
    if(!rows[0])throw new PrintError(409,'idempotency_conflict');
    return {job:rows[0],created:true};
   });
   return reply.code(result.created?201:200).send({job:jobDto(result.job)});
  });
 });
 app.post<Params>('/v1/staff/print-jobs/:id/begin',mutate(),async(request,reply)=>{
  const actor=await staff(request,reply,roles);if(!actor)return;
  return handle(reply,async()=>{
   const jobId=id(request.params.id);requestKey(request);object(request.body,[]);
   const result=await cashTransaction(pool,async client=>{
    const previous=await browserJob(client,jobId,actor);
    const printer=await lockPrinter(client,previous.printer_id,actor);
    await expireClaims(client,'j.printer_id=$1',[printer.id]);
    const job=(await client.query<Job>('SELECT * FROM receipt_print_jobs WHERE id=$1',[jobId])).rows[0];
    if(job.status!=='queued')return {job,reason:'print_job_already_started'} as const;
    if(!printer.enabled)throw new PrintError(409,'printer_not_available');
    if(await activeJob(client,printer.id))throw new PrintError(409,'print_printer_busy');
    return startSystemJob(client,job,actor);
   });
   if('reason' in result)return reply.code(409).send({error:result.reason,job:jobDto(result.job)});
   return {job:jobDto(result.job),receipt:result.receipt};
  });
 });
 app.post<Params>('/v1/staff/print-jobs/:id/result',mutate(),async(request,reply)=>{
  const actor=await staff(request,reply,roles);if(!actor)return;
  return handle(reply,async()=>{
   const jobId=id(request.params.id),body=object(request.body,['status','code']),status=body.status;
   const code=status==='failed'?'platform_unavailable':'submission_unverified';
   if((status!=='failed'&&status!=='unknown')||(body.code!==undefined&&body.code!==code)){
    throw new PrintError(400,'invalid_print_result');
   }
   const result=await cashTransaction(pool,async client=>{
    await browserJob(client,jobId,actor);
    const job=(await client.query<Job>('SELECT * FROM receipt_print_jobs WHERE id=$1 FOR UPDATE',[jobId])).rows[0];
    if((await client.query('SELECT 1 FROM receipt_native_print_handoffs WHERE job_id=$1 AND claimed_at IS NOT NULL',[jobId])).rowCount){
     throw new PrintError(409,'print_job_not_active',job);
    }
    await expireClaims(client,'j.id=$1',[jobId]);
    const current=(await client.query<Job>('SELECT * FROM receipt_print_jobs WHERE id=$1',[jobId])).rows[0];
    if(current.status==='unknown'&&current.error_code==='claim_expired'&&status==='unknown')return {job:current,replayed:true};
    return reportOutcome(client,current,status,code);
   });
   return {job:jobDto(result.job)};
  });
 });
 if(nativePrinting){
  app.post<Params>('/v1/staff/print-jobs/:id/native-handoff',mutate(),async(request,reply)=>{
   const actor=await staff(request,reply,roles);if(!actor)return;
   return handle(reply,async()=>{
    const jobId=id(request.params.id);
    object(request.query,[]);object(request.body,[]);
    const ticket=randomBytes(32).toString('base64url');
    await cashTransaction(pool,async client=>{
     const previous=await browserJob(client,jobId,actor);
     const printer=await lockPrinter(client,previous.printer_id,actor);
     const job=(await client.query<Job>('SELECT * FROM receipt_print_jobs WHERE id=$1 FOR UPDATE',[jobId])).rows[0];
     if(job.status!=='queued')throw new PrintError(409,'print_job_already_started',job);
     if(!printer.enabled||job.paper_width!==58)throw new PrintError(409,'printer_not_available');
     await client.query(`WITH issue AS (SELECT clock_timestamp() AS at)
      INSERT INTO receipt_native_print_handoffs (job_id,ticket_hash,issued_at,expires_at)
      SELECT $1,$2,at,at+interval '90 seconds' FROM issue
      ON CONFLICT (job_id) DO UPDATE SET ticket_hash=EXCLUDED.ticket_hash,issued_at=EXCLUDED.issued_at,expires_at=EXCLUDED.expires_at`,
     [jobId,hash(ticket)]);
    });
    return reply.code(201).send({ticket});
   });
  });
  app.post('/v1/native/receipt-print/claim',ticketLimit(),async(request,reply)=>handle(reply,async()=>{
   const {ticketHash}=nativeRequest(request);
   const result=await cashTransaction(pool,async client=>{
    const link=(await client.query<{job_id:string;printer_id:string}>(`SELECT h.job_id,j.printer_id
     FROM receipt_native_print_handoffs h JOIN receipt_print_jobs j ON j.id=h.job_id
     WHERE h.ticket_hash=$1 AND h.claimed_at IS NULL AND h.expires_at>clock_timestamp()`,[ticketHash])).rows[0];
    if(!link)throw new PrintError(404,'native_print_ticket_unavailable');
    const printer=await lockPrinter(client,link.printer_id);
    await expireClaims(client,'j.printer_id=$1',[printer.id]);
    const job=(await client.query<Job>('SELECT * FROM receipt_print_jobs WHERE id=$1 FOR UPDATE',[link.job_id])).rows[0];
    if(job.status!=='queued')throw new PrintError(409,'print_job_already_started',job);
    if(!printer.enabled||job.transport!=='system'||job.paper_width!==58)throw new PrintError(409,'printer_not_available');
    if(await activeJob(client,printer.id))throw new PrintError(409,'print_printer_busy');
    // The profile lock also serializes browser starts and replacement tickets.
    // Recheck the ticket after waiting for those locks.
    const consumed=await client.query(`WITH claim AS (SELECT clock_timestamp() AS at)
     UPDATE receipt_native_print_handoffs h SET claimed_at=claim.at FROM claim
     WHERE h.job_id=$1 AND h.ticket_hash=$2 AND h.claimed_at IS NULL AND h.expires_at>claim.at`,
    [job.id,ticketHash]);
    if(!consumed.rowCount)throw new PrintError(404,'native_print_ticket_unavailable');
    return startSystemJob(client,job);
   });
   if('reason' in result)return reply.code(409).send({error:result.reason,job:jobDto(result.job)});
   return {job:jobDto(result.job),receipt:result.receipt};
  }));
  app.post('/v1/native/receipt-print/result',ticketLimit(),async(request,reply)=>handle(reply,async()=>{
   const {ticketHash,fields}=nativeRequest(request,['status','errorCode']),{status}=fields;
   const code=status==='failed'?'platform_unavailable':'submission_unverified';
   if((status!=='failed'&&status!=='unknown')||fields.errorCode!==code){
    throw new PrintError(400,'invalid_print_result');
   }
   const result=await cashTransaction(pool,async client=>{
    const job=(await client.query<Job & {native_lease_active:boolean}>(`SELECT j.*,j.lease_expires_at>clock_timestamp() AS native_lease_active
     FROM receipt_native_print_handoffs h JOIN receipt_print_jobs j ON j.id=h.job_id
     WHERE h.ticket_hash=$1 AND h.claimed_at IS NOT NULL FOR UPDATE OF j`,[ticketHash])).rows[0];
    if(!job)throw new PrintError(404,'native_print_ticket_unavailable');
    if(!job.native_lease_active){
     await expireClaims(client,'j.id=$1',[job.id]);
     return null;
    }
    return reportOutcome(client,job,status,code);
   });
   if(!result)return reply.code(409).send({error:'print_job_not_active'});
   return {job:jobDto(result.job)};
  }));
 }
 app.post('/v1/print-worker/claim',workerLimit(180,1200),async(request,reply)=>handle(reply,async()=>{
  object(request.query,[]);object(request.body,[]);
  return cashTransaction(pool,async client=>{
   const printer=await printerForWorker(client,request);
   await client.query('UPDATE receipt_printers SET last_seen_at=clock_timestamp() WHERE id=$1',[printer.id]);
   await expireClaims(client,'j.printer_id=$1',[printer.id]);
   if(!printer.enabled||await activeJob(client,printer.id))return {job:null};
   const job=(await client.query<Job>("SELECT * FROM receipt_print_jobs WHERE printer_id=$1 AND status='queued' ORDER BY created_at,id LIMIT 1",[printer.id])).rows[0];
   if(!job)return {job:null};
   let payload;
   try{payload=await receipt(client,job);}
   catch(error){
    if(!(error instanceof PrintError))throw error;
    await finishJob(client,job.id,'failed','voucher_unavailable');
    return {job:null};
   }
   const claimToken=randomBytes(32).toString('hex');
   const claimed=await claimJob(client,job.id,claimToken);
   return {job:jobDto(claimed),receipt:payload,claimToken,printer:{id:printer.id,address:printerDto(printer).address}};
  });
 }));
 app.post<Params>('/v1/print-worker/jobs/:id/result',workerLimit(45,SITE_CEILING),async(request,reply)=>handle(reply,async()=>{
  object(request.query,[]);
  const jobId=id(request.params.id),body=object(request.body,['status','code','claimToken']),{status,claimToken}=body;
  const code=body.code??(status==='confirmed'?null:status==='failed'?'device_error':'submission_unverified');
  if(!['confirmed','failed','unknown'].includes(String(status))||typeof claimToken!=='string'||!tokenFormat.test(claimToken)||
     (status==='confirmed'?code!==null:typeof code!=='string'||!workerCodes.includes(code))){
   throw new PrintError(400,'invalid_print_result');
  }
  const result=await cashTransaction(pool,async client=>{
   const printer=await printerForWorker(client,request);
   await expireClaims(client,'j.id=$1 AND j.printer_id=$2',[jobId,printer.id]);
   const job=(await client.query<Job>('SELECT * FROM receipt_print_jobs WHERE id=$1 AND printer_id=$2 FOR UPDATE',[jobId,printer.id])).rows[0];
   if(!job?.claim_token_hash||!timingSafeEqual(job.claim_token_hash,hash(claimToken)))throw new PrintError(404,'print_job_not_found');
   const result=await reportOutcome(client,job,status as Outcome,code as string|null);
   if(!result.replayed){
    const deviceStatus=status==='confirmed'?'ready':status==='failed'&&verifiedDeviceCodes.includes(String(code))?code:null;
    if(deviceStatus)await client.query(`UPDATE receipt_printers SET last_seen_at=clock_timestamp(),device_status=$2,
     device_status_at=clock_timestamp() WHERE id=$1`,[printer.id,deviceStatus]);
   }
   return result;
  });
  return {job:jobDto(result.job)};
 }));
}
