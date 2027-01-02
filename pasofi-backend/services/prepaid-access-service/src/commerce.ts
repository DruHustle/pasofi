import {AllowanceError,allowanceType,allowanceRow,assertAllowanceContract,assertAllowanceSale,advertisedAllowanceContractVersion,quoteAllowance,type AllowanceContractVersion} from './allowances.js';
import {registerCashRefunds} from './cash-refunds.js';
import {registerCashShifts} from './cash-shifts.js';
import {registerAgentCheckouts} from './agent-checkout-routes.js';
import {registerReceiptPrinting} from './receipt-printing.js';
import {agentCheckoutConfiguration} from './agent-checkouts.js';
import {identityStaff} from './staff-identity.js';
import {endOtherWindows,openGuest,IdentityError} from './identity-internal.js';
import type {UsageIdentity} from './usage-activity.js';
export {identityStaff} from './staff-identity.js';
import {createCashReference,cancelCashReference,lookupCashReference,referenceQuote,referenceStatus} from './cash-references.js';
import {randomUUID} from 'node:crypto';
import {SignJWT,jwtVerify} from 'jose';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import type {Pool} from 'pg';
import {sellVoucher,redeemVoucher,voucherHolder,readVoucher,readEcoCashDelivery,voucherSmsMessage,VoucherError,normalized,voucherCodePattern} from './vouchers.js';
import {cardSerialSql,createCardBatch,listCardBatches,lookupCard,readCardSheet,voidCards} from './voucher-cards.js';
import {loadDeliveryKeys,unseal} from './delivery-crypto.js';
import {ecocashCheckoutAvailable,ecocashManualAvailable,paymentConfiguration,paymentSiteQualifier} from './checkout.js';
import {ecocashManualConfiguration,registerEcoCashManualStaff} from './ecocash-manual.js';
import {onlineLocationId,readCustomerSites} from './customer-sites.js';
import {customerNetworkEnabled} from './network-lifecycle.js';
import {registerNetworkAdmin} from './network-admin.js';
import {phonesMode} from './grants.js';
import {phonesField,phonesOnlineSql} from './own-phone.js';
import {registerRouterFleet,routerFleetCapabilities} from './router-fleet.js';
import {InvoiceError,normalizeInvoiceDelivery} from './invoices.js';
import {registerInvoices,invoiceDeliveryCapabilities} from './invoice-routes.js';
import {SalesLocationError,setSalesLocationStatus} from './sales-locations.js';
import {clientRateLimits} from './client-rate-limits.js';
import {findPurchases,parsePurchaseSearch,purchaseSearchBody,type PurchaseSearchBody} from './purchase-search.js';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Staff={staffId:string;role:'admin'|'agent'|'support';siteIds:string[];version:number;mfaVerified:boolean};
type Customer=(request:FastifyRequest)=>Promise<string|null>;
function record(value:unknown):Record<string,unknown>{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};}
function requestKey(request:FastifyRequest){const key=request.headers['idempotency-key'];return typeof key==='string'&&uuid.test(key)?key.toLowerCase():null;}
function phone(value:unknown){if(typeof value!=='string')return null;const clean=value.replace(/[\s()-]/g,'').replace(/^\+/,'').replace(/^0(?=7[0-9]{8}$)/,'263');return /^263[0-9]{9}$/.test(clean)?clean:null;}
// All existing monetary amounts use hundredths. Operators may explicitly
// configure currencies with two minor-unit decimals; malformed configuration
// denies new bundle creation rather than guessing a currency.
function configuredCashCurrencies(raw:string|undefined):string[] {
 if(raw===undefined)return ['USD'];
 try {
  const value:unknown=JSON.parse(raw);
  if(!Array.isArray(value)||value.length<1||value.length>10||value.some(c=>typeof c!=='string'||!/^[A-Z]{3}$/.test(c))||new Set(value).size!==value.length)return [];
  if(value.some(c=>new Intl.NumberFormat('en',{style:'currency',currency:c}).resolvedOptions().maximumFractionDigits!==2))return [];
  return value as string[];
 } catch { return []; }
}
// Production cash acceptance is per physical site, not a global router flag.
// Malformed, duplicated or empty configuration fails closed, never broadens access.
export function approvedCashSiteIds(raw:string|undefined):Set<string> {
 try {
  const value:unknown=JSON.parse(raw??'null');
  if(!Array.isArray(value)||value.length<1||value.length>100||
     value.some(id=>typeof id!=='string'||!uuid.test(id)||id!==id.toLowerCase())||
     new Set(value).size!==value.length)return new Set<string>();
  return new Set<string>(value as string[]);
 }catch{return new Set<string>();}
}
function saleDto(row:Record<string,any>,version:AllowanceContractVersion=1){const cash=row.payment_method==='cash';return {id:row.id,shiftId:row.shift_id,agentId:row.agent_id,siteId:row.site_id,siteName:row.site_name,bundleId:row.bundle_id,priceMinor:row.price_minor,commissionMinor:row.commission_minor,commissionBps:row.commission_bps,currency:row.currency,...quoteAllowance(row,version),validitySeconds:row.validity_seconds,...phonesField(row),...(phonesMode()==='on'&&row.phones>1&&typeof row.phones_online==='number'?{phonesOnline:row.phones_online}:{}),soldAt:row.sold_at,startBy:row.start_by,delivery:row.delivery,...(row.card_serial?{cardSerial:row.card_serial}:{}),simulation:row.simulation,payment:{method:cash?'cash':'unrecorded',evidence:cash?'agent_attestation':'unrecorded',receivedMinor:cash?row.cash_received_minor:null,currency:cash?row.currency:null,confirmedAt:cash?row.cash_confirmed_at:null,confirmedBy:cash?row.agent_id:null}};}
const saleRows=`SELECT s.*,${cardSerialSql('s.id')} AS card_serial FROM agent_sales s`;
// For the detail of a sale: how many phones are online with its bundle now.
const salesWithPhones=`SELECT s.*,${cardSerialSql('s.id')} AS card_serial,
 (SELECT ${phonesOnlineSql('o.entitlement_id=e.id')} FROM issued_vouchers v JOIN purchase_entitlements e ON e.source_voucher_id=v.id WHERE v.sale_id=s.id AND s.phones>1 LIMIT 1) AS phones_online FROM agent_sales s`;
// Stock moves for one bundle, or for several in one request (items).
type StockLine={bundleId:string;quantity:number};
function stockLines(b:Record<string,unknown>):StockLine[]|null{
 const several=b.items!==undefined,items=several?b.items:[{bundleId:b.bundleId,quantity:b.quantity}];
 if(!Array.isArray(items)||items.length<1||items.length>50||(several&&(b.bundleId!==undefined||b.quantity!==undefined)))return null;
 const lines=items.map(record).map(item=>({bundleId:item.bundleId,quantity:item.quantity}));
 if(lines.some(line=>typeof line.bundleId!=='string'||!Number.isInteger(line.quantity)||Number(line.quantity)<1||Number(line.quantity)>100000)||new Set(lines.map(line=>line.bundleId)).size!==lines.length)return null;
 // One fixed order, so two requests for the same agent cannot block each other.
 return (lines as StockLine[]).sort((a,b)=>a.bundleId<b.bundleId?-1:1);
}
async function boundedJson(response:Response){if(!response.body)throw Error('unavailable');const chunks:Buffer[]=[];let size=0;for await(const part of response.body as unknown as AsyncIterable<Uint8Array>){size+=part.length;if(size>16384)throw Error('unavailable');chunks.push(Buffer.from(part));}return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
export function registerCommerce(app:FastifyInstance,pool:Pool|null,demo:boolean,customer:Customer,originAllowed:(request:FastifyRequest)=>boolean,identity:(request:FastifyRequest)=>Promise<UsageIdentity|null>){
 const keys=loadDeliveryKeys(),commission=Number(process.env.PAMOFI_AGENT_COMMISSION_BPS??0),cashCurrencies=configuredCashCurrencies(process.env.PAMOFI_CASH_CURRENCIES);
 const enabled=process.env.PAMOFI_COMMERCE_ENABLED==='true'&&!!keys&&Number.isInteger(commission)&&commission>=0&&commission<=10000;
 // Only an explicit, site-accepted production launch may issue NEW cash sales.
 // Demo fixtures can still exercise the full workflow. Recovery of an existing
 // committed sale remains separate from the new-sale gate.
 const acceptedCashSites=demo?new Set<string>():approvedCashSiteIds(process.env.PAMOFI_CASH_APPROVED_SITE_IDS_JSON);
 const liveCashReady=demo||(process.env.PAMOFI_CASH_CUSTOMER_GO==='true'&&customerNetworkEnabled(demo)&&acceptedCashSites.size>0);
 const newCashSalesEnabled=enabled&&liveCashReady;
 const siteQualification={cash:(id:string)=>id!==onlineLocationId&&newCashSalesEnabled&&(demo||acceptedCashSites.has(id)),online:paymentSiteQualifier(demo)};
 const customerSites=(customerId:string|null=null,window?:string)=>{if(!pool)throw Error('unavailable');return readCustomerSites(pool,siteQualification,customerId,window);};
 // Existing paid vouchers may be redeemed during a sales outage only via an
 // independently approved recovery switch. No new sale or pairing is unlocked.
 const redemptionEnabled=!!pool&&!!keys&&(enabled||process.env.PAMOFI_VOUCHER_REDEMPTION_WHILE_SALES_PAUSED==='true');
 const redemptionAccounts=new WeakMap<FastifyRequest,string>();
 // Agents sell at the sites whose customers share their address: every route
 // counts the staff or customer session, then a per-address ceiling.
 const limits=clientRateLimits(app,demo);
 let checkRedemptionRate:ReturnType<typeof app.createRateLimit>;
 app.addHook('onReady',async()=>{
  checkRedemptionRate=app.createRateLimit({max:10,timeWindow:'1 minute',keyGenerator:request=>redemptionAccounts.get(request)!});
 });
 const eventSecret=process.env.INTERNAL_EVENTS_SECRET??'';
 const deliverySms=enabled&&process.env.PAMOFI_SMS_DELIVERY_ENABLED==='true'&&process.env.OUTBOX_DISPATCH_ENABLED==='true'&&Buffer.byteLength(eventSecret)>=32&&(demo||!eventSecret.startsWith('DEMO_ONLY_'))&&!!process.env.NOTIFICATION_URL&&Buffer.byteLength(process.env.INTERNAL_DELIVERY_SECRET??'')>=32;
 const allowedSite=(staff:Staff,id:string)=>staff.role==='admin'||staff.siteIds.includes(id);
 async function staff(request:FastifyRequest,reply:FastifyReply,roles:Staff['role'][]=['admin','agent','support'],requireCommerce=true,requireRecentMfa=false):Promise<Staff|null>{
  if(requireCommerce&&!enabled){reply.code(404).send({error:'commerce_disabled'});return null;}if(!pool){reply.code(503).send({error:'unavailable'});return null;}
  if(request.method!=='GET'&&!originAllowed(request)){reply.code(403).send({error:'origin_rejected'});return null;}
  try{const result=await identityStaff(request,demo);if(result.status!==200){reply.code(result.status).send({error:result.status===401?'not_authenticated':'staff_not_approved'});return null;}
   const s=result.data;if(!s||typeof s.staffId!=='string'||!uuid.test(s.staffId)||!['admin','agent','support'].includes(String(s.role))||!Array.isArray(s.siteIds)||s.siteIds.some(v=>typeof v!=='string'||!uuid.test(v))||s.mfaVerified!==true||!Number.isSafeInteger(s.version))throw Error('invalid_staff');
   if(!roles.includes(s.role as Staff['role'])){reply.code(403).send({error:'forbidden'});return null;}
   // An agent may work at any physical site and names it per shift and sale;
   // identity's site assignment no longer limits where they sell. Disabled
   // sites stay in scope for their own history; every sale path refuses them.
   if(s.role==='agent')s.siteIds=(await pool.query<{id:string}>("SELECT id::text FROM sales_locations WHERE kind='physical' ORDER BY id")).rows.map(row=>row.id);
   if(requireRecentMfa){
    const age=typeof s.mfaVerifiedAt==='string'?Date.now()-Date.parse(s.mfaVerifiedAt):NaN;
    if(!Number.isFinite(age)||age < -5000||age >= 300_000){reply.code(428).send({error:'staff_mfa_required'});return null;}
   }
   return s as unknown as Staff;
  }catch{reply.code(503).send({error:'identity_unavailable'});return null;}
 }
 // `who` names the customer, or also tells whether that is a guest.
 async function known<T>(request:FastifyRequest,reply:FastifyReply,who:(request:FastifyRequest)=>Promise<T|null>,requireCommerce=true,signedOut=false){if(requireCommerce&&!enabled){reply.code(404).send({error:'commerce_disabled'});return null;}if(!pool){reply.code(503).send({error:'unavailable'});return null;}if(request.method!=='GET'&&!originAllowed(request)){reply.code(403).send({error:'origin_rejected'});return null;}try{const found=await who(request);if(!found&&!signedOut)reply.code(401).send({error:'not_authenticated'});return found;}catch{reply.code(503).send({error:'identity_unavailable'});return null;}}
 const account=(request:FastifyRequest,reply:FastifyReply,requireCommerce=true)=>known(request,reply,customer,requireCommerce);
 async function visibleSale(s:Staff,id:string){if(!uuid.test(id))return null;const result=await pool!.query(`${saleRows} WHERE s.id=$1`,[id]);const row=result.rows[0];return row&&allowedSite(s,row.site_id)&&(s.role!=='agent'||row.agent_id===s.staffId)?row:null;}
 registerCashRefunds(app,pool,(request,reply,roles)=>staff(request,reply,roles,false,request.method!=='GET'),limits);
 registerEcoCashManualStaff(app,pool,demo,(request,reply,roles,recent)=>staff(request,reply,roles,false,recent),limits);
 registerCashShifts(app,pool,(request,reply,roles)=>staff(request,reply,roles,false,request.method!=='GET'),enabled,cashCurrencies,limits);
 registerNetworkAdmin(app,pool,(request,reply,roles)=>staff(request,reply,roles,false,request.method!=='GET'),limits);
 registerRouterFleet(app,demo,(request,reply,roles)=>staff(request,reply,roles,false,request.method!=='GET'));
 registerInvoices(app,pool,demo,customer,(request,reply)=>staff(request,reply,['admin','agent'],false),originAllowed);
 registerAgentCheckouts(app,pool,demo,(request,reply,roles)=>staff(request,reply,roles,false),originAllowed);
 const nativeReceiptPrinting=!!pool&&!!keys&&process.env.PASOFI_NETUM_PRINT_ENABLED==='true';
 // The Android app ships and verifies its receipt link separately, so its button has its own gate.
 const nativeReceiptPrintingAndroid=nativeReceiptPrinting&&process.env.PASOFI_NETUM_ANDROID_PRINT_ENABLED==='true';
 if(pool&&keys)registerReceiptPrinting(app,pool,keys,demo,(request,reply,roles)=>staff(request,reply,roles,false),
  (request,reply)=>staff(request,reply,['admin'],false,true),row=>saleDto(row,2),nativeReceiptPrinting);
 const errors=(reply:FastifyReply,error:unknown)=>reply.code(error instanceof AllowanceError||error instanceof IdentityError?error.status:error instanceof VoucherError?409:error instanceof InvoiceError?(error.code==='invalid_invoice_delivery'?400:error.code==='idempotency_conflict'?409:503):503).send({error:error instanceof AllowanceError||error instanceof IdentityError||error instanceof VoucherError||error instanceof InvoiceError?error.code:'unavailable',...(error instanceof VoucherError?error.extra:{})});
 app.get('/v1/capabilities',async request=>{const p=paymentConfiguration(demo);const invoiceCaps=pool?invoiceDeliveryCapabilities(demo):Promise.resolve({invoiceEmail:false,invoiceSms:false});let smsAvailable=false;if(deliverySms){try{const capability=await notification(request,'/internal/v1/delivery/capabilities');smsAvailable=capability.status===200&&capability.data.enabled===true&&capability.data.simulation===demo;}catch{/* unavailable delivery never advertises an actionable SMS option */}}return {demo,allowanceContractVersion:advertisedAllowanceContractVersion(),paymentMode:p.mode,paymentCheckout:p.enabled,ecocashCheckout:ecocashCheckoutAvailable(demo),ecocashManual:ecocashManualAvailable(demo),ecocashManualReview:!!pool&&!!ecocashManualConfiguration(demo),vouchers:redemptionEnabled,receiptPairing:newCashSalesEnabled,agentCashPairing:!!pool&&newCashSalesEnabled,paperCashReceipts:newCashSalesEnabled,voucherCards:!!pool&&newCashSalesEnabled,voucherCardPrinting:!!pool&&!!keys,staffSales:newCashSalesEnabled,cashReceiptRecovery:!!pool&&!!keys,receiptPrinting:!!pool&&!!keys,nativeReceiptPrinting,nativeReceiptPrintingAndroid,agentDigitalSales:!!pool&&!!agentCheckoutConfiguration(demo,p.enabled),agentCheckoutRecovery:!!pool,inventoryAllocation:!!pool,stockReturns:!!pool,salesSearch:!!pool,cashDay:!!pool,salesLocationStatus:!!pool,cashShifts:true,deliverySms:smsAvailable,networkAccess:customerNetworkEnabled(demo),mobileCookies:false,invoices:!!pool,...routerFleetCapabilities(demo,!!pool),...await invoiceCaps};});
 // This endpoint remains public and never consumes a private customer cookie.
 // The authenticated /network/session read can prefer an owned connection.
 app.get('/v1/sites',async(_request,reply)=>{if(!pool)return reply.code(503).send({error:'unavailable'});try{return await customerSites();}catch{return reply.code(503).send({error:'unavailable'});}});
 // Administrators must be able to prepare the service while customer commerce
 // is paused. This bypasses only the selling switch, never staff/MFA/origin checks.
 const setupRoles:Staff['role'][]=['admin','agent','support'];
 app.get('/v1/staff/sites',async(request,reply)=>{const s=await staff(request,reply,setupRoles,false);if(!s)return;try{return {sites:(await pool!.query<{id:string;name:string;enabled:boolean;version:string;kind:'physical'|'online'}>("SELECT id,name,enabled,status_version::text AS version,kind FROM sales_locations WHERE ($1::boolean OR (enabled AND kind='physical' AND id=ANY($2::uuid[]))) ORDER BY kind DESC,name,id",[s.role==='admin',s.siteIds])).rows.map(site=>({...site,cashSalesApproved:site.kind==='physical'&&(demo||acceptedCashSites.has(site.id.toLowerCase()))}))};}catch{return errors(reply,null);}});
 for(const version of [1,2] as const)app.get(`/v${version}/admin/bundles`,async(request,reply)=>{
  const actor=await staff(request,reply,['admin'],false);if(!actor)return;
  try {const rows=await pool!.query("SELECT id,price_minor,currency,byte_limit::text,validity_seconds,allowance_type,published,phones FROM bundle_versions WHERE allowance_type='metered' OR $1::boolean ORDER BY price_minor,id",[version===2]);
   return {products:rows.rows.map(row=>allowanceRow(row,version)),currencies:cashCurrencies,publicationGuardVersion:1,...(version===2?{contractVersion:2}:{})};
  }catch(error){return errors(reply,error);}
 });
 for(const version of [1,2] as const)app.post(`/v${version}/admin/bundles`,{onRequest:limits.staff(20)},async(request,reply)=>{
  const actor=await staff(request,reply,['admin'],false,true);if(!actor)return;
  const b=record(request.body),mode=b.allowanceType===undefined?'metered':b.allowanceType,phones=b.phones===undefined?1:b.phones;
  if(version===1&&mode==='time_only')return reply.code(426).send({error:'upgrade_required'});
  const byteLimitValid=mode==='time_only'?b.byteLimit===null:mode==='metered'&&typeof b.byteLimit==='string'&&/^\d{1,19}$/.test(b.byteLimit)&&BigInt(b.byteLimit)>0n&&BigInt(b.byteLimit)<=9223372036854775807n;
  if(typeof b.id!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(b.id)||!Number.isSafeInteger(b.priceMinor)||Number(b.priceMinor)<1||Number(b.priceMinor)>2147483647||typeof b.currency!=='string'||!cashCurrencies.includes(b.currency)||!byteLimitValid||!Number.isInteger(b.validitySeconds)||Number(b.validitySeconds)<60||Number(b.validitySeconds)>31536000||typeof b.published!=='boolean'||typeof b.reason!=='string'||b.reason.trim().length<10||b.reason.length>500)return reply.code(400).send({error:'invalid_bundle'});
  if(!phonesAllowed(phones))return reply.code(400).send({error:'invalid_phones'});
  const client=await pool!.connect();
  try{
   await client.query('BEGIN');
   if(b.published)assertAllowanceSale({allowance_type:mode},version);
   const created=await client.query('INSERT INTO bundle_versions(id,price_minor,currency,byte_limit,validity_seconds,published,allowance_type,phones) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *',[b.id,b.priceMinor,b.currency,b.byteLimit,b.validitySeconds,b.published,mode,phones]);
   const row=created.rows[0]??(await client.query('SELECT * FROM bundle_versions WHERE id=$1',[b.id])).rows[0];
   assertAllowanceContract(row,version);
   if(row.price_minor!==b.priceMinor||row.currency!==b.currency||allowanceType(row)!==mode||(mode==='metered'?BigInt(row.byte_limit)!==BigInt(b.byteLimit as string):row.byte_limit!==null)||row.validity_seconds!==b.validitySeconds||(b.phones!==undefined&&row.phones!==phones)){await client.query('ROLLBACK');return reply.code(409).send({error:'bundle_version_immutable'});}
   if(created.rowCount)await client.query("INSERT INTO commerce_audit(id,actor_id,action,target_id,reason,details) VALUES($1,$2,'bundle.create',$3,$4,$5)",[randomUUID(),actor.staffId,randomUUID(),b.reason.trim(),JSON.stringify({bundleId:b.id,priceMinor:b.priceMinor,currency:b.currency,byteLimit:b.byteLimit,validitySeconds:b.validitySeconds,published:b.published,...(b.phones===undefined?{}:{phones}),...(version===2?{allowanceType:mode}:{})})]);
   await client.query('COMMIT');return reply.code(created.rowCount?201:200).send({product:allowanceRow({id:row.id,price_minor:row.price_minor,currency:row.currency,byte_limit:row.byte_limit,validity_seconds:row.validity_seconds,allowance_type:row.allowance_type,published:row.published,phones:row.phones},version)});
  }catch(error){await client.query('ROLLBACK');return errors(reply,error);}finally{client.release();}
 });
 const phonesAllowed=(value:unknown):value is number=>Number.isInteger(value)&&Number(value)>=1&&Number(value)<=5;
 // A new number counts for new sales. Every sale keeps its own copy, so bundles already sold keep theirs.
 async function setPhones(reply:FastifyReply,actorId:string,id:string,b:Record<string,unknown>,version:AllowanceContractVersion){
  if(typeof b.reason!=='string'||b.reason.trim().length<10||b.reason.length>500||Object.keys(b).some(k=>!['phones','reason'].includes(k)))return reply.code(400).send({error:'phones_and_reason_required'});
  if(!phonesAllowed(b.phones))return reply.code(400).send({error:'invalid_phones'});
  const client=await pool!.connect();
  try{
   await client.query('BEGIN');
   const before=(await client.query('SELECT phones,allowance_type FROM bundle_versions WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!before){await client.query('ROLLBACK');return reply.code(404).send({error:'not_found'});}
   assertAllowanceContract(before,version);
   const row=(await client.query('UPDATE bundle_versions SET phones=$2 WHERE id=$1 RETURNING id,published,phones',[id,b.phones])).rows[0];
   await client.query("INSERT INTO commerce_audit(id,actor_id,action,target_id,reason,details) VALUES($1,$2,'bundle.phones',$3,$4,$5)",[randomUUID(),actorId,randomUUID(),b.reason.trim(),JSON.stringify({bundleId:id,from:before.phones,to:b.phones})]);
   await client.query('COMMIT');return {product:row};
  }catch(error){await client.query('ROLLBACK');return errors(reply,error);}finally{client.release();}
 }
 for(const version of [1,2] as const)app.patch<{Params:{id:string}}>(`/v${version}/admin/bundles/:id`,{onRequest:limits.staff(20)},async(request,reply)=>{
  const s=await staff(request,reply,['admin'],false,true);if(!s)return;const b=record(request.body),guard=b.requiredPublishedBundleIds;
  if(b.phones!==undefined&&b.published===undefined)return await setPhones(reply,s.staffId,request.params.id,b,version);
  if(typeof b.published!=='boolean'||typeof b.reason!=='string'||b.reason.trim().length<10||b.reason.length>500||Object.keys(b).some(k=>!['published','reason','requiredPublishedBundleIds'].includes(k)))return reply.code(400).send({error:'publication_and_reason_required'});
  if(guard!==undefined&&(b.published!==false||!Array.isArray(guard)||guard.length<1||guard.length>20||guard.some(id=>typeof id!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(id)||id===request.params.id)||new Set(guard).size!==guard.length))return reply.code(400).send({error:'invalid_publication_guard'});
  const required=(guard??[]) as string[],client=await pool!.connect();
  try{
   await client.query('BEGIN');
   // Lock the target and every prerequisite together in one stable order.
   // Locking prerequisites first could deadlock reciprocal guarded withdrawals.
   const locked=await client.query<{id:string;published:boolean;allowance_type:'metered'|'time_only'}>('SELECT id,published,allowance_type FROM bundle_versions WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',[[request.params.id,...required]]);
   if(!locked.rows.some(row=>row.id===request.params.id)){await client.query('ROLLBACK');return reply.code(404).send({error:'not_found'});}
   const selected=locked.rows.find(row=>row.id===request.params.id)!;assertAllowanceContract(selected,version);if(b.published)assertAllowanceSale(selected,version);
   if(required.some(id=>!locked.rows.some(row=>row.id===id&&row.published))){await client.query('ROLLBACK');return reply.code(409).send({error:'required_bundles_not_published'});}
   const row=await client.query('UPDATE bundle_versions SET published=$2 WHERE id=$1 RETURNING id,published',[request.params.id,b.published]);
   await client.query("INSERT INTO commerce_audit(id,actor_id,action,target_id,reason,details) VALUES($1,$2,'bundle.publish',$3,$4,$5)",[randomUUID(),s.staffId,randomUUID(),b.reason.trim(),JSON.stringify({bundleId:request.params.id,published:b.published,...(required.length?{requiredPublishedBundleIds:[...required].sort()}:{} )})]);
   await client.query('COMMIT');return {product:row.rows[0]};
  }catch(error){await client.query('ROLLBACK');return errors(reply,error);}finally{client.release();}
 });
 app.post('/v1/admin/sites',{onRequest:limits.staff(20)},async(request,reply)=>{const s=await staff(request,reply,['admin'],false,true);if(!s)return;const b=record(request.body),key=requestKey(request),id=typeof b.id==='string'?b.id:key;if(!id||!uuid.test(id)||typeof b.name!=='string'||b.name.trim().length<1||b.name.trim().length>100)return reply.code(400).send({error:'invalid_site'});try{
  // Lists and reports tell sites apart by name. The data may already hold two equal names, so this is checked here and not by an index.
  const created=await pool!.query(`INSERT INTO sales_locations(id,name) SELECT $1::uuid,$2::text WHERE NOT EXISTS(
    SELECT 1 FROM sales_locations WHERE lower(regexp_replace(btrim(name),'[[:space:]]+',' ','g'))=lower($3::text))
    ON CONFLICT DO NOTHING RETURNING id,name`,[id,b.name.trim(),b.name.trim().replace(/\s+/g,' ')]);
  const site=created.rows[0]??(await pool!.query('SELECT id,name FROM sales_locations WHERE id=$1',[id])).rows[0];
  if(!site)return reply.code(409).send({error:'site_name_taken'});
  if(site.name!==b.name.trim())return reply.code(409).send({error:'idempotency_conflict'});return reply.code(created.rowCount?201:200).send({site});}catch{return errors(reply,null);}});
 app.patch<{Params:{id:string}}>('/v1/admin/sites/:id',{onRequest:limits.staff(20)},async(request,reply)=>{
  const s=await staff(request,reply,['admin'],false,true);if(!s)return;
  const b=record(request.body),key=requestKey(request);
  if(!uuid.test(request.params.id)||!key||typeof b.enabled!=='boolean'||typeof b.expectedVersion!=='string'||!(/^[1-9][0-9]{0,18}$/).test(b.expectedVersion)||BigInt(b.expectedVersion)>9223372036854775807n||typeof b.reason!=='string'||b.reason.trim().length<10||b.reason.length>500||Object.keys(b).some(k=>!['enabled','expectedVersion','reason'].includes(k)))return reply.code(400).send({error:'invalid_site_status'});
  try{return await setSalesLocationStatus(pool!,s.staffId,key,{siteId:request.params.id.toLowerCase(),enabled:b.enabled,expectedVersion:b.expectedVersion,reason:b.reason.trim()});}
  catch(error){if(error instanceof SalesLocationError)return reply.code(error.code==='not_found'?404:409).send({error:error.code});return errors(reply,error);}
 });
 for(const version of [1,2] as const)app.get(`/v${version}/staff/inventory`,async(request,reply)=>{const s=await staff(request,reply,setupRoles,false);if(!s)return;try{// Stock is one pool per agent, usable at whichever site they work.
   // Support staff see no stock: it is not tied to their sites any more.
   const rows=await pool!.query(`SELECT i.agent_id AS "agentId",i.bundle_id AS "bundleId",i.quantity,b.allowance_type FROM agent_stock i JOIN bundle_versions b ON b.id=i.bundle_id WHERE $1::boolean OR i.agent_id=$2 ORDER BY i.agent_id,i.bundle_id`,[s.role==='admin',s.role==='support'?null:s.staffId]);return {inventory:rows.rows.map(row=>{assertAllowanceContract(row,version);const {allowance_type,...item}=row;return {...item,...(version===2?{allowanceType:allowance_type}:{})};})};}catch(error){return errors(reply,error);}});
 // Giving stock and taking it back share one replay rule. Taking back never goes
 // below zero, and still works after an agent has left or a bundle was withdrawn.
 for(const version of [1,2] as const)for(const kind of ['allocate','return'] as const)app.post(`/v${version}/admin/inventory/${kind==='return'?'returns':'allocations'}`,{onRequest:limits.staff(30)},async(request,reply)=>{
  const s=await staff(request,reply,['admin'],false,true);if(!s)return;const b=record(request.body),key=requestKey(request),lines=stockLines(b),several=b.items!==undefined;
  if(!key||!lines||typeof b.agentId!=='string'||!uuid.test(b.agentId)||(b.siteId!==undefined&&(typeof b.siteId!=='string'||!uuid.test(b.siteId)))||typeof b.reason!=='string'||b.reason.trim().length<10||b.reason.length>500)return reply.code(400).send({error:kind==='return'?'invalid_return':'invalid_allocation'});
  const agentId=b.agentId.toLowerCase(),reason=b.reason.trim();
  const outcome=(ids:Map<string,string>,replayed:boolean)=>({...(several?{items:lines.map(line=>({id:ids.get(line.bundleId),...line}))}:{[kind==='return'?'returnId':'allocationId']:ids.get(lines[0]!.bundleId)}),replayed});
  try{
   const client=await pool!.connect();try{
    await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`allocation:${s.staffId}:${key}`]);
    const previous=(await client.query('SELECT a.*,b.allowance_type FROM inventory_allocations a JOIN bundle_versions b ON b.id=a.bundle_id WHERE a.actor_id=$1 AND (a.request_key=$2 OR a.batch_key=$2)',[s.staffId,key])).rows;
    if(previous.length){for(const row of previous)assertAllowanceContract(row,version);await client.query('ROLLBACK');// A site is no longer part of an allocation. Older clients still send one
    // and older rows still store one; neither changes what was allocated.
    if(previous.length!==lines.length||previous.some(p=>p.kind!==kind||(p.batch_key!==null)!==several||p.agent_id!==agentId||p.reason!==reason||!lines.some(line=>line.bundleId===p.bundle_id&&line.quantity===p.quantity)))return reply.code(409).send({error:'idempotency_conflict'});return outcome(new Map(previous.map(p=>[p.bundle_id,p.id])),true);}
    if(kind==='allocate'){
     // Recover a committed allocation before consulting mutable target permissions.
     // This distinct code proves the request passed the replay lock and rolled back;
     // older deployments' agent_not_eligible responses remain ambiguous to clients.
     const target=await identityStaff(request,demo,`/internal/v1/staff/users/${agentId}`,'staff:read'),agent=target.data;
     // A service-authentication error or malformed response cannot establish the
     // target's eligibility. Preserve the saved request until identity recovers.
     if(target.status!==200||!agent||typeof agent.staffId!=='string'||!uuid.test(agent.staffId)||agent.staffId.toLowerCase()!==agentId||typeof agent.status!=='string'||!['pending','approved','rejected','disabled'].includes(agent.status)||(agent.role!==null&&(typeof agent.role!=='string'||!['admin','agent','support'].includes(agent.role)))||(agent.status==='approved'&&agent.role===null)||!Array.isArray(agent.siteIds)||agent.siteIds.some(value=>typeof value!=='string'||!uuid.test(value))||!Number.isSafeInteger(agent.version)||Number(agent.version)<1)throw Error('identity_unavailable');
     if(agent.role!=='agent'||agent.status!=='approved'){await client.query('ROLLBACK');return reply.code(409).send({error:'allocation_agent_not_eligible'});}
    }
    const bundles=(await client.query('SELECT id,allowance_type FROM bundle_versions WHERE id=ANY($1::text[]) AND (published OR $2::boolean)',[lines.map(line=>line.bundleId),kind==='return'])).rows,missing=lines.find(line=>!bundles.some(row=>row.id===line.bundleId));
    if(missing){await client.query('ROLLBACK');return reply.code(409).send({error:'site_or_bundle_unavailable',bundleId:missing.bundleId});}
    for(const row of bundles)if(kind==='return')assertAllowanceContract(row,version);else assertAllowanceSale(row,version);
    const ids=new Map<string,string>();
    for(const [index,{bundleId,quantity}] of lines.entries()){
     const id=randomUUID();ids.set(bundleId,id);
     if(kind==='return'){
      const taken=await client.query('UPDATE agent_stock SET quantity=quantity-$3::integer WHERE agent_id=$1 AND bundle_id=$2 AND quantity>=$3::integer',[agentId,bundleId,quantity]);
      if(!taken.rowCount){await client.query('ROLLBACK');return reply.code(409).send({error:'insufficient_stock',bundleId});}
     }else await client.query('INSERT INTO agent_stock(agent_id,bundle_id,quantity) VALUES($1,$2,$3) ON CONFLICT(agent_id,bundle_id) DO UPDATE SET quantity=agent_stock.quantity+EXCLUDED.quantity',[agentId,bundleId,quantity]);
     // The first row carries the request key itself, so one key can only ever name one request.
     await client.query('INSERT INTO inventory_allocations(id,actor_id,request_key,agent_id,site_id,bundle_id,quantity,reason,kind,batch_key) VALUES($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9)',[id,s.staffId,index===0?key:randomUUID(),agentId,bundleId,quantity,reason,kind,several?key:null]);
     await client.query('INSERT INTO commerce_audit(id,actor_id,action,target_id,reason,details) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),s.staffId,`inventory.${kind}`,id,reason,JSON.stringify({agentId,bundleId,quantity})]);
    }
    await client.query('COMMIT');return reply.code(201).send(outcome(ids,false));
   }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
  }catch(error){return errors(reply,error);}
 });
 for(const version of [1,2] as const)app.post(`/v${version}/staff/sales`,{onRequest:limits.staff(30)},async(request,reply)=>{
  if(!keys)return reply.code(404).send({error:'commerce_disabled'});
  const s=await staff(request,reply,['agent'],false);if(!s)return;const b=record(request.body),key=requestKey(request),destination=phone(b.phone),pairing=typeof b.pairingCode==='string'?b.pairingCode.toUpperCase().replace(/[-\s]/g,''):undefined;
  const card=b.delivery==='card'&&typeof b.cardCode==='string'&&b.cardCode.length<=64?normalized(b.cardCode):null;
  if(!key||typeof b.siteId!=='string'||!uuid.test(b.siteId)||typeof b.bundleId!=='string'||!['receipt','sms','both','paper','card'].includes(String(b.delivery))||(['sms','both'].includes(String(b.delivery))&&!destination)||(['receipt','both'].includes(String(b.delivery))&&(!pairing||!/^[A-Z2-9]{10}$/.test(pairing)))||((b.delivery==='paper'||b.delivery==='card')&&(b.pairingCode!==undefined||b.phone!==undefined))||(b.delivery==='card'&&(!card||!voucherCodePattern.test(card)))||(b.delivery!=='card'&&b.cardCode!==undefined))return reply.code(400).send({error:'invalid_sale'});
  if(!allowedSite(s,b.siteId))return reply.code(403).send({error:'site_forbidden'});
  try{const prior=(await pool!.query('SELECT site_name FROM agent_sales WHERE agent_id=$1 AND idempotency_key=$2',[s.staffId,key])).rows[0];
   if(!prior&&!demo&&!acceptedCashSites.has(b.siteId.toLowerCase()))return reply.code(409).send({error:'cash_site_not_accepted'});
   if(newCashSalesEnabled&&!prior&&['sms','both'].includes(String(b.delivery))){if(!deliverySms)return reply.code(409).send({error:'sms_delivery_disabled'});const capability=await notification(request,'/internal/v1/delivery/capabilities');if(capability.status!==200||capability.data.enabled!==true||capability.data.simulation!==demo)return reply.code(503).send({error:'sms_delivery_unavailable'});}
   const invoiceDelivery=normalizeInvoiceDelivery(b.invoiceDelivery);
   // Location availability is checked under the sale transaction's lock after
   // replay. An earlier enabled lookup could reject an in-flight paid retry
   // after its original sale committed and an administrator paused the site.
   const result=await sellVoucher(pool!,s.staffId,b.siteId,b.bundleId,key,keys,{allowanceVersion:version,siteInventory:true,replayOnly:!newCashSalesEnabled,commissionBps:commission,delivery:b.delivery as 'receipt'|'sms'|'both'|'paper'|'card',phone:destination??undefined,pairingCode:pairing,cardCode:card??undefined,simulation:demo,payment:b.payment,invoiceDelivery});
   const sale=(await pool!.query(`${saleRows} WHERE s.id=$1`,[result.saleId])).rows[0],invoice=(await pool!.query('SELECT id,number FROM paid_invoices WHERE sale_id=$1',[result.saleId])).rows[0];return reply.code(result.replayed?200:201).send({sale:saleDto(sale,version),replayed:result.replayed,invoice:invoice?{...invoice,downloadPath:`/v1/staff/invoices/${invoice.id}/pdf`}:null,...(sale.delivery==='card'?{card:{serial:sale.card_serial}}:{})});
  }catch(error){return errors(reply,error);}
 });
 async function listSales(s:Staff,version:AllowanceContractVersion,page:{limit:number;offset:number},found:Awaited<ReturnType<typeof findPurchases>>|null){
  const rows=await pool!.query(`${phonesMode()==='on'?salesWithPhones:saleRows} WHERE ($1::boolean OR s.site_id=ANY($2::uuid[])) AND ($3::boolean OR s.agent_id=$4) AND ($7::uuid[] IS NULL OR s.id=ANY($7)) ORDER BY s.sold_at DESC,s.id DESC LIMIT $5 OFFSET $6`,[s.role==='admin',s.siteIds,s.role!=='agent',s.staffId,page.limit+1,page.offset,found?.saleIds??null]);
  const hasMore=rows.rows.length>page.limit;return {sales:rows.rows.slice(0,page.limit).map(row=>saleDto(row,version)),hasMore,nextOffset:hasMore?page.offset+page.limit:null,...(found?.incomplete?{searchIncomplete:true}:{})};
 }
 for(const version of [1,2] as const){
  app.get(`/v${version}/staff/sales`,{schema:{querystring:{type:'object',properties:{limit:{type:'integer',minimum:1,maximum:100,default:50},offset:{type:'integer',minimum:0,maximum:1000000,default:0}},additionalProperties:false}}},async(request,reply)=>{
   const s=await staff(request,reply,setupRoles,false);if(!s)return;
   try{return await listSales(s,version,request.query as {limit:number;offset:number},null);}catch(error){return errors(reply,error);}
  });
  app.post<{Body:PurchaseSearchBody}>(`/v${version}/staff/sales/search`,{onRequest:limits.staff(60),schema:{body:purchaseSearchBody}},async(request,reply)=>{
   const s=await staff(request,reply,setupRoles,false);if(!s)return;const search=parsePurchaseSearch(request.body.search);
   if(!search)return reply.code(400).send({error:'invalid_search'});
   // Only administrators may look a buyer up by address.
   if(search.email&&s.role!=='admin')return reply.code(403).send({error:'forbidden'});
   try{return await listSales(s,version,request.body,await findPurchases(pool!,search));}catch(error){return errors(reply,error);}
  });
 }
 for(const version of [1,2] as const)app.get<{Params:{id:string}}>(`/v${version}/staff/sales/:id/receipt`,async(request,reply)=>{if(!keys)return reply.code(404).send({error:'commerce_disabled'});const s=await staff(request,reply,['admin','agent'],false);if(!s)return;try{const sale=await visibleSale(s,request.params.id);if(!sale)return reply.code(404).send({error:'not_found'});return {receipt:{sale:saleDto(sale,version),voucher:await readVoucher(pool!,sale.id,keys!)},simulation:sale.simulation};}catch(error){return errors(reply,error);}});
 for(const version of [1,2] as const)app.post(`/v${version}/receipt-pairings`,{onRequest:limits.customer(10)},async(request,reply)=>{
  if(!newCashSalesEnabled)return reply.code(404).send({error:'cash_sales_not_ready'});
  const id=await account(request,reply);if(!id)return;const key=requestKey(request),b=record(request.body);
  if(!key)return reply.code(400).send({error:'invalid_idempotency_key'});
  if(typeof b.bundleId!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(b.bundleId)||(b.siteId!==undefined&&(typeof b.siteId!=='string'||!uuid.test(b.siteId)))||Object.keys(b).some(k=>!['bundleId','siteId'].includes(k)))return reply.code(400).send({error:'cash_selection_required'});
  const siteId=typeof b.siteId==='string'?b.siteId.toLowerCase():null;
  if(siteId!==null&&!demo&&!acceptedCashSites.has(siteId))return reply.code(409).send({error:'cash_site_not_accepted'});
  try{await endOtherWindows(request,demo);const result=await createCashReference(pool!,id,key,b.bundleId,siteId,keys!,siteQualification.cash,version);return reply.code(result.replayed?200:201).send(result);}catch(error){return errors(reply,error);}
 });
 for(const version of [1,2] as const)app.post(`/v${version}/staff/cash-references/lookup`,{onRequest:limits.staff(20)},async(request,reply)=>{
  const s=await staff(request,reply,['admin','agent']);if(!s)return;const b=record(request.body),code=typeof b.code==='string'?b.code.toUpperCase().replace(/[-\s]/g,''):'';
  if(!/^[A-Z2-9]{10}$/.test(code)||typeof b.siteId!=='string'||!uuid.test(b.siteId))return reply.code(400).send({error:'invalid_reference'});
  if(!allowedSite(s,b.siteId))return reply.code(403).send({error:'site_forbidden'});
  try{
   const reference=await lookupCashReference(pool!,code,b.siteId,s.role==='agent'?s.staffId:null,siteQualification.cash,version);
   return reference??reply.code(404).send({error:'reference_not_found'});
  }catch(error){return errors(reply,error);}
 });
 // Pre-printed voucher cards. Printing creates bearer codes with no value, so
 // it stays available while sales are paused; only a recorded cash sale
 // activates a card. Revealing printable codes needs a fresh authenticator check.
 for(const version of [1,2] as const){
  app.post(`/v${version}/admin/voucher-cards/batches`,{onRequest:limits.staff(30)},async(request,reply)=>{
   if(!keys)return reply.code(404).send({error:'commerce_disabled'});
   const s=await staff(request,reply,['admin'],false,true);if(!s)return;
   const b=record(request.body),key=requestKey(request),agentId=b.agentId===undefined||b.agentId===null?null:b.agentId;
   if(!key||typeof b.bundleId!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(b.bundleId)||(agentId!==null&&(typeof agentId!=='string'||!uuid.test(agentId)))||!Number.isInteger(b.quantity)||Number(b.quantity)<1||Number(b.quantity)>500||typeof b.reason!=='string'||b.reason.trim().length<10||b.reason.length>500||Object.keys(b).some(k=>!['bundleId','agentId','quantity','reason'].includes(k)))return reply.code(400).send({error:'invalid_card_batch'});
   const assigned=typeof agentId==='string'?agentId.toLowerCase():null;
   try{
    const replay=(await pool!.query('SELECT 1 FROM voucher_card_batches WHERE actor_id=$1 AND request_key=$2',[s.staffId,key])).rowCount;
    if(assigned&&!replay){
     const target=await identityStaff(request,demo,`/internal/v1/staff/users/${assigned}`,'staff:read'),agent=target.data;
     if(target.status===404)return reply.code(409).send({error:'card_agent_not_eligible'});
     if(target.status!==200||!agent||typeof agent.staffId!=='string'||agent.staffId.toLowerCase()!==assigned)return reply.code(503).send({error:'identity_unavailable'});
     if(agent.role!=='agent'||agent.status!=='approved')return reply.code(409).send({error:'card_agent_not_eligible'});
    }
    const result=await createCardBatch(pool!,s.staffId,key,{bundleId:b.bundleId,agentId:assigned,quantity:Number(b.quantity),reason:b.reason.trim()},keys,version);
    return reply.code(result.replayed?200:201).send(result);
   }catch(error){return errors(reply,error);}
  });
  app.get<{Querystring:{before?:string}}>(`/v${version}/admin/voucher-cards/batches`,async(request,reply)=>{
   const s=await staff(request,reply,['admin'],false);if(!s)return;
   const {before}=request.query;if(before!==undefined&&!uuid.test(before))return reply.code(400).send({error:'invalid_request'});
   try{return await listCardBatches(pool!,version,before);}catch(error){return errors(reply,error);}
  });
  app.get<{Params:{id:string}}>(`/v${version}/admin/voucher-cards/batches/:id/sheet`,{onRequest:limits.staff(20)},async(request,reply)=>{
   if(!keys)return reply.code(404).send({error:'commerce_disabled'});
   const s=await staff(request,reply,['admin'],false,true);if(!s)return;
   if(!uuid.test(request.params.id))return reply.code(404).send({error:'not_found'});
   try{const sheet=await readCardSheet(pool!,request.params.id.toLowerCase(),keys,version);return sheet??reply.code(404).send({error:'not_found'});}catch(error){return errors(reply,error);}
  });
  app.post<{Params:{id:string}}>(`/v${version}/admin/voucher-cards/batches/:id/void`,{onRequest:limits.staff(20)},async(request,reply)=>{
   const s=await staff(request,reply,['admin'],false,true);if(!s)return;
   const b=record(request.body),numbers=b.numbers===undefined?null:b.numbers;
   if(!uuid.test(request.params.id)||typeof b.reason!=='string'||b.reason.trim().length<10||b.reason.length>500||(numbers!==null&&(!Array.isArray(numbers)||numbers.length<1||numbers.length>500||numbers.some(n=>!Number.isInteger(n)||n<1||n>500)))||Object.keys(b).some(k=>!['reason','numbers'].includes(k)))return reply.code(400).send({error:'invalid_card_void'});
   try{const result=await voidCards(pool!,s.staffId,request.params.id.toLowerCase(),b.reason.trim(),numbers as number[]|null,version);return result??reply.code(404).send({error:'not_found'});}catch(error){return errors(reply,error);}
  });
  app.post(`/v${version}/staff/voucher-cards/lookup`,{onRequest:limits.staff(30)},async(request,reply)=>{
   const s=await staff(request,reply,['admin','agent']);if(!s)return;
   const b=record(request.body);
   if(typeof b.code!=='string'||b.code.length>64||!voucherCodePattern.test(normalized(b.code))||Object.keys(b).some(k=>k!=='code'))return reply.code(400).send({error:'invalid_card'});
   try{const card=await lookupCard(pool!,b.code,s.role==='agent'?s.staffId:null,version);return card??reply.code(404).send({error:'card_not_found'});}catch(error){return errors(reply,error);}
  });
 }
 for(const version of [1,2] as const)app.post<{Params:{id:string}}>(`/v${version}/receipt-pairings/:id/cancel`,async(request,reply)=>{
  const id=await account(request,reply);if(!id)return;if(!uuid.test(request.params.id))return reply.code(404).send({error:'not_found'});
  try{const result=await cancelCashReference(pool!,id,request.params.id,version);return result??reply.code(404).send({error:'not_found'});}catch(error){return errors(reply,error);}
 });
  for(const version of [1,2] as const)app.get<{Params:{id:string}}>(`/v${version}/receipt-pairings/:id`,async(request,reply)=>{
   if(!keys)return reply.code(404).send({error:'commerce_disabled'});
   const id=await account(request,reply,false);if(!id)return;
   if(!uuid.test(request.params.id))return reply.code(404).send({error:'not_found'});
   try{
    const row=(await pool!.query('SELECT * FROM receipt_pairings WHERE id=$1 AND customer_id=$2',[request.params.id,id])).rows[0];
    if(!row)return reply.code(404).send({error:'not_found'});
    const sale=row.sale_id?(await pool!.query('SELECT * FROM agent_sales WHERE id=$1',[row.sale_id])).rows[0]:undefined;
    const reference={status:referenceStatus(row),quote:referenceQuote(row,version,sale),expiresAt:row.expires_at};
    if(!sale)return reference;
    return {...reference,receipt:{sale:saleDto(sale,version),voucher:await readVoucher(pool!,sale.id,keys!)}};
   }catch(error){return errors(reply,error);}
  });
 // The voucher as a way back. The bundle stays with the guest who redeemed its code, so an
 // empty window that enters the code becomes that guest's window.
 // A guest also hears who this browser is now and, when the code opened another guest, since when
 // the code has been in use: whoever bought it as new finds out.
 // A code must never open what it did not pay for. With a newer code of the same guest it goes on.
 function noMoreThanThisCode(holder:Awaited<ReturnType<typeof voucherHolder>>){
  if(holder?.boughtMore||holder?.newerCode)throw new VoucherError('voucher_needs_help',holder.boughtMore?{}:{newerCode:true});
 }
 async function redeemOrReopen(request:FastifyRequest,reply:FastifyReply,who:UsageIdentity|null,code:string,version:AllowanceContractVersion){
  const holder=await voucherHolder(pool!,who?.customerId??null,code,demo,version);
  if(!holder){
   if(!who)throw new VoucherError('invalid_or_used');
   const own=await redeemVoucher(pool!,who.customerId,code,demo,version,()=>endOtherWindows(request,demo));
   return who.guest?{...own,customerId:who.customerId}:own;
  }
  // Identity opens nothing for a signed-in customer, and says so.
  const windowInUse=holder.windowInUse&&who?.guest!==false;
  const answer=await openGuest(request,demo,holder.guestId,!windowInUse&&!holder.boughtMore&&!holder.newerCode,holder.phones);
  const refused='refused' in answer?answer.refused:null;
  if(refused==='member_target')throw new VoucherError('voucher_in_account');
  if(windowInUse)throw new VoucherError('voucher_window_in_use');
  noMoreThanThisCode(holder);
  if('refused' in answer)throw new VoucherError(refused==='member_session'?'voucher_signed_in':refused==='too_many'?'voucher_open_limit':'not_authenticated');
  // This guest may have begun to pay in another window while identity answered, or redeemed a newer code.
  noMoreThanThisCode(await voucherHolder(pool!,who?.customerId??null,code,demo,version));
  // This browser's own cookie has ended by now. Identity knows the window by the one it just gave.
  const opened={headers:{cookie:answer.setCookie.split(';')[0]}};
  const redeemed=await redeemVoucher(pool!,holder.guestId,code,demo,version,()=>endOtherWindows(opened,demo));
  reply.header('Set-Cookie',answer.setCookie);
  return {...redeemed,customerId:holder.guestId,...(redeemed.replayed?{firstUsedAt:holder.firstUsedAt}:{})};
 }
 // Each customer session has its own budget before the per-account check below;
 // the 600 per address ceiling replaces the earlier 240 per address limit.
 for(const version of [1,2] as const)app.post(`/v${version}/vouchers/redeem`,{onRequest:limits.customer(20)},async(request,reply)=>{
  if(!redemptionEnabled)return reply.code(404).send({error:'voucher_redemption_disabled'});
  const b=record(request.body),reopen=b.reopen===true;
  // A request that opens a guest ends the window's own session. When its answer gets lost, the
  // same request comes again with the ended cookie, and may still ask for the same guest.
  const cookie=reopen?limits.customerKey(request):null,who=reopen?await known(request,reply,identity,false,!!cookie):null;
  const id=reopen?who?.customerId??null:await account(request,reply,false);
  const limited=id??(reply.sent?null:cookie);if(!limited)return;
  redemptionAccounts.set(request,limited);
  const limit=await checkRedemptionRate(request);
  if(!limit.isAllowed&&limit.isExceeded)return reply.header('Retry-After',limit.ttlInSeconds).code(429).send({error:'voucher_redemption_rate_limited'});
  if(typeof b.code!=='string'||b.code.length>64)return reply.code(400).send({error:'invalid_or_used'});
  try{return reopen?await redeemOrReopen(request,reply,who,b.code,version):await redeemVoucher(pool!,id!,b.code,demo,version,()=>endOtherWindows(request,demo));}
  catch(error){
   // A window without a session learns nothing about a code.
   const known=error instanceof VoucherError||error instanceof AllowanceError;
   return known&&(!id||error.code==='not_authenticated')?reply.code(401).send({error:'not_authenticated'}):errors(reply,error);
  }
 });
 async function internal(request:FastifyRequest,reply:FastifyReply,scope:string){const secret=process.env.INTERNAL_DELIVERY_SECRET;if(!enabled||!pool||!secret||Buffer.byteLength(secret)<32||(!demo&&secret.startsWith('DEMO_ONLY_'))){reply.code(503).send({error:'unavailable'});return false;}try{const header=request.headers.authorization;if(!header?.startsWith('Bearer '))throw Error();const {payload}=await jwtVerify(header.slice(7),new TextEncoder().encode(secret),{algorithms:['HS256'],issuer:'notification',subject:'notification',audience:'prepaid-access',requiredClaims:['iat','exp','sub'],maxTokenAge:'30s'});if(payload.scope!==scope){reply.code(403).send({error:'forbidden'});return false;}return true;}catch{reply.code(401).send({error:'unauthorized'});return false;}}
 app.get<{Params:{id:string}}>('/internal/v1/deliveries/:id',async(request,reply)=>{
  if(!await internal(request,reply,'delivery:read'))return;
  const reference=request.params.id;
  if(!uuid.test(reference))return reply.code(404).send({error:'not_found'});
  try{
   const data=(await pool!.query(`SELECT d.*,s.start_by,s.bundle_id,s.phones,s.simulation FROM agent_sale_deliveries d
     JOIN agent_sales s ON s.id=d.sale_id WHERE d.sale_id=$1`,[reference])).rows[0];
   if(!data){
    const delivery=await readEcoCashDelivery(pool!,reference,keys!,demo);
    return delivery??reply.code(404).send({error:'not_found'});
   }
   if(data.channel==='receipt'||data.channel==='paper'||data.channel==='card')return {deliveryReference:data.sale_id,saleId:data.sale_id,channel:'none',simulation:data.simulation};
   if(data.start_by.getTime()<=Date.now())return reply.code(410).send({error:'voucher_expired'});
   const details=JSON.parse(unseal({keyId:data.key_id,iv:data.payload_iv,cipher:data.payload_cipher,tag:data.payload_tag},keys!,`sale:${data.sale_id}`));
   const voucher=await readVoucher(pool!,data.sale_id,keys!);
   if(!voucher.code)return reply.code(410).send({error:'voucher_refunded'});
   return {deliveryReference:data.sale_id,saleId:data.sale_id,channel:'sms',to:details.phone,from:process.env.SMS_SENDER??'PasoFi',
     message:voucherSmsMessage(data.bundle_id,voucher.code,false,data.phones),simulation:data.simulation};
  }catch(error){
   if(error instanceof VoucherError && error.code==='ecocash_delivery_closed')return reply.code(410).send({error:error.code});
   return errors(reply,error);
  }
 });
 async function notification(request:FastifyRequest,path:string,method='GET',body?:unknown){const base=process.env.NOTIFICATION_URL,secret=process.env.INTERNAL_DELIVERY_SECRET;if(!base||!secret||Buffer.byteLength(secret)<32)throw Error();const target=new URL(base);if(target.username||target.password||target.search||target.hash||target.pathname!=='/'||(!demo&&target.protocol!=='https:')||(demo&&!['http:','https:'].includes(target.protocol)))throw Error();const token=await new SignJWT({scope:method==='GET'?'delivery:status':'delivery:resend'}).setProtectedHeader({alg:'HS256'}).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('notification').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(secret));const r=await fetch(new URL(path,target),{method,headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(3000),redirect:'error'});return {status:r.status,data:await boundedJson(r)};}
 app.get<{Params:{id:string}}>('/v1/staff/sales/:id/delivery',async(request,reply)=>{const s=await staff(request,reply);if(!s)return;try{const sale=await visibleSale(s,request.params.id);if(!sale)return reply.code(404).send({error:'not_found'});const result=await notification(request,`/internal/v1/deliveries/${sale.id}/status`);return reply.code(result.status).send(result.data);}catch{return errors(reply,null);}});
 app.post<{Params:{id:string}}>('/v1/staff/sales/:id/resend',{onRequest:limits.staff(5)},async(request,reply)=>{const s=await staff(request,reply,['admin','agent']);if(!s)return;const key=requestKey(request),b=record(request.body);if(!key||typeof b.reason!=='string'||b.reason.trim().length<10||b.reason.length>500)return reply.code(400).send({error:'reason_required'});try{const sale=await visibleSale(s,request.params.id);if(!sale||sale.delivery==='receipt'||sale.delivery==='paper'||sale.delivery==='card')return reply.code(404).send({error:'not_found'});const result=await notification(request,`/internal/v1/deliveries/${sale.id}/resend`,'POST',{requestId:key,actorId:s.staffId,reason:b.reason.trim()});return reply.code(result.status).send(result.data);}catch{return errors(reply,null);}});
 return customerSites;
}
