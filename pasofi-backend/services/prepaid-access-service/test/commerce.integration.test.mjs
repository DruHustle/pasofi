import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {jwtVerify,SignJWT} from 'jose';
import pg from 'pg';
import {buildApp} from '../dist/app.js';
import {sellVoucher} from '../dist/vouchers.js';
import {loadDeliveryKeys} from '../dist/delivery-crypto.js';
import {phonesOn} from './fixtures/phones.mjs';
const url=process.env.PAMOFI_TEST_DATABASE_URL;
const identitySecret='test_identity_secret_at_least_32_bytes',deliverySecret='test_delivery_secret_at_least_32_bytes';
const origin='http://localhost:5173';
async function setup(options={}){
 const pool=new pg.Pool({connectionString:url,max:10}),site=randomUUID(),otherSite=randomUUID(),customer=randomUUID(),otherCustomer=randomUUID(),admin=randomUUID(),agent=randomUUID(),otherAgent=randomUUID(),support=randomUUID();
 const staff={admin:{staffId:admin,role:'admin',siteIds:[],version:1,mfaVerified:true},agent:{staffId:agent,role:'agent',siteIds:[site],version:1,mfaVerified:true},other:{staffId:otherAgent,role:'agent',siteIds:[site,otherSite],version:1,mfaVerified:true},support:{staffId:support,role:'support',siteIds:[site],version:1,mfaVerified:true}};
 for(const principal of Object.values(staff))principal.mfaVerifiedAt=new Date().toISOString();
 const targetIdentity={response:null,requests:0};
 const server=createServer(async(req,res)=>{try{
  const {payload}=await jwtVerify((req.headers.authorization??'').replace(/^Bearer /,''),new TextEncoder().encode(identitySecret),{issuer:'prepaid-access',subject:'prepaid-access',audience:'identity'}),cookie=req.headers.cookie??'';let result;
  if(req.url==='/internal/v1/session'&&payload.scope==='identity:resolve'){
   if(!cookie.includes('customer=')){res.writeHead(401);res.end('{}');return;}result={customerId:cookie.includes('customer=other')?otherCustomer:customer};
  }else if(req.url==='/internal/v1/guest-sessions/end-others'&&payload.scope==='identity:end-others'&&cookie.includes('customer=')){result={ended:0};
  }else if(req.url==='/internal/v1/staff/session'&&payload.scope==='staff:resolve'){
   const name=/staff=([^;]+)/.exec(cookie)?.[1];if(name==='pending'){res.writeHead(403);res.end('{}');return;}result=staff[name];if(!result){res.writeHead(401);res.end('{}');return;}
  }else if(req.url?.startsWith('/internal/v1/staff/users/')&&payload.scope==='staff:read'){
   ++targetIdentity.requests;if(targetIdentity.response){res.writeHead(targetIdentity.response.status,{'content-type':'application/json'});res.end(JSON.stringify(targetIdentity.response.body));return;}
   const id=req.url.split('/').at(-1),found=Object.values(staff).find(s=>s.staffId===id);if(!found){res.writeHead(404);res.end('{}');return;}result={...found,status:found.status??'approved'};
  }else throw Error();
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));
 }catch{res.writeHead(401);res.end('{}');}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const env={DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',IDENTITY_URL:`http://127.0.0.1:${server.address().port}`,INTERNAL_IDENTITY_SECRET:identitySecret,INTERNAL_DELIVERY_SECRET:deliverySecret,PUBLIC_ORIGIN:origin,PAMOFI_COMMERCE_ENABLED:'true',PAMOFI_VOUCHER_REDEMPTION_WHILE_SALES_PAUSED:'false',VOUCHER_DELIVERY_ACTIVE_KEY_ID:'v1',VOUCHER_DELIVERY_KEYS_JSON:JSON.stringify({v1:randomBytes(32).toString('base64')}),PAMOFI_AGENT_COMMISSION_BPS:'1000',PAMOFI_PAYMENTS_ENABLED:'true',PAMOFI_PAYMENT_MODE:'mock',PAYMENT_RECONCILIATION_WORKER_ENABLED:'false',PAMOFI_SMS_DELIVERY_ENABLED:'false',...(options.env??{})};
 const saved=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);const app=buildApp();
 const call=(method,path,body,who='admin',key=randomUUID())=>app.inject({method,url:path,headers:{origin,cookie:who.startsWith('customer')?`customer=${who==='customer2'?'other':'main'}`:`staff=${who}`,'idempotency-key':key},...(body===undefined?{}:{payload:body})});
 async function cleanup(){await app.close();await new Promise(resolve=>server.close(resolve));await pool.query('DELETE FROM commerce_audit WHERE actor_id=ANY($1::uuid[])',[[admin,agent,otherAgent,support]]);await pool.query('DELETE FROM receipt_pairings WHERE customer_id=ANY($1::uuid[])',[[customer,otherCustomer]]);await pool.query('DELETE FROM access_grants WHERE customer_id=ANY($1::uuid[])',[[customer,otherCustomer]]);await pool.query('DELETE FROM payment_reviews WHERE order_id IN (SELECT id FROM purchase_orders WHERE customer_id=ANY($1::uuid[]))',[[customer,otherCustomer]]);await pool.query('DELETE FROM verified_charges WHERE order_id IN (SELECT id FROM purchase_orders WHERE customer_id=ANY($1::uuid[]))',[[customer,otherCustomer]]);await pool.query('DELETE FROM purchase_entitlements WHERE customer_id=ANY($1::uuid[])',[[customer,otherCustomer]]);await pool.query('DELETE FROM provider_payment_attempts WHERE customer_id=ANY($1::uuid[])',[[customer,otherCustomer]]);await cleanupInvoiceEvidence(pool,{customerIds:[customer,otherCustomer]});await pool.query('DELETE FROM mock_payment_records WHERE order_id IN (SELECT id FROM purchase_orders WHERE customer_id=ANY($1::uuid[]))',[[customer,otherCustomer]]);await pool.query('DELETE FROM purchase_orders WHERE customer_id=ANY($1::uuid[])',[[customer,otherCustomer]]);await pool.query('DELETE FROM event_outbox WHERE aggregate_id IN (SELECT id FROM agent_sales WHERE agent_id=ANY($1::uuid[]))',[[agent,otherAgent]]);await pool.query('DELETE FROM voucher_cards WHERE batch_id IN (SELECT id FROM voucher_card_batches WHERE actor_id=$1)',[admin]);await pool.query('DELETE FROM voucher_card_batches WHERE actor_id=$1',[admin]);await pool.query('DELETE FROM agent_sale_deliveries WHERE sale_id IN (SELECT id FROM agent_sales WHERE agent_id=ANY($1::uuid[]))',[[agent,otherAgent]]);await pool.query('DELETE FROM cash_refund_events WHERE refund_id IN (SELECT r.id FROM cash_refunds r JOIN agent_sales s ON s.id=r.sale_id WHERE s.agent_id=ANY($1::uuid[]))',[[agent,otherAgent]]);await pool.query('DELETE FROM cash_refunds WHERE sale_id IN (SELECT id FROM agent_sales WHERE agent_id=ANY($1::uuid[]))',[[agent,otherAgent]]);await pool.query('DELETE FROM issued_vouchers WHERE sale_id IN (SELECT id FROM agent_sales WHERE agent_id=ANY($1::uuid[]))',[[agent,otherAgent]]);await cleanupInvoiceEvidence(pool,{agentIds:[agent,otherAgent]});await pool.query('DELETE FROM agent_sales WHERE agent_id=ANY($1::uuid[])',[[agent,otherAgent]]);await pool.query('DELETE FROM inventory_allocations WHERE actor_id=$1',[admin]);await pool.query('DELETE FROM agent_stock WHERE agent_id=ANY($1::uuid[])',[[agent,otherAgent,support]]);await pool.query('DELETE FROM cash_shifts WHERE agent_id=ANY($1::uuid[])',[[agent,otherAgent]]);await pool.query('DELETE FROM sales_locations WHERE id=ANY($1::uuid[])',[[site,otherSite]]);await pool.end();for(const [k,v]of Object.entries(saved)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
 await call('POST','/v1/admin/sites',{id:site,name:options.siteName??'Test site one'});await call('POST','/v1/admin/sites',{id:otherSite,name:'Test site two'});if(options.shifts!==false&&env.PAMOFI_COMMERCE_ENABLED==='true'){for(const who of ['agent','other'])for(const siteId of staff[who].siteIds){const opened=await call('POST','/v1/staff/cash-shifts',{siteId,currency:'USD',openingMinor:0},who);assert.equal(opened.statusCode,201);}}return {pool,app,call,cleanup,site,otherSite,customer,otherCustomer,admin,agent,otherAgent,support,staff,targetIdentity};
}
async function paperFixtures(f,quantity=1) {
 const allocated=await f.call('POST','/v1/admin/inventory/allocations',{
  agentId:f.agent,siteId:f.site,bundleId:'mini',quantity,reason:'Exercise the paid paper receipt and print queue boundary'
 });
 assert.equal(allocated.statusCode,201,allocated.body);
 return async ()=>{
  const sold=await f.call('POST','/v1/staff/sales',{siteId:f.site,bundleId:'mini',delivery:'paper',
   payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}},'agent');
  assert.equal(sold.statusCode,201,sold.body);
  return sold.json().sale;
 };
}
async function cleanPrinting(f) {
 await f.pool.query('DELETE FROM receipt_print_jobs WHERE site_id=ANY($1::uuid[])',[[f.site,f.otherSite]]);
 await f.pool.query('DELETE FROM receipt_printers WHERE site_id=ANY($1::uuid[])',[[f.site,f.otherSite]]);
}
test('native 58 mm printing authorizes a paid receipt once through a private handoff while sales are paused',{skip:!url},async()=>{
 const f=await setup({env:{PASOFI_NETUM_PRINT_ENABLED:'false',PASOFI_NETUM_ANDROID_PRINT_ENABLED:'true'}});
 let nativeApp;
 try {
  const sell=await paperFixtures(f),sale=await sell();
  const receiptPath=`/v1/staff/sales/${sale.id}/receipt`;
  const original=(await f.call('GET',receiptPath,undefined,'agent')).json().receipt;
  const printer=(await f.call('POST','/v1/staff/printers',{siteId:f.site,name:'Outlet 58',transport:'system',paperWidth:58,copies:1,enabled:true},'agent')).json().printer;
  const request={kind:'receipt',printerId:printer.id,saleId:sale.id};
  const job=(await f.call('POST','/v1/staff/print-jobs',request,'agent')).json().job;
  const handoff=`/v1/staff/print-jobs/${job.id}/native-handoff`;
  const claimPath='/v1/native/receipt-print/claim';
  const resultPath='/v1/native/receipt-print/result';
  const disabled=(await f.call('GET','/v1/capabilities')).json();
  assert.equal(disabled.nativeReceiptPrinting,false);
  // The Android gate never opens a route the shared native gate keeps closed.
  assert.equal(disabled.nativeReceiptPrintingAndroid,false);
  assert.equal((await f.call('POST',handoff,{},'agent')).statusCode,404);
  assert.equal((await f.app.inject({method:'POST',url:claimPath,payload:{ticket:randomBytes(32).toString('base64url')}})).statusCode,404);
  assert.equal((await f.app.inject({method:'POST',url:resultPath,payload:{}})).statusCode,404);

  process.env.PASOFI_NETUM_PRINT_ENABLED='true';
  process.env.PAMOFI_COMMERCE_ENABLED='false';
  nativeApp=buildApp();
  const staffCall=(url,payload,who='agent')=>nativeApp.inject({method:'POST',url,payload,
   headers:{origin,cookie:`staff=${who}`,'idempotency-key':randomUUID()}});
  const nativeCall=(url,payload,headers={})=>nativeApp.inject({method:'POST',url,payload,headers});
  const capabilities=(await nativeApp.inject({url:'/v1/capabilities'})).json();
  assert.equal(capabilities.staffSales,false);
  assert.equal(capabilities.nativeReceiptPrinting,true);
  assert.equal(capabilities.nativeReceiptPrintingAndroid,true);
  assert.equal((await staffCall(handoff,{},'other')).statusCode,404);
  assert.equal((await nativeCall(handoff,{}, {cookie:'staff=agent'})).statusCode,403);
  const replaced=(await staffCall(handoff,{})).json().ticket;
  const minted=await staffCall(handoff,{});
  assert.equal(minted.statusCode,201,minted.body);
  assert.equal(minted.headers['cache-control'],'no-store');
  const {ticket}=minted.json();
  assert.match(ticket,/^[A-Za-z0-9_-]{43}$/);
  assert.equal(minted.body.includes(original.voucher.code),false);
  assert.equal((await nativeCall(claimPath,{ticket:replaced})).statusCode,404);
  const unconfirmed={ticket,status:'unknown',errorCode:'submission_unverified'};
  assert.equal((await nativeCall(resultPath,unconfirmed)).statusCode,404);
  assert.equal((await nativeCall(claimPath,{ticket},{origin})).statusCode,403);
  assert.equal((await nativeCall(claimPath,{ticket},{'x-pasofi-native-customer':'1'})).statusCode,403);
  const results=await Promise.all([nativeCall(claimPath,{ticket}),nativeCall(claimPath,{ticket})]);
  const alwaysPrivate=results.find(result=>result.statusCode===200);
  assert.equal(results.filter(result=>result.statusCode===200).length,1,results.map(result=>result.statusCode).join(','));
  assert.equal(alwaysPrivate.headers['cache-control'],'no-store');
  assert.deepEqual(alwaysPrivate.json().receipt.voucher,original.voucher);
  assert.equal(alwaysPrivate.json().job.status,'printing');
  assert.equal(results.find(result=>result!==alwaysPrivate).json().receipt,undefined);
  assert.equal((await staffCall(`/v1/staff/print-jobs/${job.id}/begin`,{})).statusCode,409);
  assert.equal((await staffCall(`/v1/staff/print-jobs/${job.id}/result`,{status:'failed'})).statusCode,409);
  assert.equal((await nativeCall(resultPath,{...unconfirmed,status:'confirmed'})).statusCode,400);
  const finished=await nativeCall(resultPath,unconfirmed);
  assert.equal(finished.json().job.status,'unknown',finished.body);
  assert.equal(finished.json().job.errorCode,'submission_unverified');
  assert.deepEqual((await nativeCall(resultPath,unconfirmed)).json(),finished.json());
  assert.equal((await nativeCall(resultPath,{ticket,status:'failed',errorCode:'platform_unavailable'})).statusCode,409);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM issued_vouchers WHERE sale_id=$1',[sale.id])).rows[0].count,1);
  assert.deepEqual((await f.call('GET',receiptPath,undefined,'agent')).json().receipt,original);
 } finally {if(nativeApp)await nativeApp.close();await cleanPrinting(f);await f.cleanup();}
});

test('native handoff expires without releasing the queue and supports 58 mm voucher-free test jobs',{skip:!url},async()=>{
 const f=await setup({env:{PASOFI_NETUM_PRINT_ENABLED:'true',PASOFI_NETUM_ANDROID_PRINT_ENABLED:''}});
 try {
  assert.equal((await f.call('GET','/v1/capabilities')).json().nativeReceiptPrintingAndroid,false);
  const claimPath='/v1/native/receipt-print/claim';
  const resultPath='/v1/native/receipt-print/result';
  const jobFor=async paperWidth=>{
   const printer=(await f.call('POST','/v1/staff/printers',{siteId:f.site,name:`Outlet ${paperWidth}`,transport:'system',paperWidth,copies:1,enabled:true},'agent')).json().printer;
   return (await f.call('POST','/v1/staff/print-jobs',{kind:'test',printerId:printer.id},'agent')).json().job;
  };
  const mint=job=>f.call('POST',`/v1/staff/print-jobs/${job.id}/native-handoff`,{},'agent');
  const nativeCall=(url,payload)=>f.app.inject({method:'POST',url,payload});
  const wide=await jobFor(80);
  assert.equal((await mint(wide)).statusCode,409);
  const job=await jobFor(58);
  const first=(await mint(job)).json().ticket;
  await f.pool.query(`UPDATE receipt_native_print_handoffs SET issued_at=clock_timestamp()-interval '2 minutes',
   expires_at=clock_timestamp()-interval '1 minute' WHERE job_id=$1`,[job.id]);
  assert.equal((await nativeCall(claimPath,{ticket:first})).statusCode,404);
  assert.equal((await f.pool.query('SELECT status FROM receipt_print_jobs WHERE id=$1',[job.id])).rows[0].status,'queued');
  const ticket=(await mint(job)).json().ticket;
  const started=await nativeCall(claimPath,{ticket});
  assert.equal(started.statusCode,200,started.body);
  assert.equal(started.json().receipt,null);
  assert.equal(started.json().job.paperWidth,58);
  const finished=await nativeCall(resultPath,{ticket,status:'failed',errorCode:'platform_unavailable'});
  assert.equal(finished.statusCode,200,finished.body);
  assert.equal(finished.json().job.status,'failed');
  assert.equal((await mint(job)).statusCode,409);
 } finally {await cleanPrinting(f);await f.cleanup();}
});

test('optional system printing survives a sales pause and authorizes one dispatch of the same paid voucher per explicit request',{skip:!url},async()=>{
 const f=await setup();
 let paused;
 try {
  const sell=await paperFixtures(f);
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,'mini'])).rows[0].quantity,1);
  const sale=await sell();
  const receiptPath=`/v1/staff/sales/${sale.id}/receipt`;
  const receipt=(await f.call('GET',receiptPath,undefined,'agent')).json().receipt;
  assert.ok(receipt.voucher.code);
  assert.deepEqual((await f.call('GET','/v1/staff/print-jobs',undefined,'agent')).json().jobs,[]);
  assert.equal((await f.call('GET','/v1/staff/printers',undefined,'customer')).statusCode,401);
  const configured={siteId:f.site,name:'Outlet system printer',transport:'system',paperWidth:58,copies:2};
  const made=await f.call('POST','/v1/staff/printers',configured,'agent');
  assert.equal(made.statusCode,201,made.body);
  const printer=made.json().printer;
  assert.equal(printer.enabled,false);
  assert.equal(printer.autoPrint,false);
  assert.equal(printer.isDefault,false);
  const request={kind:'receipt',printerId:printer.id,saleId:sale.id};
  assert.equal((await f.call('POST','/v1/staff/print-jobs',request,'agent')).statusCode,409);
  assert.equal((await f.call('PATCH',`/v1/staff/printers/${printer.id}`,{enabled:true},'agent')).statusCode,200);
  assert.equal((await f.call('POST','/v1/staff/print-jobs',request,'other')).statusCode,404);
  assert.equal((await f.call('POST','/v1/staff/printers',{...configured,siteId:randomUUID()},'agent')).statusCode,404);

  process.env.PAMOFI_COMMERCE_ENABLED='false';
  paused=buildApp();
  const call=(method,url,payload,key=randomUUID(),cookie='staff=agent')=>paused.inject({
   method,url,headers:{origin,cookie,'idempotency-key':key},...(payload===undefined?{}:{payload})
  });
  const caps=(await paused.inject({url:'/v1/capabilities'})).json();
  assert.equal(caps.staffSales,false);
  assert.equal(caps.receiptPrinting,true);
  assert.equal((await paused.inject({method:'POST',url:'/v1/staff/print-jobs',
   headers:{cookie:'staff=agent','idempotency-key':randomUUID()},payload:request})).statusCode,403);
  const key=randomUUID();
  const queued=await call('POST','/v1/staff/print-jobs',request,key);
  assert.equal(queued.statusCode,201,queued.body);
  const job=queued.json().job;
  assert.equal(job.status,'queued');
  assert.equal(job.copies,2);
  assert.equal(job.voucherId,receipt.voucher.id);
  assert.equal(queued.json().receipt,undefined);
  assert.deepEqual((await call('POST','/v1/staff/print-jobs',request,key)).json().job,job);
  assert.equal((await call('POST','/v1/staff/print-jobs',request)).json().error,'print_job_exists');
  assert.equal((await call('POST','/v1/staff/print-jobs',{...request,reprint:true})).json().error,'print_job_pending');
  assert.deepEqual((await call('GET',`/v1/staff/print-jobs?saleId=${sale.id}`,undefined,undefined,'staff=other')).json().jobs,[]);
  assert.equal((await call('GET',`/v1/staff/print-jobs?saleId=${sale.id}`,undefined,undefined,'staff=admin')).json().jobs.length,1);

  const begin=`/v1/staff/print-jobs/${job.id}/begin`;
  const starts=await Promise.all([call('POST',begin,{}),call('POST',begin,{})]);
  assert.deepEqual(starts.map(response=>response.statusCode).sort(),[200,409]);
  const started=starts.find(response=>response.statusCode===200).json();
  assert.equal(started.job.status,'printing');
  assert.deepEqual(started.receipt.voucher,receipt.voucher);
  assert.equal(starts.find(response=>response.statusCode===409).json().receipt,undefined);
  const result=`/v1/staff/print-jobs/${job.id}/result`;
  assert.equal((await call('POST',result,{status:'confirmed'})).statusCode,400);
  assert.equal((await call('POST',result,{status:'unknown'},undefined,'staff=other')).statusCode,404);
  const unknown=await call('POST',result,{status:'unknown'});
  assert.equal(unknown.json().job.status,'unknown',unknown.body);
  assert.deepEqual((await call('POST',result,{status:'unknown'})).json(),unknown.json());
  const retried=await call('POST','/v1/staff/print-jobs',{...request,reprint:true});
  assert.equal(retried.statusCode,201,retried.body);
  assert.equal(retried.json().job.reprint,true);
  const duplicate=(await call('POST',`/v1/staff/print-jobs/${retried.json().job.id}/begin`,{})).json().receipt;
  assert.deepEqual(duplicate.voucher,receipt.voucher);
  assert.deepEqual((await call('GET',receiptPath)).json().receipt,receipt);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM issued_vouchers WHERE sale_id=$1',[sale.id])).rows[0].count,1);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM agent_sales WHERE agent_id=$1',[f.agent])).rows[0].count,1);
  // Any-site stock is authoritative; receipt dispatch/reprint must not consume another unit.
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,'mini'])).rows[0].quantity,0);
  // Historical per-site rows may be absent, but must never retain sellable units.
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM agent_site_inventory WHERE agent_id=$1 AND quantity<>0',[f.agent])).rows[0].count,0);
 } finally {if(paused)await paused.close();await cleanPrinting(f);await f.cleanup();}
});

test('an enrolled Epson worker claims only its durable queue and never receives a revoked voucher',{skip:!url},async()=>{
 const f=await setup();
 let restarted;
 try {
  const sell=await paperFixtures(f,2),sale=await sell();
  const settings={siteId:f.site,name:'First printer',transport:'epson_epos',paperWidth:80,copies:1,enabled:true};
  assert.equal((await f.call('POST','/v1/staff/printers',{...settings,address:'127.0.0.1'},'agent')).statusCode,400);
  const provision=async config=>{
   const made=await f.call('POST','/v1/staff/printers',config,'agent');
   return made.json().printer;
  };
  const printer=await provision({...settings,address:'192.168.10.8'}),other=await provision({...settings,name:'Second printer',address:'192.168.10.9'});
  const credentials=`/v1/staff/printers/${printer.id}/credentials`;
  assert.equal((await f.call('POST',credentials,{},'agent')).statusCode,403);
  f.staff.admin.mfaVerifiedAt='1970-01-01T00:00:00.000Z';
  assert.equal((await f.call('POST',credentials,{},'admin')).statusCode,428);
  f.staff.admin.mfaVerifiedAt=new Date().toISOString();
  const token=(await f.call('POST',credentials,{},'admin')).json().token;
  const otherToken=(await f.call('POST',`/v1/staff/printers/${other.id}/credentials`,{},'admin')).json().token;
  assert.match(token,/^[0-9a-f]{64}$/);
  assert.equal((await f.call('GET','/v1/staff/printers',undefined,'agent')).body.includes(token),false);
  const queued=await f.call('POST','/v1/staff/print-jobs',{kind:'receipt',printerId:printer.id,saleId:sale.id},'agent');
  assert.equal(queued.statusCode,201,queued.body);
  const job=queued.json().job;

  restarted=buildApp();
  const claimPath='/v1/print-worker/claim';
  const worker=(route,authorization,payload={},more={})=>restarted.inject({method:'POST',url:route,
   headers:{authorization:`Bearer ${authorization}`,...more},payload});
  assert.equal((await worker(claimPath,'0'.repeat(64))).statusCode,401);
  assert.equal((await worker(claimPath,token,{}, {origin})).statusCode,401);
  assert.deepEqual((await worker(claimPath,otherToken)).json(),{job:null});
  const printerPath=`/v1/staff/printers/${printer.id}`;
  assert.equal((await f.call('PATCH',printerPath,{enabled:false},'agent')).statusCode,200);
  assert.deepEqual((await worker(claimPath,token)).json(),{job:null});
  assert.equal((await f.call('PATCH',printerPath,{enabled:true},'agent')).statusCode,200);
  const claims=await Promise.all([worker(claimPath,token),worker(claimPath,token)]);
  const claimed=claims.map(response=>response.json()).find(response=>response.job?.id===job.id);
  assert.equal(claims.filter(response=>response.json().job===null).length,1);
  assert.equal(claimed.job.status,'printing');
  assert.equal(claimed.receipt.sale.id,sale.id);
  assert.equal(claimed.receipt.voucher.id,job.voucherId);
  assert.equal(claimed.printer.address,'192.168.10.8');
  assert.deepEqual((await worker(claimPath,token)).json(),{job:null});
  const resultPath=`/v1/print-worker/jobs/${job.id}/result`;
  const result={claimToken:claimed.claimToken,status:'confirmed'};
  assert.equal((await worker(resultPath,otherToken,result)).statusCode,404);
  assert.equal((await worker(resultPath,token,{...result,claimToken:'f'.repeat(64)})).statusCode,404);
  const reported=await worker(resultPath,token,result);
  assert.equal(reported.json().job.status,'confirmed',reported.body);
  assert.deepEqual((await worker(resultPath,token,result)).json(),reported.json());
  assert.equal((await worker(resultPath,token,{...result,status:'unknown'})).statusCode,409);
  const observed=(await f.call('GET','/v1/staff/printers',undefined,'agent')).json().printers.find(p=>p.id===printer.id);
  assert.equal(observed.deviceStatus,'ready');
  assert.ok(observed.lastSeenAt);

  const interrupted=(await f.call('POST','/v1/staff/print-jobs',{kind:'test',printerId:printer.id},'agent')).json().job;
  const staleToken=randomBytes(32).toString('hex');
  // Model a claim that was interrupted before the worker returned its result.
  await f.pool.query(`UPDATE receipt_print_jobs SET status='printing',started_at=clock_timestamp()-interval '3 minutes',
   lease_expires_at=clock_timestamp()-interval '1 minute',claim_token_hash=sha256($2::bytea) WHERE id=$1`,[interrupted.id,Buffer.from(staleToken)]);
  assert.deepEqual((await worker(claimPath,token)).json(),{job:null});
  const stale=(await f.call('GET','/v1/staff/print-jobs',undefined,'agent')).json().jobs.find(j=>j.id===interrupted.id);
  assert.equal(stale.status,'unknown');
  assert.equal(stale.errorCode,'claim_expired');
  assert.equal((await worker(`/v1/print-worker/jobs/${interrupted.id}/result`,token,{claimToken:staleToken,status:'confirmed'})).statusCode,409);

  const second=await sell();
  const secondJob=(await f.call('POST','/v1/staff/print-jobs',{kind:'receipt',printerId:printer.id,saleId:second.id},'agent')).json().job;
  await f.pool.query("UPDATE issued_vouchers SET state='revoked' WHERE id=$1",[secondJob.voucherId]);
  assert.deepEqual((await worker(claimPath,token)).json(),{job:null});
  const history=(await f.call('GET',`/v1/staff/print-jobs?saleId=${second.id}`,undefined,'agent')).json().jobs;
  assert.equal(history[0].status,'failed');
  assert.equal(history[0].errorCode,'voucher_unavailable');
  assert.equal((await f.call('POST','/v1/staff/print-jobs',{kind:'receipt',printerId:printer.id,saleId:second.id,reprint:true},'agent')).json().error,'print_voucher_unavailable');
  const rotated=(await f.call('POST',credentials,{},'admin')).json().token;
  assert.equal((await worker(claimPath,token)).statusCode,401);
  assert.deepEqual((await worker(claimPath,rotated)).json(),{job:null});
 } finally {if(restarted)await restarted.close();await cleanPrinting(f);await f.cleanup();}
});

test('a global sales pause preserves exact retries and private paid receipts without issuing new vouchers',{skip:!url},async()=>{
 const f=await setup(),key=randomUUID();
 let paused;
 try{
  const stock=await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:2,reason:'Exercise recovery of an already paid sale'});
  assert.equal(stock.statusCode,201);
  const pairing=(await f.call('POST','/v1/receipt-pairings',{siteId:f.site,bundleId:'mini'},'customer')).json().pairing;
  const payload={siteId:f.site,bundleId:'mini',pairingCode:pairing.code,delivery:'receipt',payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}};
  const sale=(await f.call('POST','/v1/staff/sales',payload,'agent',key)).json().sale;
  const receiptPath=`/v1/staff/sales/${sale.id}/receipt`,pairPath=`/v1/receipt-pairings/${pairing.id}`;
  const receipt=(await f.call('GET',receiptPath,undefined,'agent')).json().receipt;
  assert.ok(receipt.voucher.code);
  process.env.PAMOFI_COMMERCE_ENABLED='false';
  paused=buildApp();
  const read=(path,cookie)=>paused.inject({url:path,headers:{cookie}});
  const retry=(attemptKey,body=payload)=>paused.inject({method:'POST',url:'/v1/staff/sales',headers:{origin,cookie:'staff=agent','idempotency-key':attemptKey},payload:body});
  const caps=(await paused.inject({url:'/v1/capabilities'})).json();
  assert.equal(caps.staffSales,false);assert.equal(caps.vouchers,false);assert.equal(caps.receiptPairing,false);assert.equal(caps.cashReceiptRecovery,true);
  assert.deepEqual((await read(receiptPath,'staff=agent')).json().receipt,receipt);
  assert.deepEqual((await read(pairPath,'customer=main')).json().receipt,receipt);
  assert.equal((await read(receiptPath,'staff=other')).statusCode,404);
  assert.equal((await read(receiptPath,'staff=support')).statusCode,403);
  assert.equal((await read(pairPath,'customer=other')).statusCode,404);
  assert.equal((await read(pairPath,'')).statusCode,401);
  const recovered=await retry(key);assert.equal(recovered.statusCode,200);assert.deepEqual(recovered.json().sale,sale);assert.equal(recovered.json().replayed,true);
  assert.equal((await retry(key,{...payload,bundleId:'flex'})).json().error,'idempotency_conflict');
  assert.equal((await retry(randomUUID())).json().error,'sale_not_recorded');
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1',[f.agent])).rows[0].quantity,1);
  assert.equal((await paused.inject({method:'POST',url:'/v1/vouchers/redeem',headers:{origin,cookie:'customer=main'},payload:{code:receipt.voucher.code}})).statusCode,404);

  // A separately approved voucher recovery gate does not reopen sales, stock,
  // payment collection or receipt pairing while global commerce remains paused.
  process.env.PAMOFI_VOUCHER_REDEMPTION_WHILE_SALES_PAUSED='true';
  const recovery=buildApp();
  try{
    const recoveredCaps=(await recovery.inject({url:'/v1/capabilities'})).json();
    assert.equal(recoveredCaps.staffSales,false);
    assert.equal(recoveredCaps.receiptPairing,false);
    assert.equal(recoveredCaps.vouchers,true);
    const redeemed=await recovery.inject({method:'POST',url:'/v1/vouchers/redeem',headers:{origin,cookie:'customer=main'},payload:{code:receipt.voucher.code}});
    assert.equal(redeemed.statusCode,200);
    assert.equal(redeemed.json().replayed,false);
    const replay=await recovery.inject({method:'POST',url:'/v1/vouchers/redeem',headers:{origin,cookie:'customer=main'},payload:{code:receipt.voucher.code}});
    assert.deepEqual(replay.json(),{entitlementId:redeemed.json().entitlementId,replayed:true});
    assert.equal((await recovery.inject({method:'POST',url:'/v1/vouchers/redeem',headers:{origin,cookie:'customer=other'},payload:{code:receipt.voucher.code}})).statusCode,409);
    assert.equal((await recovery.inject({method:'POST',url:'/v1/staff/sales',headers:{origin,cookie:'staff=agent','idempotency-key':randomUUID()},payload})).statusCode,409);
    assert.equal((await recovery.inject({method:'POST',url:'/v1/receipt-pairings',headers:{origin,cookie:'customer=main','idempotency-key':randomUUID()},payload:{siteId:f.site,bundleId:'mini'}})).statusCode,404);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM purchase_entitlements WHERE customer_id=$1',[f.customer])).rows[0].n,1);
  } finally {await recovery.close();}

 }finally{if(paused)await paused.close();await f.cleanup();}
});
test('voucher mistakes are limited per customer on a shared network',{skip:!url},async()=>{
 const f=await setup({shifts:false});
 try {
  const redeem=who=>f.call('POST','/v1/vouchers/redeem',{code:'ABCD-EFGH-JKLM-2345'},who);
  for(let attempt=0;attempt<10;attempt++)assert.equal((await redeem('customer')).statusCode,409);
  const limited=await redeem('customer');
  assert.equal(limited.statusCode,429);
  assert.ok(Number(limited.headers['retry-after'])>0);
  assert.equal((await redeem('customer2')).statusCode,409);
 }finally{await f.cleanup();}
});
test('configured migration origin reaches the authenticated guard and foreign origins remain blocked',{skip:!url},async()=>{
 const f=await setup({env:{PUBLIC_ORIGIN_ALIASES:JSON.stringify(['https://pasofi.onesa.eu'])}});
 try{
  const call=origin=>f.app.inject({method:'POST',url:'/v1/admin/bundles',headers:{origin,cookie:'staff=admin'},payload:{}});
  assert.equal((await call('https://pasofi.onesa.eu')).statusCode,400);
  assert.equal((await call('https://other.onesa.eu')).statusCode,403);
 }finally{await f.cleanup();}
});
test('sales location status requires current approved admin MFA and origin even while commerce is disabled',{skip:!url},async()=>{
 const f=await setup({env:{PAMOFI_COMMERCE_ENABLED:'false',PAMOFI_PAYMENTS_ENABLED:'false',VOUCHER_DELIVERY_KEYS_JSON:''}});
 try{
  const capabilities=(await f.call('GET','/v1/capabilities')).json();assert.equal(capabilities.salesLocationStatus,true);assert.equal(capabilities.staffSales,false);assert.equal(capabilities.networkAccess,false);
  const path=`/v1/admin/sites/${f.site}`,body={enabled:false,expectedVersion:'1',reason:'Pause new sales during commissioning'};
  assert.equal((await f.call('PATCH',path,body,'missing')).statusCode,401);
  assert.equal((await f.call('PATCH',path,body,'pending')).statusCode,403);
  for(const who of ['agent','support'])assert.equal((await f.call('PATCH',path,body,who)).statusCode,403);
  assert.equal((await f.app.inject({method:'PATCH',url:path,headers:{origin:'https://foreign.example',cookie:'staff=admin','idempotency-key':randomUUID()},payload:body})).statusCode,403);
  f.staff.admin.mfaVerified=false;assert.equal((await f.call('PATCH',path,body)).statusCode,503);f.staff.admin.mfaVerified=true;
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM commerce_audit WHERE actor_id=$1 AND action='site.status'",[f.admin])).rows[0].n,0);
  const result=await f.call('PATCH',path,body);assert.equal(result.statusCode,200);assert.equal(result.json().site.enabled,false);assert.equal(result.json().site.version,'2');
  assert.equal((await f.call('GET','/v1/staff/sites')).json().sites.find(site=>site.id===f.site).enabled,false);
  const after=(await f.call('GET','/v1/capabilities')).json();for(const key of ['staffSales','vouchers','networkAccess','paymentCheckout'])assert.equal(after[key],false);
 }finally{await f.cleanup();}
});
test('sales location status validates the exact reviewed request without changing or auditing rejected input',{skip:!url},async()=>{
 const f=await setup({env:{PAMOFI_COMMERCE_ENABLED:'false'}});
 try{
  const path=`/v1/admin/sites/${f.site}`,body={enabled:false,expectedVersion:'1',reason:'Pause this sales location for review'};
  for(const changed of [{enabled:'false'},{enabled:null},{expectedVersion:1},{expectedVersion:'0'},{expectedVersion:'01'},{expectedVersion:'9223372036854775808'},{reason:'short'},{reason:' '.repeat(10)},{reason:'r'.repeat(501)},{networkAccess:false}]){
   const response=await f.call('PATCH',path,{...body,...changed});assert.equal(response.statusCode,400);assert.equal(response.json().error,'invalid_site_status');
  }
  assert.equal((await f.call('PATCH',path,body,'admin','not-a-uuid')).statusCode,400);
  assert.equal((await f.call('PATCH','/v1/admin/sites/not-a-uuid',body)).statusCode,400);
  assert.equal((await f.call('PATCH',`/v1/admin/sites/${randomUUID()}`,body)).statusCode,404);
  assert.deepEqual((await f.pool.query('SELECT enabled,status_version::text AS version FROM sales_locations WHERE id=$1',[f.site])).rows[0],{enabled:true,version:'1'});
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM commerce_audit WHERE actor_id=$1 AND action='site.status'",[f.admin])).rows[0].n,0);
 }finally{await f.cleanup();}
});
test('sales location status audits once, detects stale versions and recovers an older decision without undoing a newer one',{skip:!url},async()=>{
 const f=await setup({env:{PAMOFI_COMMERCE_ENABLED:'false'}});
 try{
  const path=`/v1/admin/sites/${f.site}`,key=randomUUID(),pause={enabled:false,expectedVersion:'1',reason:'Pause the reviewed location for commissioning'};
  const first=await f.call('PATCH',path,pause,'admin',key);assert.equal(first.statusCode,200);assert.equal(first.json().replayed,false);assert.equal(first.json().changed,true);
  const duplicate=await f.call('PATCH',path,pause,'admin',key);assert.equal(duplicate.statusCode,200);assert.equal(duplicate.json().replayed,true);assert.deepEqual(duplicate.json().site,first.json().site);
  const conflict=await f.call('PATCH',path,{...pause,reason:'Another different decision using a reused key'},'admin',key);assert.equal(conflict.statusCode,409);assert.equal(conflict.json().error,'idempotency_conflict');
  const enable=await f.call('PATCH',path,{enabled:true,expectedVersion:'2',reason:'Enable the location after reviewed cash acceptance'});assert.equal(enable.statusCode,200);assert.equal(enable.json().site.version,'3');
  const stale=await f.call('PATCH',path,pause);assert.equal(stale.statusCode,409);assert.equal(stale.json().error,'version_conflict');
  const oldReplay=await f.call('PATCH',path,pause,'admin',key);assert.equal(oldReplay.statusCode,200);assert.equal(oldReplay.json().site.enabled,false);assert.equal(oldReplay.json().site.version,'2');
  assert.deepEqual((await f.pool.query('SELECT enabled,status_version::text AS version FROM sales_locations WHERE id=$1',[f.site])).rows[0],{enabled:true,version:'3'});
  const unchanged=await f.call('PATCH',path,{enabled:true,expectedVersion:'3',reason:'Confirmed this existing enabled sales status'});assert.equal(unchanged.statusCode,200);assert.equal(unchanged.json().changed,false);assert.equal(unchanged.json().site.version,'3');
  const events=(await f.pool.query("SELECT target_id,reason,details FROM commerce_audit WHERE actor_id=$1 AND action='site.status' ORDER BY created_at",[f.admin])).rows;
  assert.equal(events.length,3);assert.equal(events[0].target_id,f.site);assert.equal(events[0].reason,pause.reason);assert.equal(events[0].details.requestId,key);assert.equal(events[0].details.before.enabled,true);assert.equal(events[0].details.result.site.version,'2');assert.equal(events[2].details.result.changed,false);
  await f.pool.query('UPDATE sales_locations SET enabled=false,status_version=1 WHERE id=$1',[f.site]);assert.equal((await f.pool.query('SELECT status_version::text AS version FROM sales_locations WHERE id=$1',[f.site])).rows[0].version,'4');
 }finally{await f.cleanup();}
});
test('pausing a sales location blocks new cash sales but preserves paid receipt retry, invoices, stock and allowance recovery',{skip:!url},async()=>{
 const f=await setup();
 try{
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:2,reason:'Two cash test sales for location status'})).statusCode,201);
  const first=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
  const second=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer2')).json().pairing;
  const product=(await f.call('GET','/v1/bundles')).json().products.find(product=>product.id==='mini');
  const key=randomUUID(),body={siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:first.code,payment:{method:'cash',confirmed:true,amountMinor:product.price_minor,currency:product.currency}};
  const sold=await f.call('POST','/v1/staff/sales',body,'agent',key);assert.equal(sold.statusCode,201);const sale=sold.json();assert.ok(sale.invoice.id);
  assert.equal((await f.call('PATCH',`/v1/admin/sites/${f.site}`,{enabled:false,expectedVersion:'1',reason:'Pause new sales while keeping existing customer access'})).statusCode,200);
  const blocked=await f.call('POST','/v1/staff/sales',{...body,pairingCode:second.code},'agent');assert.equal(blocked.statusCode,409);assert.equal(blocked.json().error,'cash_sale_site_unavailable');
  const retry=await f.call('POST','/v1/staff/sales',body,'agent',key);assert.equal(retry.statusCode,200);assert.equal(retry.json().replayed,true);assert.equal(retry.json().sale.id,sale.sale.id);assert.equal(retry.json().invoice.id,sale.invoice.id);
  assert.equal((await f.call('GET','/v1/staff/sites',undefined,'agent')).json().sites.some(site=>site.id===f.site),false);
  const history=(await f.call('GET','/v1/staff/sales',undefined,'agent')).json().sales;assert.equal(history.length,1);assert.equal(history[0].id,sale.sale.id);
  assert.equal((await f.call('GET','/v1/staff/inventory',undefined,'agent')).json().inventory.find(row=>row.bundleId==='mini').quantity,1);
  const receipt=await f.call('GET',`/v1/staff/sales/${sale.sale.id}/receipt`,undefined,'agent');assert.equal(receipt.statusCode,200);
  assert.equal((await f.call('GET',`/v1/staff/invoices/${sale.invoice.id}/pdf`,undefined,'agent')).statusCode,200);
  const privateReceipt=await f.call('GET',`/v1/receipt-pairings/${first.id}`,undefined,'customer');assert.equal(privateReceipt.statusCode,200);
  const redemption=await f.call('POST','/v1/vouchers/redeem',{code:privateReceipt.json().receipt.voucher.code},'customer');assert.equal(redemption.statusCode,200);
  assert.equal((await f.call('GET','/v1/access',undefined,'customer')).json().entitlements[0].id,redemption.json().entitlementId);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM agent_sales WHERE site_id=$1',[f.site])).rows[0].n,1);
  assert.equal((await f.call('GET','/v1/capabilities')).json().staffSales,true);
 }finally{await f.cleanup();}
});
test('a new cash sale waits for a concurrent location pause and cannot sell using its earlier enabled snapshot',{skip:!url,timeout:15000},async()=>{
 const f=await setup(),blocker=await f.pool.connect();let pending;
 try{
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:1,reason:'Race between cash sale and sales location pause'})).statusCode,201);
  const pair=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
  const product=(await f.call('GET','/v1/bundles')).json().products.find(product=>product.id==='mini');
  await blocker.query('BEGIN');await blocker.query('UPDATE sales_locations SET enabled=false WHERE id=$1',[f.site]);const pid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  pending=f.call('POST','/v1/staff/sales',{siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:pair.code,payment:{method:'cash',confirmed:true,amountMinor:product.price_minor,currency:product.currency}},'agent').then(response=>response);
  let observed=false;const deadline=Date.now()+5000;
  while(Date.now()<deadline){const waiting=await f.pool.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))',[pid]);if(waiting.rows[0].n>0){observed=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(observed,true,'new sale must wait on the sales location status lock');await blocker.query('COMMIT');
  const response=await pending;pending=null;assert.equal(response.statusCode,409);assert.equal(response.json().error,'cash_sale_site_unavailable');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM agent_sales WHERE site_id=$1',[f.site])).rows[0].n,0);assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1',[f.agent])).rows[0].quantity,1);
 }finally{await blocker.query('ROLLBACK');blocker.release();if(pending)await Promise.allSettled([pending]);await f.cleanup();}
});
test('withdrawing a bundle blocks a concurrent cash sale and preserves paid receipt recovery', {skip:!url,timeout:15000}, async()=>{
 const f=await setup(), blocker=await f.pool.connect();
 const bundleId='mini', purchaseKey=randomUUID();
 let pending;
 try {
  const allocation=await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId,quantity:2,reason:'Concurrent cash purchase and bundle withdrawal'});
  assert.equal(allocation.statusCode,201);
  const pairing=async customer=>(await f.call('POST','/v1/receipt-pairings',{siteId:f.site,bundleId},customer)).json().pairing;
  const first=await pairing('customer'), second=await pairing('customer2');
  const sale=code=>({siteId:f.site,bundleId,delivery:'receipt',pairingCode:code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}});
  const sold=await f.call('POST','/v1/staff/sales',sale(first.code),'agent',purchaseKey);
  assert.equal(sold.statusCode,201);

  await blocker.query('BEGIN');
  await blocker.query('UPDATE bundle_versions SET published=false WHERE id=$1',[bundleId]);
  const {pid}= (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0];
  pending=f.call('POST','/v1/staff/sales',sale(second.code),'agent').then(response=>response);
  const deadline=Date.now()+5000;
  let waiting=false;
  while(!waiting && Date.now()<deadline) {
   waiting=(await f.pool.query('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))) AS blocked',[pid])).rows[0].blocked;
   if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(waiting,true,'sale must wait for the bundle publication decision');
  await blocker.query('COMMIT');
  const blocked=await pending;
  assert.equal(blocked.statusCode,409);
  assert.equal(blocked.json().error,'bundle_unavailable');
  const replay=await f.call('POST','/v1/staff/sales',sale(first.code),'agent',purchaseKey);
  assert.equal(replay.statusCode,200);
  assert.deepEqual(replay.json().invoice,sold.json().invoice);
  assert.equal(replay.json().sale.id,sold.json().sale.id);
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,bundleId])).rows[0].quantity,1);
  assert.equal((await f.pool.query('SELECT sale_id FROM receipt_pairings WHERE id=$1',[second.id])).rows[0].sale_id,null);
 } finally {
  await blocker.query('ROLLBACK');
  blocker.release();
  if(pending)await Promise.allSettled([pending]);
  await f.pool.query('UPDATE bundle_versions SET published=true WHERE id=$1',[bundleId]);
  await f.cleanup();
 }
});

test('administrators can onboard agents and allocate scoped stock while commerce stays closed',{skip:!url},async()=>{
 const f=await setup({env:{PAMOFI_COMMERCE_ENABLED:'false',PAMOFI_PAYMENTS_ENABLED:'false',VOUCHER_DELIVERY_KEYS_JSON:''}}),bundleId=`setup-${randomUUID().slice(0,8)}`;
 try{
  const capabilities=(await f.app.inject({url:'/v1/capabilities'})).json();
  for(const capability of ['staffSales','vouchers','receiptPairing','paymentCheckout'])assert.equal(capabilities[capability],false);
  assert.equal((await f.call('GET','/v1/staff/sites')).statusCode,200);
  assert.equal((await f.call('GET','/v1/staff/inventory')).statusCode,200);
  assert.equal((await f.call('GET','/v1/admin/bundles')).statusCode,200);
  assert.equal((await f.app.inject({url:'/v1/admin/bundles'})).statusCode,401);
  assert.equal((await f.call('GET','/v1/admin/bundles',undefined,'pending')).statusCode,403);
  assert.equal((await f.call('GET','/v1/admin/bundles',undefined,'agent')).statusCode,403);
  assert.equal((await f.call('GET','/v1/staff/inventory',undefined,'support')).statusCode,200);
  assert.equal((await f.call('GET','/v1/staff/sales',undefined,'agent')).statusCode,200);
  // Agents work at any enabled physical site, not only their identity assignment.
  {const ids=(await f.call('GET','/v1/staff/sites',undefined,'agent')).json().sites.map(s=>s.id);assert.ok(ids.includes(f.site)&&ids.includes(f.otherSite),ids.join());}
  await f.pool.query('UPDATE sales_locations SET enabled=false WHERE id=$1',[f.otherSite]);
  assert.equal((await f.call('GET','/v1/staff/sites')).json().sites.find(s=>s.id===f.otherSite).enabled,false);
  assert.equal((await f.call('GET','/v1/staff/sites',undefined,'other')).json().sites.some(s=>s.id===f.otherSite),false);
  f.staff.admin.mfaVerified=false;
  assert.equal((await f.call('GET','/v1/admin/bundles')).statusCode,503);
  f.staff.admin.mfaVerified=true;
  const draft={id:bundleId,priceMinor:150,currency:'USD',byteLimit:'3000000000',validitySeconds:86400,published:false,reason:'Reviewed draft for isolated setup test'};
  assert.equal((await f.app.inject({method:'POST',url:'/v1/admin/bundles',headers:{origin:'https://foreign.example',cookie:'staff=admin'},payload:draft})).statusCode,403);
  assert.equal((await f.call('POST','/v1/admin/bundles',draft,'agent')).statusCode,403);
  const created=await f.call('POST','/v1/admin/bundles',draft);assert.equal(created.statusCode,201);assert.equal(created.json().product.published,false);
  assert.equal((await f.app.inject({url:'/v1/bundles'})).json().products.some(item=>item.id===bundleId),false);
  assert.equal((await f.call('PATCH',`/v1/admin/bundles/${bundleId}`,{published:true,reason:'Reviewed publication for setup test'})).statusCode,200);
  assert.equal((await f.app.inject({url:'/v1/bundles'})).json().products.some(item=>item.id===bundleId),true);
  assert.equal(capabilities.inventoryAllocation,true);
  const allocation={agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:1,reason:'Prepare approved agent before launch'},key=randomUUID();
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',allocation,'missing')).statusCode,401);
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',allocation,'pending')).statusCode,403);
  for(const who of ['agent','support'])assert.equal((await f.call('POST','/v1/admin/inventory/allocations',allocation,who)).statusCode,403);
  assert.equal((await f.app.inject({method:'POST',url:'/v1/admin/inventory/allocations',headers:{origin:'https://foreign.example',cookie:'staff=admin','idempotency-key':key},payload:allocation})).statusCode,403);
  f.staff.admin.mfaVerified=false;assert.equal((await f.call('POST','/v1/admin/inventory/allocations',allocation)).statusCode,503);f.staff.admin.mfaVerified=true;
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',allocation,'admin',key)).statusCode,201);
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',allocation,'admin',key)).json().replayed,true);
  // Stock belongs to the agent: a site sent by an older client is accepted and ignored.
  {const any=await f.call('POST','/v1/admin/inventory/allocations',{...allocation,siteId:f.otherSite});assert.equal(any.statusCode,201,any.body);assert.equal((await f.pool.query('SELECT site_id FROM inventory_allocations WHERE id=$1',[any.json().allocationId])).rows[0].site_id,null);}
  assert.equal((await f.call('GET','/v1/staff/inventory',undefined,'agent')).json().inventory.find(i=>i.bundleId==='mini').quantity,2);
  assert.equal((await f.call('GET','/v1/staff/inventory',undefined,'other')).json().inventory.length,0);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM issued_vouchers v JOIN agent_sales s ON s.id=v.sale_id WHERE s.site_id=$1',[f.site])).rows[0].n,0);
  assert.equal((await f.call('POST','/v1/staff/sales',{},'agent')).statusCode,404);
  assert.equal((await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).statusCode,404);
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:'ABCD-EFGH-JKLM-2345'},'customer')).statusCode,404);
  const after=(await f.app.inject({url:'/v1/capabilities'})).json();assert.equal(after.staffSales,false);assert.equal(after.vouchers,false);
 }finally{await f.pool.query('DELETE FROM bundle_versions WHERE id=$1',[bundleId]);await f.cleanup();}
});
test('guarded publication validates prerequisites and records only a committed withdrawal',{skip:!url},async()=>{
 const f=await setup({env:{PAMOFI_COMMERCE_ENABLED:'false'}}),prefix=`guard-${randomUUID().slice(0,8)}`,target=`${prefix}-old`,first=`${prefix}-a`,second=`${prefix}-b`,ids=[target,first,second];
 const reason='Reviewed isolated guarded catalogue withdrawal';
 try{
  await f.pool.query("INSERT INTO bundle_versions(id,price_minor,currency,byte_limit,validity_seconds,published) SELECT id,100,'USD',1000000000,86400,true FROM unnest($1::text[]) AS id",[ids]);
  assert.equal((await f.call('GET','/v1/admin/bundles')).json().publicationGuardVersion,1);
  const path=`/v1/admin/bundles/${target}`;
  for(const requiredPublishedBundleIds of [null,[],[first,first],[target],['INVALID'],Array.from({length:21},(_,index)=>`${prefix}-extra-${index}`)]){
   const response=await f.call('PATCH',path,{published:false,reason,requiredPublishedBundleIds});
   assert.equal(response.statusCode,400);assert.equal(response.json().error,'invalid_publication_guard');
  }
  assert.equal((await f.call('PATCH',path,{published:true,reason,requiredPublishedBundleIds:[first]})).statusCode,400);
  assert.equal((await f.call('PATCH',path,{published:false,reason,requiredPublishedBundleIds:[first]},'agent')).statusCode,403);
  const foreign=await f.app.inject({method:'PATCH',url:path,headers:{origin:'https://foreign.example',cookie:'staff=admin'},payload:{published:false,reason,requiredPublishedBundleIds:[first]}});assert.equal(foreign.statusCode,403);
  await f.pool.query('UPDATE bundle_versions SET published=false WHERE id=$1',[second]);
  for(const requiredPublishedBundleIds of [[first,second],[`${prefix}-missing`]]){
   const response=await f.call('PATCH',path,{published:false,reason,requiredPublishedBundleIds});
   assert.equal(response.statusCode,409);assert.equal(response.json().error,'required_bundles_not_published');
  }
  assert.equal((await f.pool.query('SELECT published FROM bundle_versions WHERE id=$1',[target])).rows[0].published,true);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM commerce_audit WHERE actor_id=$1 AND action='bundle.publish'",[f.admin])).rows[0].n,0);
  await f.pool.query('UPDATE bundle_versions SET published=true WHERE id=$1',[second]);
  const response=await f.call('PATCH',path,{published:false,reason,requiredPublishedBundleIds:[second,first]});assert.equal(response.statusCode,200);
  assert.equal((await f.pool.query('SELECT published FROM bundle_versions WHERE id=$1',[target])).rows[0].published,false);
  const audit=(await f.pool.query("SELECT details FROM commerce_audit WHERE actor_id=$1 AND action='bundle.publish'",[f.admin])).rows;
  assert.equal(audit.length,1);assert.deepEqual(audit[0].details,{bundleId:target,published:false,requiredPublishedBundleIds:[first,second]});
 }finally{await f.pool.query('DELETE FROM bundle_versions WHERE id=ANY($1::text[])',[ids]);await f.cleanup();}
});
test('guarded withdrawal waits for a replacement transaction and rejects its committed unpublication',{skip:!url,timeout:15000},async()=>{
 const f=await setup({env:{PAMOFI_COMMERCE_ENABLED:'false'}}),prefix=`race-${randomUUID().slice(0,8)}`,target=`${prefix}-old`,replacement=`${prefix}-replacement`,ids=[target,replacement],blocker=await f.pool.connect();
 let pending;
 try{
  await f.pool.query("INSERT INTO bundle_versions(id,price_minor,currency,byte_limit,validity_seconds,published) SELECT id,100,'USD',1000000000,86400,true FROM unnest($1::text[]) AS id",[ids]);
  const before=(await f.call('GET','/v1/admin/bundles')).json();assert.equal(before.products.find(product=>product.id===replacement).published,true);
  await blocker.query('BEGIN');await blocker.query('UPDATE bundle_versions SET published=false WHERE id=$1',[replacement]);
  const blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  pending=f.call('PATCH',`/v1/admin/bundles/${target}`,{published:false,reason:'Stale frontend snapshot must not retire its older offer',requiredPublishedBundleIds:[replacement]}).then(response=>response);
  let observed=false;const deadline=Date.now()+5000;
  while(Date.now()<deadline){
   const waiting=await f.pool.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))',[blockerPid]);
   if(waiting.rows[0].n>0){observed=true;break;}
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(observed,true,'the guarded PATCH must wait on the replacement row lock');
  await blocker.query('COMMIT');
  const response=await pending;pending=null;
  assert.equal(response.statusCode,409);assert.equal(response.json().error,'required_bundles_not_published');
  assert.equal((await f.pool.query('SELECT published FROM bundle_versions WHERE id=$1',[target])).rows[0].published,true);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM commerce_audit WHERE actor_id=$1 AND action='bundle.publish'",[f.admin])).rows[0].n,0);
 }finally{
  await blocker.query('ROLLBACK');blocker.release();if(pending)await Promise.allSettled([pending]);
  await f.pool.query('DELETE FROM bundle_versions WHERE id=ANY($1::text[])',[ids]);await f.cleanup();
 }
});
test('reciprocal guarded withdrawals serialize without deadlock and retain one published offer',{skip:!url,timeout:15000},async()=>{
 const f=await setup({env:{PAMOFI_COMMERCE_ENABLED:'false'}}),prefix=`pair-${randomUUID().slice(0,8)}`,first=`${prefix}-a`,second=`${prefix}-b`,ids=[first,second];
 try{
  await f.pool.query("INSERT INTO bundle_versions(id,price_minor,currency,byte_limit,validity_seconds,published) SELECT id,100,'USD',1000000000,86400,true FROM unnest($1::text[]) AS id",[ids]);
  const responses=await Promise.all([
   f.call('PATCH',`/v1/admin/bundles/${first}`,{published:false,reason:'Concurrent guarded first offer withdrawal',requiredPublishedBundleIds:[second]}),
   f.call('PATCH',`/v1/admin/bundles/${second}`,{published:false,reason:'Concurrent guarded second offer withdrawal',requiredPublishedBundleIds:[first]}),
  ]);
  assert.deepEqual(responses.map(response=>response.statusCode).sort(),[200,409]);
  assert.equal(responses.find(response=>response.statusCode===409).json().error,'required_bundles_not_published');
  const states=(await f.pool.query('SELECT published FROM bundle_versions WHERE id=ANY($1::text[])',[ids])).rows;
  assert.equal(states.filter(row=>row.published).length,1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM commerce_audit WHERE actor_id=$1 AND action='bundle.publish'",[f.admin])).rows[0].n,1);
 }finally{await f.pool.query('DELETE FROM bundle_versions WHERE id=ANY($1::text[])',[ids]);await f.cleanup();}
});
test('operator-configured cash currency is enforced through sale and redemption',{skip:!url},async()=>{
 const f=await setup({env:{PAMOFI_CASH_CURRENCIES:JSON.stringify(['USD','ZWG'])}}),bundleId=`cash-${randomUUID().slice(0,8)}`;
 try{
  assert.deepEqual((await f.call('GET','/v1/admin/bundles')).json().currencies,['USD','ZWG']);
  assert.equal((await f.call('POST','/v1/staff/cash-shifts',{siteId:f.site,currency:'ZWG',openingMinor:0},'agent')).statusCode,201);
  const product={id:bundleId,priceMinor:250,currency:'ZWG',byteLimit:'1000000',validitySeconds:86400,published:true,reason:'Configured currency integration test'};
  assert.equal((await f.call('POST','/v1/admin/bundles',{...product,currency:'EUR'})).statusCode,400);
  assert.equal((await f.call('POST','/v1/admin/bundles',{...product,currency:'zwg'})).statusCode,400);
  assert.equal((await f.call('POST','/v1/admin/bundles',product)).statusCode,201);
  const allocation={agentId:f.agent,siteId:f.site,bundleId,quantity:1,reason:'Configured cash currency test stock'};
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',allocation)).statusCode,201);
  const pair=(await f.call('POST','/v1/receipt-pairings',{bundleId,siteId:f.site},'customer')).json().pairing;
  const sale={siteId:f.site,bundleId,delivery:'receipt',pairingCode:pair.code,payment:{method:'cash',confirmed:true,amountMinor:250,currency:'ZWG'}};
  assert.equal((await f.call('POST','/v1/staff/sales',{...sale,payment:{...sale.payment,currency:'USD'}},'agent')).statusCode,409);
  const sold=await f.call('POST','/v1/staff/sales',sale,'agent');assert.equal(sold.statusCode,201);assert.equal(sold.json().sale.currency,'ZWG');
  const receipt=(await f.call('GET',`/v1/receipt-pairings/${pair.id}`,undefined,'customer')).json().receipt;
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer')).statusCode,200);
 } finally {
  await f.cleanup();
  const pool=new pg.Pool({connectionString:url});try{await pool.query('DELETE FROM bundle_versions WHERE id=$1',[bundleId]);}finally{await pool.end();}
 }
});
test('invalid cash currency configuration fails closed for new bundles',{skip:!url},async()=>{
 const f=await setup({shifts:false,env:{PAMOFI_CASH_CURRENCIES:JSON.stringify(['USD','JPY'])}});
 try{
  assert.deepEqual((await f.call('GET','/v1/admin/bundles')).json().currencies,[]);
  const draft={id:`bad-${randomUUID().slice(0,8)}`,priceMinor:100,currency:'USD',byteLimit:'1000000',validitySeconds:86400,published:false,reason:'Malformed currency configuration test'};
  assert.equal((await f.call('POST','/v1/admin/bundles',draft)).statusCode,400);
 }finally{await f.cleanup();}
});
test('allocation replay survives target changes and new rejected allocations do not change inventory',{skip:!url},async()=>{
 const f=await setup();try{
  const body={agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:2,reason:'Stock for an isolated replay test'},key=randomUUID();
  const original=await f.call('POST','/v1/admin/inventory/allocations',body,'admin',key);assert.equal(original.statusCode,201);
  f.staff.agent.status='disabled';f.staff.agent.siteIds=[];
  const replay=await f.call('POST','/v1/admin/inventory/allocations',body,'admin',key);
  assert.equal(replay.statusCode,200);assert.equal(replay.json().allocationId,original.json().allocationId);assert.equal(replay.json().replayed,true);
  const newRequest=await f.call('POST','/v1/admin/inventory/allocations',body);
  assert.equal(newRequest.statusCode,409);assert.equal(newRequest.json().error,'allocation_agent_not_eligible');
  const conflict=await f.call('POST','/v1/admin/inventory/allocations',{...body,quantity:3},'admin',key);
  assert.equal(conflict.statusCode,409);assert.equal(conflict.json().error,'idempotency_conflict');
  f.staff.agent.status='approved';f.staff.agent.siteIds=[f.site];
  const unavailable=await f.call('POST','/v1/admin/inventory/allocations',{...body,bundleId:'not-published-for-test'});
  assert.equal(unavailable.statusCode,409);assert.equal(unavailable.json().error,'site_or_bundle_unavailable');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM inventory_allocations WHERE actor_id=$1',[f.admin])).rows[0].n,1);
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,'mini'])).rows[0].quantity,2);
 }finally{await f.cleanup();}
});
test('allocation identity outages never claim ineligibility and committed retries bypass target lookups',{skip:!url},async()=>{
 const f=await setup();try{
  const body={agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:2,reason:'Stock for isolated identity fault testing'},committedKey=randomUUID(),pendingKey=randomUUID();
  const committed=await f.call('POST','/v1/admin/inventory/allocations',body,'admin',committedKey);assert.equal(committed.statusCode,201);
  const validTarget={...f.staff.agent,status:'approved'};
  const failures=[
   ...[401,403,503].map(status=>({status,body:{error:'identity_unavailable'}})),
   {status:200,body:{}},
   {status:200,body:{...validTarget,staffId:f.otherAgent}},
   {status:200,body:{...validTarget,siteIds:['invalid-site']}},
   {status:200,body:{...validTarget,status:'unknown'}},
   {status:200,body:{...validTarget,status:['approved']}},
   {status:200,body:{...validTarget,role:['agent']}},
   {status:200,body:{...validTarget,version:null}},
  ];
  for(const failure of failures){
   f.targetIdentity.response=failure;
   const rejected=await f.call('POST','/v1/admin/inventory/allocations',body,'admin',pendingKey);
   assert.equal(rejected.statusCode,503);assert.equal(rejected.json().error,'unavailable');
   const requests=f.targetIdentity.requests,replay=await f.call('POST','/v1/admin/inventory/allocations',body,'admin',committedKey);
   assert.equal(replay.statusCode,200);assert.equal(replay.json().allocationId,committed.json().allocationId);assert.equal(replay.json().replayed,true);assert.equal(f.targetIdentity.requests,requests);
  }
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM inventory_allocations WHERE actor_id=$1',[f.admin])).rows[0].n,1);
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,'mini'])).rows[0].quantity,2);
  f.targetIdentity.response=null;
  const recovered=await f.call('POST','/v1/admin/inventory/allocations',body,'admin',pendingKey);assert.equal(recovered.statusCode,201);
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',body,'admin',pendingKey)).json().allocationId,recovered.json().allocationId);
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,'mini'])).rows[0].quantity,4);
 }finally{await f.cleanup();}
});
test('saved order lookup is exact, owner-scoped and read-only while checkout and its bundle are unavailable',{skip:!url},async()=>{
 const f=await setup({env:{PAMOFI_PAYMENTS_ENABLED:'false',PAMOFI_COMMERCE_ENABLED:'false'}}),bundleId=`lookup-${randomUUID().slice(0,8)}`;
 try{
  const draft={id:bundleId,priceMinor:150,currency:'USD',byteLimit:'3000000000',validitySeconds:86400,published:false,reason:'Unpublished historical quote lookup test'};
  assert.equal((await f.call('POST','/v1/admin/bundles',draft)).statusCode,201);
  const firstKey=randomUUID(),secondKey=randomUUID(),firstId=randomUUID(),secondId=randomUUID(),otherId=randomUUID();
  for(const [id,owner,key]of[[firstId,f.customer,firstKey],[secondId,f.customer,secondKey],[otherId,f.otherCustomer,firstKey]]){
   await f.pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode) SELECT $1,$2,$3,id,price_minor,currency,byte_limit,validity_seconds,'awaiting_payment',now()-interval '1 minute','checkout' FROM bundle_versions WHERE id=$4",[id,owner,key,bundleId]);
  }
  assert.equal((await f.app.inject({url:'/v1/capabilities'})).json().paymentCheckout,false);
  assert.equal((await f.app.inject({url:'/v1/bundles'})).json().products.some(product=>product.id===bundleId),false);
  const owned=await f.call('GET',`/v1/orders?requestKey=${firstKey}`,undefined,'customer');
  assert.equal(owned.statusCode,200);assert.equal(owned.headers['cache-control'],'no-store');
  assert.equal(owned.json().customerId,f.customer);assert.equal(owned.json().lookupKey,firstKey);assert.deepEqual(owned.json().orders.map(order=>order.id),[firstId]);assert.equal(owned.json().orders[0].bundle_id,bundleId);
  const other=await f.call('GET',`/v1/orders?requestKey=${firstKey}`,undefined,'customer2');
  assert.equal(other.json().customerId,f.otherCustomer);assert.equal(other.json().lookupKey,firstKey);assert.deepEqual(other.json().orders.map(order=>order.id),[otherId]);
  const excluded=await f.call('GET',`/v1/orders?requestKey=${secondKey}`,undefined,'customer2');
  assert.deepEqual(excluded.json(),{customerId:f.otherCustomer,lookupKey:secondKey,orders:[]});
  for(const key of[randomUUID(),'a'.repeat(16),'z'.repeat(128)]){
   const missing=await f.call('GET',`/v1/orders?requestKey=${key}`,undefined,'customer');
   assert.equal(missing.statusCode,200);assert.deepEqual(missing.json(),{customerId:f.customer,lookupKey:key,orders:[]});
  }
  assert.equal((await f.app.inject({url:`/v1/orders?requestKey=${firstKey}`})).statusCode,401);
  for(const key of['','short','a'.repeat(15),'a'.repeat(129),'a'.repeat(16)+'!'])assert.equal((await f.call('GET',`/v1/orders?requestKey=${encodeURIComponent(key)}`,undefined,'customer')).statusCode,400);
  assert.equal((await f.call('GET',`/v1/orders?requestKey=${firstKey}&requestKey=${secondKey}`,undefined,'customer')).statusCode,400);
  const legacy=(await f.call('GET','/v1/orders',undefined,'customer')).json();
  assert.equal(legacy.customerId,f.customer);assert.equal(Object.hasOwn(legacy,'lookupKey'),false);assert.deepEqual(legacy.orders.map(order=>order.id).sort(),[firstId,secondId].sort());
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM purchase_orders WHERE customer_id=ANY($1::uuid[])',[[f.customer,f.otherCustomer]])).rows[0].n,3);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM provider_payment_attempts WHERE customer_id=ANY($1::uuid[])',[[f.customer,f.otherCustomer]])).rows[0].n,0);
 }finally{
  await cleanupInvoiceEvidence(f.pool,{customerIds:[f.customer,f.otherCustomer]});await f.pool.query('DELETE FROM purchase_orders WHERE customer_id=ANY($1::uuid[])',[[f.customer,f.otherCustomer]]);
  await f.pool.query('DELETE FROM bundle_versions WHERE id=$1',[bundleId]);await f.cleanup();
 }
});
test('approved roles and site scopes protect inventory, immutable sales and private receipt redemption',{skip:!url},async()=>{
 const f=await setup();try{
  assert.equal((await f.app.inject({url:'/v1/staff/inventory'})).statusCode,401);
  assert.equal((await f.call('GET','/v1/staff/inventory',undefined,'pending')).statusCode,403);
  const allocation={agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:2,reason:'Initial synthetic agent stock'};
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',allocation,'agent')).statusCode,403);
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',{...allocation,agentId:f.support})).statusCode,409);
  const allocationKey=randomUUID(),allocations=await Promise.all(Array.from({length:5},()=>f.call('POST','/v1/admin/inventory/allocations',allocation,'admin',allocationKey)));
  assert.ok(allocations.every(r=>[200,201].includes(r.statusCode)));assert.equal(new Set(allocations.map(r=>r.json().allocationId)).size,1);
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',{...allocation,quantity:3},'admin',allocationKey)).statusCode,409);
  const stock=(await f.call('GET','/v1/staff/inventory',undefined,'agent')).json().inventory;assert.equal(stock[0].quantity,2);
  assert.deepEqual((await f.call('GET','/v1/staff/inventory',undefined,'other')).json().inventory,[]);
  const pairingKey=randomUUID(),paired=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer',pairingKey)).json();
  assert.equal((await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer',pairingKey)).json().pairing.code,paired.pairing.code);
  assert.equal((await f.call('GET',`/v1/receipt-pairings/${paired.pairing.id}`,undefined,'customer2')).statusCode,404);
  const payload={siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:paired.pairing.code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}};
  {const elsewhere=await f.call('POST','/v1/staff/sales',{...payload,siteId:f.otherSite},'agent');assert.equal(elsewhere.statusCode,409,elsewhere.body);assert.notEqual(elsewhere.json().error,'site_forbidden');}
  assert.equal((await f.call('POST','/v1/staff/sales',payload,'support')).statusCode,403);
  assert.equal((await f.app.inject({method:'POST',url:'/v1/staff/sales',headers:{cookie:'staff=agent',origin:'https://foreign.example','idempotency-key':randomUUID()},payload})).statusCode,403);
  const key=randomUUID(),sales=await Promise.all(Array.from({length:6},()=>f.call('POST','/v1/staff/sales',payload,'agent',key)));
  assert.ok(sales.every(r=>[200,201].includes(r.statusCode)));const sale=sales[0].json().sale;assert.equal(new Set(sales.map(r=>r.json().sale.id)).size,1);
  assert.equal(sale.priceMinor,50);assert.equal(sale.commissionMinor,5);assert.equal(sale.commissionBps,1000);assert.equal(sale.siteName,'Test site one');assert.equal(sale.simulation,true);
  assert.deepEqual({...sale.payment,confirmedAt:null},{method:'cash',evidence:'agent_attestation',receivedMinor:50,currency:'USD',confirmedAt:null,confirmedBy:f.agent});assert.ok(sale.payment.confirmedAt);
  assert.equal((await f.call('GET','/v1/staff/inventory',undefined,'agent')).json().inventory[0].quantity,1);
  assert.equal((await f.call('POST','/v1/staff/sales',payload,'agent')).statusCode,409);
  assert.equal((await f.call('GET',`/v1/staff/sales/${sale.id}/receipt`,undefined,'other')).statusCode,404);
  assert.equal((await f.call('GET',`/v1/staff/sales/${sale.id}/receipt`,undefined,'support')).statusCode,403);
  const privateReceipt=await f.call('GET',`/v1/receipt-pairings/${paired.pairing.id}`,undefined,'customer');assert.equal(privateReceipt.json().status,'ready');assert.equal(privateReceipt.headers['cache-control'],'no-store');const code=privateReceipt.json().receipt.voucher.code;
  assert.ok(!sales[0].body.includes(code));assert.equal((await f.call('GET',`/v1/staff/sales/${sale.id}/receipt`,undefined,'agent')).json().receipt.voucher.code,code);
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code},'customer2')).statusCode,409);
  const redeemed=await Promise.all(Array.from({length:6},()=>f.call('POST','/v1/vouchers/redeem',{code},'customer')));assert.ok(redeemed.every(r=>r.statusCode===200));assert.equal(new Set(redeemed.map(r=>r.json().entitlementId)).size,1);
  const e=(await f.pool.query('SELECT * FROM purchase_entitlements WHERE customer_id=$1',[f.customer])).rows;assert.equal(e.length,1);assert.equal(e[0].activated_at,null);assert.equal(e[0].byte_limit,'2000000000');
  const saved=(await f.pool.query('SELECT key_id,code_cipher FROM issued_vouchers WHERE sale_id=$1',[sale.id])).rows[0];assert.equal(saved.key_id,'v1');assert.ok(!saved.code_cipher.toString().includes(code.replaceAll('-','')));
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM commerce_audit WHERE actor_id=$1 AND action=\'inventory.allocate\'',[f.admin])).rows[0].n,1);
  const token=await new SignJWT({scope:'delivery:read'}).setProtectedHeader({alg:'HS256'}).setIssuer('notification').setSubject('notification').setAudience('prepaid-access').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(deliverySecret));
  assert.equal((await f.app.inject({url:`/internal/v1/deliveries/${sale.id}`})).statusCode,401);
  assert.equal((await f.app.inject({url:`/internal/v1/deliveries/${sale.id}`,headers:{authorization:`Bearer ${token}`}})).json().channel,'none');
 }finally{await f.cleanup();}
});
test('mock hosted checkout verifies ownership, quote mode and idempotency before issuing one entitlement',{skip:!url},async()=>{
 const f=await setup();try{
  const capabilities=(await f.app.inject({url:'/v1/capabilities'})).json();assert.equal(capabilities.paymentMode,'mock');assert.equal(capabilities.paymentCheckout,true);assert.equal(capabilities.deliverySms,false);
  const methods=(await f.app.inject({url:`/v1/payments/methods?siteId=${f.site}&bundleId=flex`})).json();assert.equal(methods.methods[0].code,'MOCKPAY');
  const order=(await f.call('POST','/v1/orders',{bundleId:'flex',mode:'checkout'},'customer')).json().order;
  assert.equal((await f.call('POST',`/v1/orders/${order.id}/demo-confirm`,undefined,'customer')).statusCode,409);
  assert.equal((await f.call('POST',`/v1/orders/${order.id}/checkout`,{siteId:f.site,methodCode:'MOCKPAY'},'customer2')).statusCode,404);
  assert.equal((await f.call('POST',`/v1/orders/${order.id}/checkout`,{siteId:f.site,methodCode:'UNQUALIFIED'},'customer')).statusCode,409);
  const key=randomUUID(),starts=await Promise.all(Array.from({length:4},()=>f.call('POST',`/v1/orders/${order.id}/checkout`,{siteId:f.site,methodCode:'MOCKPAY'},'customer',key)));
  assert.ok(starts.every(r=>r.statusCode===200));assert.equal(new Set(starts.map(r=>r.json().attemptId)).size,1);assert.equal(starts[0].json().redirectUrl,null);assert.equal(starts[0].json().simulation,true);
  const paid=await Promise.all(Array.from({length:4},()=>f.call('POST',`/v1/orders/${order.id}/mock-payment`,{outcome:'success'},'customer')));assert.ok(paid.every(r=>r.statusCode===200&&r.json().state==='fulfilled'));
  const status=(await f.call('GET',`/v1/orders/${order.id}/status`,undefined,'customer')).json();assert.equal(status.order.status,'payment_confirmed');assert.ok(status.entitlementId);assert.equal(status.attempts.length,1);
  assert.equal((await f.call('GET',`/v1/orders/${order.id}/status`,undefined,'customer2')).statusCode,404);
  assert.equal(status.fulfillmentState,'fulfilled');assert.equal(status.entitlementRevokedAt,null);
  assert.equal((await f.call('POST',`/v1/orders/${order.id}/mock-payment`,{outcome:'reversed'},'customer')).json().state,'reversed');
  const reversed=(await f.call('GET',`/v1/orders/${order.id}/status`,undefined,'customer')).json();assert.equal(reversed.fulfillmentState,'reversed');assert.equal(reversed.entitlementId,null);assert.ok(reversed.entitlementRevokedAt);
  assert.equal((await f.call('POST',`/v1/orders/${order.id}/mock-payment`,{outcome:'success'},'customer')).statusCode,409);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM purchase_entitlements WHERE order_id=$1',[order.id])).rows[0].n,1);
 }finally{await f.cleanup();}
});
test('recorded cash issues one immutable private invoice and encrypted delivery intent under retries',{skip:!url},async()=>{
 const f=await setup();
 try{
  await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:1,reason:'Isolated invoice acceptance stock'});
  const pair=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
  const payload={siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:pair.code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'},invoiceDelivery:{channel:'email',recipient:'invoice@example.invalid'}},key=randomUUID();
  assert.equal((await f.call('POST','/v1/staff/sales',{...payload,invoiceDelivery:{channel:'email',recipient:'invalid'}},'agent')).statusCode,400);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM paid_invoices WHERE agent_id=$1',[f.agent])).rows[0].n,0);
  const responses=await Promise.all(Array.from({length:4},()=>f.call('POST','/v1/staff/sales',payload,'agent',key)));
  assert.ok(responses.every(response=>[200,201].includes(response.statusCode)));
  const {sale,invoice}=responses[0].json();assert.ok(invoice.id);assert.match(invoice.number,/^PFI-[0-9]+$/);assert.equal(new Set(responses.map(response=>response.json().invoice.id)).size,1);
  assert.equal((await f.call('POST','/v1/staff/sales',{...payload,invoiceDelivery:{channel:'email',recipient:'different@example.invalid'}},'agent',key)).statusCode,409);
  const rows=(await f.pool.query('SELECT * FROM paid_invoices WHERE sale_id=$1',[sale.id])).rows;assert.equal(rows.length,1);const saved=rows[0];
  assert.equal(saved.snapshot.totalMinor,50);assert.equal(saved.snapshot.line.byteLimit,'2000000000');assert.equal(saved.snapshot.operator.address,'1 Example Street');assert.equal(saved.snapshot.payment.evidence,'agent_attestation');
  assert.equal(JSON.stringify(saved.snapshot).includes('invoice@example.invalid'),false);
  const intent=(await f.pool.query('SELECT * FROM invoice_deliveries WHERE invoice_id=$1',[invoice.id])).rows[0];assert.equal(intent.channel,'email');assert.equal(intent.payload_cipher.toString().includes('invoice@example.invalid'),false);
  const events=(await f.pool.query("SELECT payload FROM event_outbox WHERE event_type='invoice.issued' AND aggregate_id=$1",[invoice.id])).rows;assert.deepEqual(events,[{payload:{invoiceId:invoice.id}}]);
  const customerPath=`/v1/customer/invoices/${invoice.id}`,staffPath=`/v1/staff/invoices/${invoice.id}`;
  assert.equal((await f.app.inject({url:customerPath})).statusCode,401);
  assert.equal((await f.call('GET',customerPath,undefined,'customer2')).statusCode,404);
  assert.equal((await f.call('GET',staffPath,undefined,'other')).statusCode,404);
  assert.equal((await f.call('GET',staffPath,undefined,'support')).statusCode,403);
  for(const who of ['admin','agent'])assert.equal((await f.call('GET',staffPath,undefined,who)).json().invoice.number,invoice.number);
  const owned=(await f.call('GET',`/v1/customer/invoices?saleId=${sale.id}`,undefined,'customer')).json();assert.equal(owned.invoices.length,1);assert.equal(owned.invoices[0].requestedChannel,'email');assert.equal(JSON.stringify(owned).includes('invoice@example.invalid'),false);
  assert.equal(owned.invoices[0].pairingId,pair.id);
  assert.deepEqual((await f.call('GET',`/v1/customer/invoices?saleId=${sale.id}`,undefined,'customer2')).json().invoices,[]);
  assert.equal((await f.call('GET',`/v1/staff/invoices?saleId=${sale.id}`,undefined,'agent')).json().invoices[0].pairingId,undefined);
  const receipt=(await f.call('GET',`/v1/receipt-pairings/${owned.invoices[0].pairingId}`,undefined,'customer')).json().receipt;
  assert.ok(receipt.voucher.code);
  assert.ok(!JSON.stringify(owned).includes(receipt.voucher.code));
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer')).statusCode,200);
  assert.equal((await f.call('GET',`/v1/customer/invoices?saleId=${sale.id}`,undefined,'customer')).json().invoices[0].pairingId,undefined);
  const pdf=await f.call('GET',`${customerPath}/pdf`,undefined,'customer');assert.equal(pdf.statusCode,200);assert.match(pdf.headers['content-type'],/^application\/pdf/);assert.equal(pdf.headers['cache-control'],'no-store');assert.equal(saved.pdf_bytes,null);assert.match(pdf.rawPayload.toString('ascii',0,8),/^%PDF-/);
  await assert.rejects(f.pool.query('UPDATE paid_invoices SET total_minor=1 WHERE id=$1',[invoice.id]),/immutable/);
  await f.pool.query('UPDATE sales_locations SET name=$2 WHERE id=$1',[f.site,'Renamed location after payment']);
  assert.deepEqual((await f.call('GET',`${staffPath}/pdf`,undefined,'admin')).rawPayload,pdf.rawPayload);
  // Reads are independent of the public selling gate, including the staff path.
  process.env.PAMOFI_COMMERCE_ENABLED='false';const paused=buildApp();
  try{assert.equal((await paused.inject({url:customerPath,headers:{cookie:'customer=main'}})).statusCode,200);assert.equal((await paused.inject({url:staffPath,headers:{cookie:'staff=agent'}})).statusCode,200);}finally{await paused.close();}
 }finally{await f.cleanup();}
});
test('SMS invoice token is invoice-only, encrypted, origin-checked and expiring',{skip:!url},async()=>{
 const f=await setup();
 try{
  await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:1,reason:'Isolated SMS invoice acceptance stock'});
  const pair=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
  const sold=await f.call('POST','/v1/staff/sales',{siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:pair.code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'},invoiceDelivery:{channel:'sms',recipient:'+263 771 000 000'}},'agent');assert.equal(sold.statusCode,201);
  const invoice=sold.json().invoice,path=`/internal/v1/invoices/${invoice.id}`;
  assert.equal((await f.app.inject({url:path})).statusCode,401);
  const tokenFor=scope=>new SignJWT({scope}).setProtectedHeader({alg:'HS256'}).setIssuer('notification').setSubject('notification').setAudience('prepaid-access').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(deliverySecret));
  assert.equal((await f.app.inject({url:path,headers:{authorization:`Bearer ${await tokenFor('delivery:read')}`}})).statusCode,403);
  const details=(await f.app.inject({url:path,headers:{authorization:`Bearer ${await tokenFor('invoice:read')}`}})).json();assert.equal(details.channel,'sms');assert.equal(details.to,'263771000000');
  const link=new URL(details.link),token=link.hash.slice('#invoice='.length);assert.equal(link.origin,origin);assert.match(token,/^[A-Za-z0-9_-]{43}$/);
  const saved=(await f.pool.query('SELECT * FROM invoice_deliveries WHERE invoice_id=$1',[invoice.id])).rows[0];assert.equal(saved.download_token_hash.length,32);assert.equal(saved.payload_cipher.toString().includes(token),false);assert.equal(details.expiresAt,saved.token_expires_at.toISOString());
  const download=await f.app.inject({method:'POST',url:'/v1/invoice-downloads',headers:{origin},payload:{token}});assert.equal(download.statusCode,200);assert.equal(download.headers['cache-control'],'no-store');assert.equal(download.rawPayload.subarray(0,5).toString(),'%PDF-');
  assert.equal((await f.app.inject({method:'POST',url:'/v1/invoice-downloads',headers:{origin:'https://foreign.example'},payload:{token}})).statusCode,403);
  assert.equal((await f.app.inject({method:'POST',url:'/v1/invoice-downloads',headers:{origin},payload:{token:randomBytes(32).toString('base64url')}})).statusCode,404);
  assert.equal((await f.app.inject({url:`/v1/customer/invoices/${invoice.id}`})).statusCode,401);
  await f.pool.query("UPDATE invoice_deliveries SET token_expires_at=now()-interval '1 second' WHERE invoice_id=$1",[invoice.id]);
  assert.equal((await f.app.inject({method:'POST',url:'/v1/invoice-downloads',headers:{origin},payload:{token}})).statusCode,404);
  assert.equal((await f.app.inject({url:path,headers:{authorization:`Bearer ${await tokenFor('invoice:read')}`}})).statusCode,410);
  assert.equal((await f.call('GET',`/v1/customer/invoices/${invoice.id}/pdf`,undefined,'customer')).statusCode,200);
 }finally{await f.cleanup();}
});
test('digital invoice is issued only on verified fulfillment and survives reversal unchanged',{skip:!url},async()=>{
 const f=await setup();
 try{
  const payload={bundleId:'flex',mode:'checkout',invoiceDelivery:{channel:'email',recipient:'paid@example.invalid'}},key=randomUUID();
  const quote=await f.call('POST','/v1/orders',payload,'customer',key);assert.equal(quote.statusCode,201);const order=quote.json().order;
  assert.equal((await f.call('POST','/v1/orders',payload,'customer',key)).json().order.id,order.id);
  assert.equal((await f.call('POST','/v1/orders',{...payload,invoiceDelivery:{channel:'email',recipient:'changed@example.invalid'}},'customer',key)).statusCode,409);
  const intent=(await f.pool.query('SELECT * FROM invoice_delivery_intents WHERE order_id=$1',[order.id])).rows[0];assert.equal(intent.payload_cipher.toString().includes('paid@example.invalid'),false);
  assert.equal((await f.call('GET',`/v1/customer/invoices?orderId=${order.id}`,undefined,'customer')).json().invoices.length,0);
  assert.equal((await f.call('POST',`/v1/orders/${order.id}/checkout`,{siteId:f.site,methodCode:'MOCKPAY'},'customer')).statusCode,200);
  await f.call('GET',`/v1/orders/${order.id}/status`,undefined,'customer');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM paid_invoices WHERE order_id=$1',[order.id])).rows[0].n,0);
  const paid=await Promise.all(Array.from({length:4},()=>f.call('POST',`/v1/orders/${order.id}/mock-payment`,{outcome:'success'},'customer')));assert.ok(paid.every(response=>response.statusCode===200));
  const invoices=(await f.pool.query('SELECT * FROM paid_invoices WHERE order_id=$1',[order.id])).rows;assert.equal(invoices.length,1);const invoice=invoices[0];assert.equal(invoice.source_type,'digital');assert.equal(invoice.simulation,true);assert.equal(invoice.snapshot.payment.evidence,'provider_verified');assert.equal(invoice.total_minor,100);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM event_outbox WHERE event_type='invoice.issued' AND aggregate_id=$1",[invoice.id])).rows[0].n,1);
  assert.equal((await f.call('GET',`/v1/customer/invoices/${invoice.id}/pdf`,undefined,'customer2')).statusCode,404);assert.equal((await f.call('GET',`/v1/staff/invoices/${invoice.id}/pdf`,undefined,'agent')).statusCode,404);
  assert.equal((await f.call('GET',`/v1/staff/invoices/${invoice.id}/pdf`,undefined,'admin')).statusCode,200);
  assert.equal((await f.call('POST',`/v1/orders/${order.id}/mock-payment`,{outcome:'reversed'},'customer')).json().state,'reversed');
  assert.equal(invoice.pdf_bytes,null);
  assert.match((await f.call('GET',`/v1/customer/invoices/${invoice.id}/pdf`,undefined,'customer')).rawPayload.toString('ascii',0,8),/^%PDF-/);
  const demo=(await f.call('POST','/v1/orders',{bundleId:'mini',mode:'demo'},'customer')).json().order;
  assert.equal((await f.call('POST',`/v1/orders/${demo.id}/demo-confirm`,{},'customer')).statusCode,200);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM paid_invoices WHERE order_id=$1',[demo.id])).rows[0].n,0);
 }finally{await f.cleanup();}
});
test('customer quote recovery requires owned, origin-checked closure before advertising safe requote',{skip:!url},async()=>{
 const f=await setup();try{
  const order=(await f.call('POST','/v1/orders',{bundleId:'flex',mode:'checkout'},'customer')).json().order;
  const path=`/v1/orders/${order.id}/expire-unused`;
  // A customer may close an unpaid quote at once, without waiting for expiry.
  assert.equal((await f.call('GET',`/v1/orders/${order.id}/status`,undefined,'customer')).json().safeToRequote,false);
  assert.equal((await f.call('POST',path,{},'customer2')).statusCode,404);
  assert.equal((await f.app.inject({method:'POST',url:path,headers:{origin},payload:{}})).statusCode,401);
  assert.equal((await f.app.inject({method:'POST',url:path,headers:{origin:'https://foreign.example',cookie:'customer=main'},payload:{}})).statusCode,403);
  const closed=await f.call('POST',path,{},'customer');assert.equal(closed.statusCode,200);
  assert.deepEqual(closed.json(),{orderId:order.id,state:'expired_unused',safeToRequote:true,replayed:false});
  assert.equal((await f.call('POST',path,{},'customer')).json().replayed,true);
  const status=(await f.call('GET',`/v1/orders/${order.id}/status`,undefined,'customer')).json();
  assert.equal(status.safeToRequote,true);assert.ok(status.order.expired_unused_at);assert.deepEqual(status.attempts,[]);assert.equal(status.entitlementId,null);
  const checkout=await f.call('POST',`/v1/orders/${order.id}/checkout`,{siteId:f.site,methodCode:'MOCKPAY'},'customer');
  assert.equal(checkout.statusCode,409);assert.equal(checkout.json().error,'order_not_payable');
 }finally{await f.cleanup();}
});
test('cash sales require immutable exact agent attestation while historical committed retries remain recoverable',{skip:!url},async()=>{
 const f=await setup();try{
  await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:2,reason:'Synthetic cash sale stock'});
  const pairing=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
  const base={siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:pairing.code};
  const payment={method:'cash',confirmed:true,amountMinor:50,currency:'USD'};
  for(const invalid of [undefined,{...payment,confirmed:false},{...payment,method:'card'},{...payment,amountMinor:49},{...payment,amountMinor:50.5},{...payment,currency:'ZWL'}]){
   const rejected=await f.call('POST','/v1/staff/sales',{...base,...(invalid?{payment:invalid}:{})},'agent');
   assert.equal(rejected.statusCode,409);assert.ok(['cash_confirmation_required','cash_amount_mismatch'].includes(rejected.json().error));
  }
  assert.equal((await f.call('GET','/v1/staff/inventory',undefined,'agent')).json().inventory[0].quantity,2);
  assert.equal((await f.pool.query('SELECT id FROM agent_sales WHERE agent_id=$1',[f.agent])).rowCount,0);
  assert.equal((await f.call('GET',`/v1/receipt-pairings/${pairing.id}`,undefined,'customer')).json().status,'pending');
  const key=randomUUID(),created=await f.call('POST','/v1/staff/sales',{...base,payment},'agent',key);
  assert.equal(created.statusCode,201);const sale=created.json().sale;
  assert.equal(sale.payment.method,'cash');assert.equal(sale.payment.evidence,'agent_attestation');assert.equal(sale.payment.receivedMinor,50);assert.equal(sale.payment.confirmedBy,f.agent);assert.ok(sale.payment.confirmedAt);
  for(const changed of [undefined,{...payment,amountMinor:51},{...payment,currency:'ZWL'},{...payment,confirmed:false}]){
   const conflict=await f.call('POST','/v1/staff/sales',{...base,...(changed?{payment:changed}:{})},'agent',key);
   assert.equal(conflict.statusCode,409);assert.equal(conflict.json().error,'idempotency_conflict');
  }
  const replay=await f.call('POST','/v1/staff/sales',{...base,payment:{currency:'USD',amountMinor:50,confirmed:true,method:'cash'}},'agent',key);
  assert.equal(replay.statusCode,200);assert.equal(replay.json().replayed,true);assert.deepEqual(replay.json().sale.payment,sale.payment);
  assert.equal((await f.call('GET','/v1/staff/inventory',undefined,'agent')).json().inventory[0].quantity,1);
  assert.equal((await f.pool.query('SELECT id FROM event_outbox WHERE aggregate_id=$1',[sale.id])).rowCount,1);
  await assert.rejects(f.pool.query('UPDATE agent_sales SET cash_received_minor=51 WHERE id=$1',[sale.id]),{code:'23514',constraint:'immutable_sale_cash_attestation'});
  const receipt=(await f.call('GET',`/v1/staff/sales/${sale.id}/receipt`,undefined,'agent')).json();assert.deepEqual(receipt.receipt.sale.payment,sale.payment);
  // Seed a legacy committed sale through the retained legacy domain path. Its
  // original hash has no cash field, and its historical tender stays unknown.
  const legacyPair=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing,legacyKey=randomUUID();
  await f.pool.query("INSERT INTO agent_inventory(agent_id,bundle_id,quantity) VALUES($1,'mini',1)",[f.agent]);
  const legacy=await sellVoucher(f.pool,f.agent,f.site,'mini',legacyKey,loadDeliveryKeys(),{siteName:'Test site one',delivery:'receipt',pairingCode:legacyPair.code});
  const recovered=await f.call('POST','/v1/staff/sales',{...base,pairingCode:legacyPair.code},'agent',legacyKey);
  assert.equal(recovered.statusCode,200);assert.equal(recovered.json().sale.id,legacy.saleId);assert.equal(recovered.json().replayed,true);
  assert.deepEqual(recovered.json().sale.payment,{method:'unrecorded',evidence:'unrecorded',receivedMinor:null,currency:null,confirmedAt:null,confirmedBy:null});
  assert.equal((await f.call('GET','/v1/staff/inventory',undefined,'agent')).json().inventory[0].quantity,1);
 }finally{await f.pool.query('DELETE FROM agent_inventory WHERE agent_id=$1',[f.agent]);await f.cleanup();}
});
test('guarded browser usage fixture accounts the redeemed sale once and cleans only its synthetic grant',{skip:!url},async()=>{
 const f=await setup({shifts:false,siteName:`Browser fixture ${randomUUID()}`});
 const fixturePath=fileURLToPath(new URL('./fixtures/commerce.mjs',import.meta.url));
 const command=(action,agent=f.agent)=>promisify(execFile)(process.execPath,[fixturePath,action,'--site',f.site,'--agent',agent,'--customer',f.customer],{env:{...process.env,PAMOFI_TEST_DATABASE_URL:url,PAMOFI_TEST_CONFIRM_ISOLATED:'1'},timeout:10000});
 try{
  await f.call('POST','/v1/staff/cash-shifts',{siteId:f.site,currency:'USD',openingMinor:0},'agent');
  await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:1,reason:'Browser synthetic usage fixture'});
  const pair=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
  const sale=await f.call('POST','/v1/staff/sales',{siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:pair.code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}},'agent');
  assert.equal(sale.statusCode,201);
  const receipt=(await f.call('GET',`/v1/receipt-pairings/${pair.id}`,undefined,'customer')).json().receipt;
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer')).statusCode,200);
  await assert.rejects(command('account-usage',f.otherAgent));
  const first=JSON.parse((await command('account-usage')).stdout);
  assert.equal(first.accounted,true);assert.equal(first.usedBytes,'3000000');assert.equal(first.remainingBytes,'1997000000');
  assert.equal(JSON.parse((await command('account-usage')).stdout).usedBytes,'3000000');
  const usage=(await f.call('GET','/v1/usage',undefined,'customer')).json();assert.equal(usage.totals.usedBytes,'3000000');assert.equal(usage.session.connected,true);
  assert.equal(JSON.parse((await command('remove')).stdout).removed,true);
  assert.equal((await f.pool.query('SELECT id FROM access_grants WHERE customer_id=$1',[f.customer])).rowCount,0);
 }finally{await f.cleanup();}
});

test('cash references bind server-priced terms and location, enforce lookup scope, and recover exact retries',{skip:!url},async()=>{
 const f=await setup(),key=randomUUID();
 try{
  assert.equal((await f.call('POST','/v1/receipt-pairings',{},'customer')).statusCode,400);
  assert.equal((await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site,priceMinor:1},'customer')).statusCode,400);
  const payload={bundleId:'mini',siteId:f.site};
  const created=await f.call('POST','/v1/receipt-pairings',payload,'customer',key);assert.equal(created.statusCode,201);
  const pair=created.json().pairing;assert.equal(pair.status,'pending');assert.deepEqual(pair.quote,{bundleId:'mini',siteId:f.site,siteName:'Test site one',priceMinor:50,currency:'USD',byteLimit:'2000000000',validitySeconds:259200,...(phonesOn?{phones:1}:{})});
  const allocation=await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:1,reason:'Verify the assigned cashier can accept this payment'});
  assert.equal(allocation.statusCode,201);
  const lookup=await f.call('POST','/v1/staff/cash-references/lookup',{code:pair.code,siteId:f.site},'agent');assert.equal(lookup.statusCode,200);assert.deepEqual(lookup.json().quote,pair.quote);assert.equal(lookup.json().customerId,undefined);assert.equal(lookup.json().code,undefined);assert.equal(lookup.headers['cache-control'],'no-store');
  assert.equal((await f.call('POST','/v1/staff/cash-references/lookup',{code:pair.code,siteId:f.otherSite},'agent')).statusCode,404);
  assert.equal((await f.call('POST','/v1/staff/cash-references/lookup',{code:pair.code,siteId:f.otherSite},'other')).statusCode,404);
  assert.equal((await f.call('POST','/v1/staff/cash-references/lookup',{code:pair.code,siteId:f.site},'customer')).statusCode,401);
  assert.equal((await f.call('POST','/v1/receipt-pairings',{...payload,siteId:f.otherSite},'customer',key)).json().error,'idempotency_conflict');
  await assert.rejects(f.pool.query('UPDATE receipt_pairings SET price_minor=1 WHERE id=$1',[pair.id]),/immutable/);
  await f.pool.query('UPDATE sales_locations SET enabled=false WHERE id=$1',[f.site]);
  const replay=await f.call('POST','/v1/receipt-pairings',payload,'customer',key);assert.equal(replay.statusCode,200);assert.deepEqual(replay.json().pairing,pair);
  assert.equal((await f.call('POST','/v1/receipt-pairings',payload,'customer')).json().error,'site_or_bundle_unavailable');
  assert.equal((await f.pool.query('SELECT id FROM purchase_entitlements WHERE customer_id=$1',[f.customer])).rowCount,0);
 }finally{await f.cleanup();}
});

test('a bundle-only cash reference records the authorizing agent and selling location exactly once',{skip:!url},async()=>{
 const f=await setup({siteName:'Kuwadzana'}),requestKey=randomUUID(),saleKey=randomUUID();
 try{
  await f.pool.query('UPDATE sales_locations SET name=$2 WHERE id=$1',[f.otherSite,'Goromonzi']);
  f.staff.other.siteIds=[f.otherSite];
  assert.equal((await f.call('GET','/v1/capabilities')).json().agentCashPairing,true);
  for(const [agentId,siteId] of [[f.agent,f.site],[f.otherAgent,f.otherSite]]){
   const allocated=await f.call('POST','/v1/admin/inventory/allocations',{agentId,siteId,bundleId:'mini',quantity:2,reason:'Stock both authorized selling locations'});
   assert.equal(allocated.statusCode,201,allocated.body);
  }
  const create=(who='customer',key=randomUUID())=>f.call('POST','/v1/receipt-pairings',{bundleId:'mini'},who,key);
  const created=await create('customer',requestKey);assert.equal(created.statusCode,201,created.body);
  const {pairing}=created.json();
  assert.deepEqual(pairing.quote,{bundleId:'mini',siteId:null,siteName:null,priceMinor:50,currency:'USD',byteLimit:'2000000000',validitySeconds:259200,...(phonesOn?{phones:1}:{})});
  await assert.rejects(f.pool.query('UPDATE receipt_pairings SET site_id=$1,site_name=$2 WHERE id=$3',[f.site,'Kuwadzana',pairing.id]),/immutable/);
  const receiptPath=`/v1/receipt-pairings/${pairing.id}`;
  assert.equal((await f.call('GET',receiptPath,undefined,'customer2')).statusCode,404);
  const lookup=(siteId,who)=>f.call('POST','/v1/staff/cash-references/lookup',{siteId,code:pairing.code},who);
  assert.equal((await lookup(f.otherSite,'agent')).statusCode,409);
  assert.equal((await lookup(f.site,'agent')).json().quote.siteName,'Kuwadzana');
  const verified=await lookup(f.otherSite,'other');
  assert.equal(verified.statusCode,200,verified.body);
  assert.deepEqual(verified.json().quote,{...pairing.quote,siteId:f.otherSite,siteName:'Goromonzi'});
  const sell=(siteId,who,code=pairing.code,key=randomUUID())=>f.call('POST','/v1/staff/sales',{siteId,bundleId:'mini',delivery:'receipt',pairingCode:code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}},who,key);
  // The reference is already bound to the other agent's in-flight lookup site; any agent may try, the pairing decides.
  assert.notEqual((await sell(f.otherSite,'agent')).statusCode,403);
  const sold=await sell(f.otherSite,'other',pairing.code,saleKey);assert.equal(sold.statusCode,201,sold.body);
  const sale=sold.json().sale;
  assert.equal(sale.agentId,f.otherAgent);assert.equal(sale.siteId,f.otherSite);assert.equal(sale.siteName,'Goromonzi');
  assert.equal(sale.payment.confirmedBy,f.otherAgent);
  const paid=await f.call('GET',receiptPath,undefined,'customer');
  assert.equal(paid.json().quote.siteId,f.otherSite);
  assert.equal(paid.json().receipt.sale.siteName,'Goromonzi');
  assert.equal((await lookup(f.site,'agent')).statusCode,404);
  assert.equal((await lookup(f.otherSite,'other')).json().status,'ready');
  const retried=await sell(f.otherSite,'other',pairing.code,saleKey);
  assert.equal(retried.statusCode,200);assert.equal(retried.json().sale.id,sale.id);
  assert.equal((await create('customer',requestKey)).json().pairing.quote.siteName,'Goromonzi');
  assert.equal((await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer',requestKey)).json().error,'idempotency_conflict');
  assert.equal((await sell(f.site,'agent')).json().error,'pairing_unavailable');
  const raced=(await create('customer2')).json().pairing;
  const results=await Promise.all([sell(f.site,'agent',raced.code),sell(f.otherSite,'other',raced.code)]);
  assert.deepEqual(results.map(result=>result.statusCode).sort(),[201,409]);
  assert.equal(results.find(result=>result.statusCode===409).json().error,'pairing_unavailable');
  const stock=await f.pool.query('SELECT sum(quantity)::int AS quantity FROM agent_stock WHERE agent_id=ANY($1::uuid[])',[[f.agent,f.otherAgent]]);
  assert.equal(stock.rows[0].quantity,2);
 } finally {await f.cleanup();}
});

test('an agent can verify a pending cash reference only while able to sell it', {skip:!url}, async()=>{
 const f=await setup({shifts:false});
 try {
  const payload={siteId:f.site,bundleId:'mini'};
  const {pairing}= (await f.call('POST','/v1/receipt-pairings',payload,'customer')).json();
  const lookup=(who='agent')=>f.call('POST','/v1/staff/cash-references/lookup',{siteId:f.site,code:pairing.code},who);
  const rejected=async code=>{
   const response=await lookup();
   assert.equal(response.statusCode,409);
   assert.equal(response.json().error,code);
  };
  assert.equal((await lookup('admin')).json().status,'pending');
  await rejected('shift_required');
  assert.equal((await f.call('POST','/v1/staff/cash-shifts',{siteId:f.site,currency:'USD',openingMinor:0},'agent')).statusCode,201);
  await rejected('out_of_stock');
  const allocate=agentId=>f.call('POST','/v1/admin/inventory/allocations',{...payload,agentId,quantity:1,reason:'Prepare cash reference lookup test stock'});
  assert.equal((await allocate(f.otherAgent)).statusCode,201);
  await rejected('out_of_stock');
  assert.equal((await allocate(f.agent)).statusCode,201);
  assert.equal((await lookup()).json().status,'pending');
  await f.pool.query("UPDATE bundle_versions SET published=false WHERE id='mini'");
  await rejected('bundle_unavailable');
  await f.pool.query('UPDATE sales_locations SET enabled=false WHERE id=$1',[f.site]);
  await rejected('site_unavailable');
  assert.equal((await f.call('POST',`/v1/receipt-pairings/${pairing.id}/cancel`,{},'customer')).statusCode,200);
  assert.equal((await lookup()).json().status,'cancelled');
  assert.equal((await f.pool.query('SELECT id FROM agent_sales WHERE site_id=$1',[f.site])).rowCount,0);
 } finally {
  await f.pool.query("UPDATE bundle_versions SET published=true WHERE id='mini'");
  await f.cleanup();
 }
});

test('a reference cannot be confirmed for another bundle, location or by its customer',{skip:!url},async()=>{
 const f=await setup();
 try{
  for(const [siteId,bundleId] of [[f.site,'mini'],[f.site,'flex'],[f.otherSite,'mini']])await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.otherAgent,siteId,bundleId,quantity:2,reason:'Bound reference mismatch checks'});
  const pair=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
  const sale={siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:pair.code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}};
  assert.equal((await f.call('POST','/v1/staff/sales',sale,'customer')).statusCode,401);
  assert.equal((await f.call('POST','/v1/staff/sales',{...sale,siteId:f.otherSite},'other')).json().error,'pairing_terms_mismatch');
  assert.equal((await f.call('POST','/v1/staff/sales',{...sale,bundleId:'flex',payment:{...sale.payment,amountMinor:100}},'other')).json().error,'pairing_terms_mismatch');
  const key=randomUUID(),results=await Promise.all([f.call('POST','/v1/staff/sales',sale,'other',key),f.call('POST','/v1/staff/sales',sale,'other',key)]);
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,201]);assert.equal(results[0].json().sale.id,results[1].json().sale.id);
  assert.equal((await f.call('POST','/v1/receipt-pairings/'+pair.id+'/cancel',{},'customer')).json().error,'pairing_already_paid');
  assert.equal((await f.call('POST','/v1/staff/sales',sale,'other')).json().error,'pairing_unavailable');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM agent_sales WHERE agent_id=$1',[f.otherAgent])).rows[0].n,1);
 }finally{await f.cleanup();}
});

test('cancellation is private and idempotent and races sale confirmation without an orphan voucher',{skip:!url},async()=>{
 const f=await setup();
 try{
  await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:2,reason:'Cancellation and confirmation race'});
  const selection={bundleId:'mini',siteId:f.site},key=randomUUID();
  const pair=(await f.call('POST','/v1/receipt-pairings',selection,'customer',key)).json().pairing;
  const cancel='/v1/receipt-pairings/'+pair.id+'/cancel';
  assert.equal((await f.call('POST',cancel,{},'customer2')).statusCode,404);
  assert.equal((await f.call('POST',cancel,{},'customer')).statusCode,200);
  assert.equal((await f.call('POST',cancel,{},'customer')).statusCode,200);
  assert.equal((await f.call('POST','/v1/receipt-pairings',selection,'customer',key)).json().pairing.status,'cancelled');
  const sale=code=>({siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}});
  assert.equal((await f.call('POST','/v1/staff/sales',sale(pair.code),'agent')).json().error,'pairing_unavailable');
  const race=(await f.call('POST','/v1/receipt-pairings',selection,'customer')).json().pairing;
  const [sold,cancelled]=await Promise.all([f.call('POST','/v1/staff/sales',sale(race.code),'agent'),f.call('POST','/v1/receipt-pairings/'+race.id+'/cancel',{},'customer')]);
  assert.ok((sold.statusCode===201&&cancelled.statusCode===409)||(sold.statusCode===409&&cancelled.statusCode===200));
  const row=(await f.pool.query('SELECT sale_id,cancelled_at FROM receipt_pairings WHERE id=$1',[race.id])).rows[0];assert.notEqual(!!row.sale_id,!!row.cancelled_at);
  const count=(await f.pool.query('SELECT count(*)::int AS n FROM issued_vouchers v JOIN agent_sales s ON s.id=v.sale_id WHERE s.agent_id=$1',[f.agent])).rows[0].n;assert.equal(count,row.sale_id?1:0);
 }finally{await f.cleanup();}
});

test('cash shifts enforce opening, retain immutable counts, and recover sales after closing',{skip:!url},async()=>{
 const f=await setup({shifts:false});
 try{
  const opening={siteId:f.site,currency:'USD',openingMinor:100},openKey=randomUUID();
  assert.equal((await f.call('POST','/v1/staff/cash-shifts',opening,'customer')).statusCode,401);
  assert.equal((await f.call('POST','/v1/staff/cash-shifts',{...opening,siteId:f.otherSite},'support')).statusCode,403);
  await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:2,reason:'Cash shift accounting integration'});
  const reference=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
  const sale={siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:reference.code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}},saleKey=randomUUID();
  assert.equal((await f.call('POST','/v1/staff/sales',sale,'agent',saleKey)).json().error,'shift_required');
  const opened=await f.call('POST','/v1/staff/cash-shifts',opening,'agent',openKey);assert.equal(opened.statusCode,201);const shift=opened.json().shift;
  assert.equal((await f.call('POST','/v1/staff/cash-shifts',opening,'agent',openKey)).json().shift.id,shift.id);
  assert.equal((await f.call('POST','/v1/staff/cash-shifts',opening,'agent')).json().error,'shift_already_open');
  assert.equal((await f.call('POST','/v1/staff/cash-shifts',{...opening,openingMinor:999},'agent',openKey)).json().error,'idempotency_conflict');
  const sold=await f.call('POST','/v1/staff/sales',sale,'agent',saleKey);assert.equal(sold.statusCode,201);assert.equal(sold.json().sale.shiftId,shift.id);
  const summary=(await f.call('GET','/v1/staff/cash-shifts',undefined,'agent')).json().shifts[0];assert.equal(summary.expectedMinor,'150');assert.equal(summary.salesMinor,'50');assert.equal(summary.commissionMinor,'5');
  assert.equal((await f.call('GET','/v1/staff/cash-shifts',undefined,'other')).json().shifts.length,0);
  const close={countedMinor:140,note:'Counted cash with ten cents missing'},closeKey=randomUUID(),path=`/v1/staff/cash-shifts/${shift.id}/close`;
  assert.equal((await f.call('POST',path,close,'other',closeKey)).json().error,'shift_unavailable');
  const closed=await f.call('POST',path,close,'agent',closeKey);assert.equal(closed.statusCode,200);assert.equal(closed.json().shift.differenceMinor,'-10');
  assert.equal((await f.call('POST',path,close,'agent',closeKey)).json().replayed,true);
  assert.equal((await f.call('POST',path,{...close,countedMinor:150},'agent',closeKey)).json().error,'shift_already_closed');
  await assert.rejects(f.pool.query('UPDATE cash_shifts SET counted_minor=150 WHERE id=$1',[shift.id]),/immutable/);
  await assert.rejects(f.pool.query('UPDATE agent_sales SET shift_id=NULL WHERE id=$1',[sold.json().sale.id]),/immutable/);
  assert.equal((await f.call('POST','/v1/staff/sales',sale,'agent',saleKey)).json().sale.id,sold.json().sale.id);
  assert.equal((await f.call('POST','/v1/staff/sales',sale,'agent')).json().error,'shift_required');
 }finally{await f.cleanup();}
});

test('open shifts and pending refunds remain reachable beyond fifty rows with staff-scoped cursors', {skip:!url}, async()=>{
 const f=await setup({shifts:false});
 try {
  // Make the open shifts share their timestamp to exercise the UUID tiebreaker.
  await f.pool.query(`INSERT INTO cash_shifts(id,agent_id,site_id,currency,request_key,opening_minor)
   SELECT gen_random_uuid(),$1,$2,'X'||chr(65+n/26)||chr(65+n%26),gen_random_uuid(),0
   FROM generate_series(0,51) AS n`,[f.agent,f.site]);
  const opening={siteId:f.site,currency:'USD',openingMinor:0};
  const shift=(await f.call('POST','/v1/staff/cash-shifts',opening,'agent')).json().shift;
  const sales=await f.pool.query(`INSERT INTO agent_sales
    (id,agent_id,site_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,start_by,payment_method,cash_received_minor,cash_confirmed_at,shift_id)
    SELECT gen_random_uuid(),$1,$2,gen_random_uuid(),'mini',50,'USD',2000000000,259200,now()+interval '30 days','cash',50,now(),$3
    FROM generate_series(1,53) RETURNING id`,[f.agent,f.site,shift.id]);
  await f.pool.query(`WITH inserted AS (
    INSERT INTO cash_refunds(id,sale_id,requested_by,request_key,reason)
    SELECT gen_random_uuid(),id,$2,gen_random_uuid(),'Controlled cash refund history' FROM unnest($1::uuid[]) AS id RETURNING id
   ), entries AS (
    SELECT id,json_build_object('refundId',id,'sequence',1,'actorId',$2::uuid,'state','requested','recordedAt',now(),'details',json_build_object())::text AS payload FROM inserted
   ) INSERT INTO cash_refund_events(refund_id,sequence,payload,previous_hash,entry_hash)
    SELECT id,1,payload,repeat('0',64),encode(sha256(convert_to(repeat('0',64)||chr(10)||payload,'UTF8')),'hex') FROM entries`,[sales.rows.map(row=>row.id),f.agent]);
  const close=await f.call('POST',`/v1/staff/cash-shifts/${shift.id}/close`,{countedMinor:2650,note:'Counted the full test drawer'},'agent');
  assert.equal(close.statusCode,200);
  const other=(await f.call('POST','/v1/staff/cash-shifts',opening,'other')).json().shift;
  const shifts='/v1/staff/cash-shifts', refunds='/v1/staff/cash-refunds';
  const firstShifts=(await f.call('GET',shifts+'?active=true',undefined,'agent')).json();
  assert.equal(firstShifts.shifts.length,50);
  assert.ok(firstShifts.shifts.every(row=>row.closedAt===null && row.agentId===f.agent));
  const lastShifts=(await f.call('GET',shifts+'?active=true&before='+firstShifts.nextCursor,undefined,'agent')).json();
  assert.equal(lastShifts.nextCursor,null);
  assert.equal(new Set([...firstShifts.shifts,...lastShifts.shifts].map(row=>row.id)).size,52);
  assert.equal((await f.call('GET',shifts+'?before='+other.id,undefined,'agent')).json().shifts.length,0);

  const firstRefunds=(await f.call('GET',refunds+'?active=true',undefined,'agent')).json();
  assert.equal(firstRefunds.refunds.length,50);
  const decision=await f.call('POST',`/v1/admin/cash-refunds/${firstRefunds.nextCursor}/decision`,{decision:'rejected',note:'Reviewed the controlled request'});
  assert.equal(decision.statusCode,200);
  const lastRefunds=(await f.call('GET',refunds+'?active=true&before='+firstRefunds.nextCursor,undefined,'agent')).json();
  assert.equal(lastRefunds.nextCursor,null);
  assert.equal(new Set([...firstRefunds.refunds,...lastRefunds.refunds].map(row=>row.id)).size,53);
  assert.equal((await f.call('GET',refunds+'?before='+firstRefunds.nextCursor,undefined,'other')).json().refunds.length,0);
  assert.equal((await f.call('GET',refunds+'?active=true&limit=1',undefined,'admin')).json().refunds[0].agentId,f.agent);
  assert.equal((await f.call('GET',shifts+'?before=invalid',undefined,'agent')).statusCode,400);
  assert.equal((await f.call('GET',refunds+'?limit=51',undefined,'agent')).statusCode,400);
 } finally { await f.cleanup(); }
});

test('closing a shift serializes against a concurrent sale and includes every committed cash receipt',{skip:!url},async()=>{
 const f=await setup();
 try{
  await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:1,reason:'Concurrent shift closing acceptance'});
  const pair=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
  const shift=(await f.call('GET','/v1/staff/cash-shifts',undefined,'agent')).json().shifts[0];
  const [sold,closed]=await Promise.all([
   f.call('POST','/v1/staff/sales',{siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:pair.code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}},'agent'),
   f.call('POST',`/v1/staff/cash-shifts/${shift.id}/close`,{countedMinor:0,note:'Concurrent closing count for test'},'agent')
  ]);
  assert.equal(closed.statusCode,200);assert.ok([201,409].includes(sold.statusCode));
  assert.equal(closed.json().shift.expectedMinor,sold.statusCode===201?'50':'0');
  const totals=(await f.call('GET','/v1/staff/cash-shifts',undefined,'agent')).json().shifts[0];assert.equal(totals.salesMinor,totals.expectedMinor);
 }finally{await f.cleanup();}
});

async function refundableSale(f,{redeem=false}={}) {
 await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:1,reason:'Isolated cash refund acceptance stock'});
 const pair=(await f.call('POST','/v1/receipt-pairings',{bundleId:'mini',siteId:f.site},'customer')).json().pairing;
 const salePayload={siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:pair.code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}},saleKey=randomUUID();
 const response=await f.call('POST','/v1/staff/sales',salePayload,'agent',saleKey);assert.equal(response.statusCode,201);const sale=response.json().sale;
 const receipt=(await f.call('GET',`/v1/receipt-pairings/${pair.id}`,undefined,'customer')).json().receipt;
 const entitlement=redeem?(await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer')).json().entitlementId:null;
 return {sale,pair,receipt,entitlement,salePayload,saleKey};
}
test('cash refund approval voids access but only an attested payout changes cash reconciliation',{skip:!url},async()=>{
 const f=await setup();
 try{
  const {sale,pair,receipt,salePayload,saleKey}=await refundableSale(f);
  const paidInvoice=(await f.pool.query('SELECT id,number,snapshot,pdf_bytes FROM paid_invoices WHERE sale_id=$1',[sale.id])).rows[0];assert.ok(paidInvoice);
  const body={saleId:sale.id,reason:'Customer requested cancellation before use'},key=randomUUID();
  assert.equal((await f.call('POST','/v1/staff/cash-refunds',body,'customer')).statusCode,401);
  assert.equal((await f.call('POST','/v1/staff/cash-refunds',body,'other')).json().error,'refund_sale_unavailable');
  const created=await f.call('POST','/v1/staff/cash-refunds',body,'agent',key);assert.equal(created.statusCode,201);const refund=created.json().refund;
  assert.equal((await f.call('POST','/v1/staff/cash-refunds',body,'agent',key)).json().refund.id,refund.id);
  assert.equal((await f.call('POST','/v1/staff/cash-refunds',body,'agent')).json().error,'refund_already_requested');
  const decision=`/v1/admin/cash-refunds/${refund.id}/decision`,payout=`/v1/staff/cash-refunds/${refund.id}/payout`,approval={decision:'approved',note:'Verified unused sale and customer request'},approvalKey=randomUUID();
  assert.equal((await f.call('POST',decision,approval,'agent')).statusCode,403);
  assert.equal((await f.call('POST',payout,{confirmed:true},'agent')).json().error,'refund_payout_not_prepared');
  const approved=await f.call('POST',decision,approval,'admin',approvalKey);assert.equal(approved.statusCode,200);assert.equal(approved.json().refund.state,'approved');assert.equal(approved.json().refund.events.length,2);
  assert.equal((await f.call('POST',decision,approval,'admin',approvalKey)).json().replayed,true);
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer')).json().error,'voucher_refunded');
  const withdrawn=(await f.call('GET',`/v1/receipt-pairings/${pair.id}`,undefined,'customer')).json().receipt;assert.equal(withdrawn.voucher.code,'');assert.equal(withdrawn.voucher.state,'voided_refund_due');
  const before=(await f.call('GET','/v1/staff/cash-shifts',undefined,'agent')).json().shifts[0];assert.equal(before.expectedMinor,'50');assert.equal(before.refundsMinor,'0');
  assert.equal((await f.call('POST',payout,{confirmed:true},'other')).json().error,'refund_unavailable');
  assert.equal((await f.call('POST',payout,{confirmed:false},'agent')).statusCode,400);
  const prepared=await f.call('POST',`/v1/staff/cash-refunds/${refund.id}/prepare-payout`,{},'agent');assert.equal(prepared.statusCode,200);assert.equal(prepared.json().refund.state,'paying');
  assert.equal((await f.call('POST',`/v1/staff/cash-shifts/${before.id}/close`,{countedMinor:50,note:'Must finish the reserved refund'},'agent')).json().error,'refund_payout_pending');
  const payoutKey=randomUUID(),paid=await f.call('POST',payout,{confirmed:true},'agent',payoutKey);assert.equal(paid.statusCode,200);assert.equal(paid.json().refund.state,'paid');assert.equal(paid.json().refund.events.length,4);
  assert.equal((await f.call('POST',payout,{confirmed:true},'agent',payoutKey)).json().replayed,true);
  assert.equal((await f.call('POST',payout,{confirmed:true},'agent')).json().error,'refund_already_paid');
  const after=(await f.call('GET','/v1/staff/cash-shifts',undefined,'agent')).json().shifts[0];assert.equal(after.expectedMinor,'0');assert.equal(after.refundsMinor,'50');assert.equal(after.commissionReversedMinor,'5');
  assert.deepEqual((await f.pool.query('SELECT id,number,snapshot,pdf_bytes FROM paid_invoices WHERE sale_id=$1',[sale.id])).rows,[paidInvoice]);
  assert.equal((await f.call('POST','/v1/staff/sales',salePayload,'agent',saleKey)).json().sale.id,sale.id);
  assert.equal((await f.call('GET',`/v1/receipt-pairings/${pair.id}`,undefined,'customer')).json().receipt.voucher.state,'refunded');
  await assert.rejects(f.pool.query("UPDATE cash_refunds SET state='requested' WHERE id=$1",[refund.id]),/immutable/);
  const original=(await f.pool.query('SELECT payload FROM cash_refund_events WHERE refund_id=$1 AND sequence=2',[refund.id])).rows[0].payload;
  await f.pool.query("UPDATE cash_refund_events SET payload='{}' WHERE refund_id=$1 AND sequence=2",[refund.id]);assert.equal((await f.call('GET','/v1/staff/cash-refunds',undefined,'admin')).statusCode,503);
  await f.pool.query('UPDATE cash_refund_events SET payload=$2 WHERE refund_id=$1 AND sequence=2',[refund.id,original]);assert.equal((await f.call('GET','/v1/staff/cash-refunds',undefined,'admin')).statusCode,200);
 }finally{await f.cleanup();}
});
test('an independent supervisor may withdraw a redeemed unused bundle but cannot refund used access',{skip:!url},async()=>{
 const f=await setup();
 try{
  const {sale,receipt,entitlement}=await refundableSale(f,{redeem:true});
  const refund=(await f.call('POST','/v1/staff/cash-refunds',{saleId:sale.id,reason:'Unused redeemed bundle refund request'},'agent')).json().refund;
  const path=`/v1/admin/cash-refunds/${refund.id}/decision`,approval={decision:'approved',note:'Reviewed usage and original customer receipt'};
  f.staff.agent.role='admin';assert.equal((await f.call('POST',path,approval,'agent')).json().error,'independent_supervisor_required');f.staff.agent.role='agent';
  await f.pool.query('UPDATE purchase_entitlements SET consumed_bytes=1 WHERE id=$1',[entitlement]);
  assert.equal((await f.call('POST',path,approval)).json().error,'refund_usage_review_required');
  assert.equal((await f.pool.query('SELECT revoked_at FROM purchase_entitlements WHERE id=$1',[entitlement])).rows[0].revoked_at,null);
  await f.pool.query('UPDATE purchase_entitlements SET consumed_bytes=0 WHERE id=$1',[entitlement]);
  assert.equal((await f.call('POST',path,approval)).statusCode,200);
  assert.ok((await f.pool.query('SELECT revoked_at FROM purchase_entitlements WHERE id=$1',[entitlement])).rows[0].revoked_at);
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer')).json().error,'voucher_refunded');
  assert.equal((await f.pool.query('SELECT id FROM purchase_entitlements WHERE source_voucher_id=$1',[receipt.voucher.id])).rowCount,1);
 }finally{await f.cleanup();}
});

test('paused sales allow the issuing agent to settle approved refunds without reopening sales', {skip:!url}, async()=>{
 const f=await setup();
 let paused;
 try {
  const {sale}=await refundableSale(f);
  const close=(id,countedMinor)=>f.call('POST',`/v1/staff/cash-shifts/${id}/close`,{countedMinor,note:'Return counted drawer to the cashier'},'agent');
  assert.equal((await close(sale.shiftId,50)).statusCode,200);
  const shifts='/v1/staff/cash-shifts', refundPath='/v1/staff/cash-refunds';
  const requested=await f.call('POST',refundPath,{saleId:sale.id,reason:'Customer requests unused allowance refund'},'agent');
  assert.equal(requested.statusCode,201);
  const refundId=requested.json().refund.id;
  assert.equal((await f.call('PATCH',`/v1/admin/sites/${f.site}`,{enabled:false,expectedVersion:'1',reason:'Pause sales for hotspot maintenance'})).statusCode,200);
  const normal={siteId:f.site,currency:'USD',openingMinor:50}, refundShift={...normal,refundOnly:true};
  const options=async(who)=>(await f.call('GET',shifts,undefined,who)).json().refundOptions;
  assert.deepEqual(await options('agent'),[]);
  assert.equal((await f.call('POST',shifts,refundShift,'agent')).json().error,'refund_not_approved');
  assert.equal((await f.call('POST',`/v1/admin/cash-refunds/${refundId}/decision`,{decision:'approved',note:'Independently reviewed unused allowance'})).statusCode,200);
  assert.deepEqual(await options('agent'),[{siteId:f.site,siteName:'Test site one',currency:'USD'}]);
  assert.deepEqual(await options('other'),[]);
  assert.equal((await f.call('POST',shifts,normal,'agent')).json().error,'site_unavailable');
  assert.equal((await f.call('POST',shifts,refundShift,'other')).json().error,'refund_not_approved');
  assert.equal((await f.call('POST',shifts,{...refundShift,currency:'EUR'},'agent')).json().error,'refund_not_approved');
  // An agent's identity site assignment no longer limits where they work, so
  // clearing it neither hides nor blocks their own approved refund here.

  process.env.PAMOFI_COMMERCE_ENABLED='false';
  paused=buildApp();
  const key=randomUUID(),open=(body)=>paused.inject({method:'POST',url:shifts,headers:{origin,cookie:'staff=agent','idempotency-key':key},payload:body});
  assert.equal((await open(normal)).json().error,'commerce_disabled');
  const opened=await open(refundShift);
  assert.equal(opened.statusCode,201);
  const shift=opened.json().shift;
  assert.equal(shift.refundOnly,true);
  assert.equal((await open(refundShift)).json().shift.id,shift.id);
  assert.equal((await open(normal)).json().error,'idempotency_conflict');
  assert.deepEqual(await options('agent'),[]);

  // Resuming commerce cannot convert the open refund drawer into a sales shift.
  assert.equal((await f.call('PATCH',`/v1/admin/sites/${f.site}`,{enabled:true,expectedVersion:'2',reason:'Restore public site after maintenance'})).statusCode,200);
  const {pairing}= (await f.call('POST','/v1/receipt-pairings',{siteId:f.site,bundleId:'mini'},'customer')).json();
  assert.equal((await f.call('POST','/v1/staff/cash-references/lookup',{siteId:f.site,code:pairing.code},'agent')).json().error,'shift_required');
  const newSale={siteId:f.site,bundleId:'mini',delivery:'receipt',pairingCode:pairing.code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}};
  assert.equal((await f.call('POST','/v1/staff/sales',newSale,'agent')).json().error,'shift_required');
  const pausedPost=(path,body)=>paused.inject({method:'POST',url:path,headers:{origin,cookie:'staff=agent','idempotency-key':randomUUID()},payload:body});
  const reserved=await pausedPost(`${refundPath}/${refundId}/prepare-payout`,{});
  assert.equal(reserved.json().refund.payoutShiftId,shift.id);
  assert.equal((await pausedPost(`${refundPath}/${refundId}/payout`,{confirmed:true})).json().refund.state,'paid');
  const closed=(await close(shift.id,0)).json().shift;
  assert.equal(closed.differenceMinor,'0');
  assert.equal(closed.saleCount,'0');
  assert.equal(closed.refundsMinor,'50');
  assert.equal((await f.call('POST',shifts,refundShift,'agent')).json().error,'refund_not_approved');
 }finally{if(paused)await paused.close();await f.cleanup();}
});

test('a stale staff authenticator cannot change prices while read access remains available',{skip:!url},async()=>{
 const f=await setup();
 try{
  f.staff.admin.mfaVerifiedAt=new Date(Date.now()-301_000).toISOString();
  assert.equal((await f.call('GET','/v1/admin/bundles')).statusCode,200);
  const change=await f.call('POST','/v1/admin/bundles',{});
  assert.equal(change.statusCode,428);
  assert.equal(change.json().error,'staff_mfa_required');
  f.staff.admin.mfaVerifiedAt=new Date().toISOString();
  assert.equal((await f.call('POST','/v1/admin/bundles',{})).statusCode,400);
 }finally{await f.cleanup();}
});

test('explicit paper cash receipt needs no customer app, keeps cash/stock guards and exposes its voucher only to the authorized private receipt',{skip:!url},async()=>{
 const f=await setup({shifts:false}),key=randomUUID();let paused;
 try{
  assert.equal((await f.call('GET','/v1/capabilities')).json().paperCashReceipts,true);
  const allocation=await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,siteId:f.site,bundleId:'mini',quantity:2,reason:'Exercise deliberate paper handoff without a customer app'});
  assert.equal(allocation.statusCode,201);
  const payload={siteId:f.site,bundleId:'mini',delivery:'paper',payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}};
  assert.equal((await f.app.inject({method:'POST',url:'/v1/staff/sales',headers:{origin,'idempotency-key':key},payload})).statusCode,401);
  assert.equal((await f.call('POST','/v1/staff/sales',payload,'support')).statusCode,403);
  const noShift=await f.call('POST','/v1/staff/sales',payload,'agent');assert.equal(noShift.statusCode,409);assert.equal(noShift.json().error,'shift_required');
  assert.equal((await f.call('POST','/v1/staff/cash-shifts',{siteId:f.site,currency:'USD',openingMinor:0},'agent')).statusCode,201);
  const missingCash=await f.call('POST','/v1/staff/sales',{...payload,payment:{...payload.payment,confirmed:false}},'agent');assert.equal(missingCash.json().error,'cash_confirmation_required');
  const wrongCash=await f.call('POST','/v1/staff/sales',{...payload,payment:{...payload.payment,amountMinor:100}},'agent');assert.equal(wrongCash.json().error,'cash_amount_mismatch');
  for(const extra of [{phone:'263771234567'},{pairingCode:'ABCDEFGHJK'}])assert.equal((await f.call('POST','/v1/staff/sales',{...payload,...extra},'agent')).statusCode,400);
  assert.equal((await f.call('POST','/v1/staff/sales',{...payload,delivery:'receipt'},'agent')).statusCode,400,'paired receipt default still requires a customer pairing');
  {const elsewhere=await f.call('POST','/v1/staff/sales',{...payload,siteId:f.otherSite},'agent');assert.equal(elsewhere.statusCode,409,elsewhere.body);assert.notEqual(elsewhere.json().error,'site_forbidden');}
  const response=await f.call('POST','/v1/staff/sales',payload,'agent',key);assert.equal(response.statusCode,201,response.body);
  const sale=response.json().sale;assert.equal(sale.delivery,'paper');assert.equal(response.json().voucher,undefined);assert.equal(response.json().code,undefined);
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,'mini'])).rows[0].quantity,1);
  const persisted=(await f.pool.query('SELECT channel,paired_customer_id FROM agent_sale_deliveries WHERE sale_id=$1',[sale.id])).rows[0];assert.deepEqual(persisted,{channel:'paper',paired_customer_id:null});
  assert.equal((await f.pool.query('SELECT count(*)::integer AS count FROM paid_invoices WHERE sale_id=$1',[sale.id])).rows[0].count,1);
  const path=`/v1/staff/sales/${sale.id}/receipt`;
  assert.equal((await f.call('GET',path,undefined,'customer')).statusCode,401);
  assert.equal((await f.call('GET',path,undefined,'other')).statusCode,404);
  assert.equal((await f.call('GET',path,undefined,'support')).statusCode,403);
  const receipt=(await f.call('GET',path,undefined,'agent')).json().receipt;assert.ok(receipt.voucher.code);
  assert.equal(response.body.includes(receipt.voucher.code),false);
  const token=await new SignJWT({scope:'delivery:read'}).setProtectedHeader({alg:'HS256'}).setIssuer('notification').setSubject('notification').setAudience('prepaid-access').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(deliverySecret));
  const delivery=await f.app.inject({url:`/internal/v1/deliveries/${sale.id}`,headers:{authorization:`Bearer ${token}`}});
  assert.equal(delivery.statusCode,200);assert.equal(delivery.json().channel,'none');assert.equal(delivery.body.includes(receipt.voucher.code),false);
  assert.equal((await f.call('POST',`/v1/staff/sales/${sale.id}/resend`,{reason:'Paper has no remote delivery to retry'},'agent')).statusCode,404);
  const replay=await f.call('POST','/v1/staff/sales',payload,'agent',key);assert.equal(replay.statusCode,200);assert.equal(replay.json().sale.id,sale.id);
  const paired=(await f.call('POST','/v1/receipt-pairings',{siteId:f.site,bundleId:'mini'},'customer')).json().pairing;
  const changed=await f.call('POST','/v1/staff/sales',{...payload,delivery:'receipt',pairingCode:paired.code},'agent',key);
  assert.equal(changed.statusCode,409);assert.equal(changed.json().error,'idempotency_conflict');
  const redeemed=await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer');assert.equal(redeemed.statusCode,200,redeemed.body);
  const again=await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer');assert.equal(again.statusCode,200);assert.equal(again.json().entitlementId,redeemed.json().entitlementId);
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer2')).statusCode,409);
  process.env.PAMOFI_COMMERCE_ENABLED='false';paused=buildApp();
  const recovered=await paused.inject({method:'POST',url:'/v1/staff/sales',headers:{origin,cookie:'staff=agent','idempotency-key':key},payload});
  assert.equal(recovered.statusCode,200);assert.equal(recovered.json().sale.id,sale.id);
  const refused=await paused.inject({method:'POST',url:'/v1/staff/sales',headers:{origin,cookie:'staff=agent','idempotency-key':randomUUID()},payload});
  assert.equal(refused.statusCode,409);assert.equal(refused.json().error,'sale_not_recorded');
 }finally{if(paused)await paused.close();await f.cleanup();}
});


test('time-only commercial terms require v2 and exact qualification, while paid cash recovery remains available',{skip:!url},async()=>{
 const f=await setup({env:{PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED:'false',PAMOFI_TIME_ONLY_SALES_ENABLED:'false',PAMOFI_TIME_ONLY_NETWORK_ENABLED:'false',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:'[]'}});
 const bundleId='timed-'+randomUUID().slice(0,8),reason='Qualify explicit time-only commercial terms',key=randomUUID();
 try{
  const planned=(await f.pool.query("SELECT id,price_minor,currency,byte_limit,validity_seconds,published,allowance_type FROM bundle_versions WHERE id LIKE 'unlimited-%-v1' ORDER BY validity_seconds")).rows;
  assert.deepEqual(planned.map(r=>[r.price_minor,r.validity_seconds]),[[50,1800],[75,3600],[150,18000],[200,86400],[600,604800],[1500,2592000]]);
  assert.ok(planned.every(r=>r.allowance_type==='time_only'&&r.byte_limit===null&&!r.published&&r.currency==='USD'));
  assert.equal((await f.call('GET','/v1/capabilities')).json().allowanceContractVersion,1);
  const body={id:bundleId,priceMinor:75,currency:'USD',allowanceType:'time_only',byteLimit:null,validitySeconds:3600,published:false,reason};
  assert.equal((await f.call('POST','/v1/admin/bundles',body)).statusCode,426);
  const draft=await f.call('POST','/v2/admin/bundles',body);assert.equal(draft.statusCode,201,draft.body);
  assert.equal(draft.json().product.allowance_type,'time_only');assert.equal(draft.json().product.byte_limit,null);
  assert.equal((await f.call('PATCH',`/v2/admin/bundles/${bundleId}`,{published:true,reason})).json().error,'time_only_unavailable');
  process.env.PAMOFI_TIME_ONLY_SALES_ENABLED='true';process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='true';process.env.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON=JSON.stringify([f.site]);
  assert.equal((await f.call('PATCH',`/v2/admin/bundles/${bundleId}`,{published:true,reason})).json().error,'time_only_unavailable');
  assert.equal((await f.pool.query('SELECT published FROM bundle_versions WHERE id=$1',[bundleId])).rows[0].published,false);
  process.env.PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED='true';
  assert.equal((await f.call('GET','/v1/capabilities')).json().allowanceContractVersion,2);
  assert.equal((await f.call('PATCH',`/v2/admin/bundles/${bundleId}`,{published:true,reason})).statusCode,200);
  const modern=(await f.call('GET','/v2/bundles')).json(),legacy=(await f.call('GET','/v1/bundles')).json();
  assert.equal(modern.contractVersion,2);assert.equal(modern.products.find(p=>p.id===bundleId).byte_limit,null);
  assert.ok(!legacy.products.some(p=>p.id===bundleId));assert.ok(legacy.products.every(p=>typeof p.byte_limit==='string'&&!('allowance_type' in p)));
  assert.equal((await f.call('POST','/v1/orders',{bundleId,mode:'checkout'},'customer',key)).statusCode,426);
  assert.equal((await f.pool.query('SELECT id FROM purchase_orders WHERE customer_id=$1',[f.customer])).rowCount,0);
  const order=await f.call('POST','/v2/orders',{bundleId,mode:'checkout'},'customer',key);assert.equal(order.statusCode,201,order.body);
  assert.equal(order.json().order.allowance_type,'time_only');assert.equal(order.json().order.byte_limit,null);
  const allocate={agentId:f.agent,siteId:f.site,bundleId,quantity:2,reason};
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',allocate)).statusCode,426);
  const stock=await f.call('POST','/v2/admin/inventory/allocations',allocate);assert.equal(stock.statusCode,201,stock.body);
  // An explicit v2 URL cannot bypass a paused rollout, even for an existing
  // published offer with allocated stock. No order, pairing or sale may start.
  process.env.PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED='false';
  assert.equal((await f.call('GET','/v1/capabilities')).json().allowanceContractVersion,1);
  assert.ok(!(await f.call('GET','/v2/bundles')).json().products.some(p=>p.id===bundleId));
  assert.equal((await f.call('POST','/v2/orders',{bundleId,mode:'checkout'},'customer')).json().error,'time_only_unavailable');
  assert.equal((await f.call('POST','/v2/receipt-pairings',{bundleId,siteId:f.site},'customer')).json().error,'time_only_unavailable');
  assert.equal((await f.call('POST','/v2/receipt-pairings',{bundleId},'customer')).json().error,'time_only_unavailable');
  assert.equal((await f.call('POST','/v2/staff/sales',{siteId:f.site,bundleId,delivery:'paper',payment:{method:'cash',confirmed:true,amountMinor:75,currency:'USD'}},'agent')).json().error,'time_only_unavailable');
  assert.equal((await f.pool.query('SELECT id FROM purchase_orders WHERE customer_id=$1',[f.customer])).rowCount,1);
  assert.equal((await f.pool.query('SELECT id FROM receipt_pairings WHERE customer_id=$1',[f.customer])).rowCount,0);
  assert.equal((await f.pool.query('SELECT id FROM agent_sales WHERE agent_id=$1',[f.agent])).rowCount,0);
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,bundleId])).rows[0].quantity,2);
  process.env.PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED='true';
  assert.equal((await f.call('POST','/v2/receipt-pairings',{bundleId,siteId:f.otherSite},'customer')).json().error,'time_only_site_unavailable');
  const cancellable=(await f.call('POST','/v2/receipt-pairings',{bundleId,siteId:f.site},'customer')).json().pairing;
  assert.equal((await f.call('POST',`/v1/receipt-pairings/${cancellable.id}/cancel`,{},'customer')).statusCode,426);
  assert.equal((await f.pool.query('SELECT cancelled_at FROM receipt_pairings WHERE id=$1',[cancellable.id])).rows[0].cancelled_at,null);
  assert.equal((await f.call('POST',`/v2/receipt-pairings/${cancellable.id}/cancel`,{},'customer')).statusCode,200);
   await f.pool.query('UPDATE sales_locations SET enabled=false WHERE id=$1',[f.site]);
   assert.equal((await f.call('POST','/v2/receipt-pairings',{bundleId},'customer')).json().error,'site_or_bundle_unavailable');
   await f.pool.query('UPDATE sales_locations SET enabled=true WHERE id=$1',[f.site]);
   const paired=await f.call('POST','/v2/receipt-pairings',{bundleId},'customer');assert.equal(paired.statusCode,201,paired.body);
   const pairing=paired.json().pairing;assert.equal(pairing.quote.allowanceType,'time_only');assert.equal(pairing.quote.byteLimit,null);assert.equal(pairing.quote.siteId,null);
  const saleKey=randomUUID(),payload={siteId:f.site,bundleId,pairingCode:pairing.code,delivery:'receipt',payment:{method:'cash',confirmed:true,amountMinor:75,currency:'USD'}};
  assert.equal((await f.call('POST','/v1/staff/sales',payload,'agent',saleKey)).statusCode,426);
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,bundleId])).rows[0].quantity,2);
  const sold=await f.call('POST','/v2/staff/sales',payload,'agent',saleKey);assert.equal(sold.statusCode,201,sold.body);
  const sale=sold.json().sale;assert.equal(sale.allowanceType,'time_only');assert.equal(sale.byteLimit,null);
  const receipt=(await f.call('GET',`/v2/receipt-pairings/${pairing.id}`,undefined,'customer')).json().receipt;
  assert.equal((await f.call('GET',`/v1/staff/sales/${sale.id}/receipt`,undefined,'agent')).statusCode,426);
  assert.equal((await f.call('GET',`/v2/receipt-pairings/${pairing.id}`,undefined,'customer2')).statusCode,404);
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:receipt.voucher.code},'customer')).statusCode,426);
  assert.equal((await f.pool.query('SELECT id FROM purchase_entitlements WHERE customer_id=$1',[f.customer])).rowCount,0);
  process.env.PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED='false';process.env.PAMOFI_TIME_ONLY_SALES_ENABLED='false';process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='false';
  assert.ok(!(await f.call('GET','/v2/bundles')).json().products.some(p=>p.id===bundleId));
  const orderReplay=await f.call('POST','/v2/orders',{bundleId,mode:'checkout'},'customer',key);assert.equal(orderReplay.statusCode,200);assert.equal(orderReplay.json().order.id,order.json().order.id);
  assert.equal((await f.call('POST','/v2/orders',{bundleId,mode:'checkout'},'customer')).json().error,'time_only_unavailable');
  const paidReplay=await f.call('POST','/v2/staff/sales',payload,'agent',saleKey);assert.equal(paidReplay.statusCode,200);assert.equal(paidReplay.json().sale.id,sale.id);
  assert.equal((await f.call('POST','/v2/vouchers/redeem',{code:receipt.voucher.code},'customer2')).json().error,'invalid_or_used');
  const redeemed=await f.call('POST','/v2/vouchers/redeem',{code:receipt.voucher.code},'customer');assert.equal(redeemed.statusCode,200,redeemed.body);
  const access=await f.call('GET','/v2/access',undefined,'customer');assert.equal(access.statusCode,200,access.body);
  const entitlement=access.json().entitlements[0];assert.equal(entitlement.allowance_type,'time_only');assert.equal(entitlement.byte_limit,null);assert.equal(entitlement.validity_seconds,3600);
  for(const path of ['/v1/access','/v1/orders','/v1/usage'])assert.equal((await f.call('GET',path,undefined,'customer')).statusCode,426,path);
  const usage=await f.call('GET','/v2/usage',undefined,'customer');assert.equal(usage.statusCode,200,usage.body);assert.equal(usage.json().timeOnly.queued[0].id,entitlement.id);
  assert.equal(usage.json().totals.allowanceBytes,'0');assert.equal(usage.json().hasUsableAllowance,true);
  const replay=await f.call('POST','/v2/vouchers/redeem',{code:receipt.voucher.code},'customer');assert.deepEqual(replay.json(),{entitlementId:entitlement.id,replayed:true});
  const invoice=(await f.pool.query('SELECT snapshot FROM paid_invoices WHERE sale_id=$1',[sale.id])).rows[0].snapshot;
  assert.equal(invoice.schemaVersion,2);assert.equal(invoice.line.allowanceType,'time_only');assert.equal(invoice.line.byteLimit,null);
 }finally{await f.cleanup();const clean=new pg.Pool({connectionString:url});try{await clean.query('DELETE FROM bundle_versions WHERE id=$1',[bundleId]);}finally{await clean.end();}}
});

test('pre-printed voucher cards stay worthless until an agent scans one and records the cash sale',{skip:!url},async()=>{
 const f=await setup();
 try{
  const caps=(await f.call('GET','/v1/capabilities')).json();assert.equal(caps.voucherCards,true);assert.equal(caps.voucherCardPrinting,true);
  const batchBody={bundleId:'mini',agentId:f.agent,quantity:3,reason:'Print the first Kuwadzana card sheet'};
  assert.equal((await f.call('POST','/v1/admin/voucher-cards/batches',batchBody,'agent')).statusCode,403);
  for(const bad of [{...batchBody,quantity:0},{...batchBody,quantity:501},{...batchBody,reason:'short'},{...batchBody,extra:true},{...batchBody,agentId:'nope'}])
   assert.equal((await f.call('POST','/v1/admin/voucher-cards/batches',bad)).json().error,'invalid_card_batch');
  assert.equal((await f.call('POST','/v1/admin/voucher-cards/batches',{...batchBody,agentId:f.support})).json().error,'card_agent_not_eligible');
  assert.equal((await f.call('POST','/v1/admin/voucher-cards/batches',{...batchBody,bundleId:'nope'})).json().error,'bundle_unavailable');
  const key=randomUUID(),created=await f.call('POST','/v1/admin/voucher-cards/batches',batchBody,'admin',key);
  assert.equal(created.statusCode,201,created.body);const batch=created.json().batch;
  assert.match(batch.label,/^[A-HJ-NP-Z2-9]{4}$/);assert.deepEqual(batch.counts,{printed:3,sold:0,void:0});assert.equal(batch.agentId,f.agent);
  const replay=await f.call('POST','/v1/admin/voucher-cards/batches',batchBody,'admin',key);assert.equal(replay.statusCode,200);assert.equal(replay.json().batch.id,batch.id);
  assert.equal((await f.call('POST','/v1/admin/voucher-cards/batches',{...batchBody,quantity:4},'admin',key)).json().error,'idempotency_conflict');
  assert.equal(created.body.match(/[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}/),null,'creating a batch never returns codes');
  const listed=(await f.call('GET','/v1/admin/voucher-cards/batches')).json().batches;assert.ok(listed.some(item=>item.id===batch.id));
  assert.equal((await f.call('GET',`/v1/admin/voucher-cards/batches/${batch.id}/sheet`,undefined,'agent')).statusCode,403);
  const sheet=(await f.call('GET',`/v1/admin/voucher-cards/batches/${batch.id}/sheet`)).json();
  assert.equal(sheet.cards.length,3);assert.deepEqual(sheet.cards.map(card=>card.serial),[1,2,3].map(n=>`${batch.label}-00${n}`));
  const [first,second,third]=sheet.cards.map(card=>card.code);assert.ok(sheet.cards.every(card=>/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/.test(card.code)));
  assert.equal(new Set([first,second,third]).size,3);
  // A printed card cannot be redeemed, and says so.
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:first},'customer')).json().error,'card_not_activated');
  // Agents look a card up before taking cash; another agent cannot use this agent's card.
  const looked=(await f.call('POST','/v1/staff/voucher-cards/lookup',{code:first.replaceAll('-',' ')},'agent')).json();
  assert.deepEqual({serial:looked.serial,state:looked.state,bundleId:looked.bundleId,priceMinor:looked.priceMinor,currency:looked.currency},{serial:`${batch.label}-001`,state:'printed',bundleId:'mini',priceMinor:50,currency:'USD'});
  assert.equal(looked.code,undefined);
  assert.equal((await f.call('POST','/v1/staff/voucher-cards/lookup',{code:first},'other')).json().error,'card_other_agent');
  assert.equal((await f.call('POST','/v1/staff/voucher-cards/lookup',{code:'ABCD-EFGH-JKLM-NPQR'},'agent')).statusCode,404);
  assert.equal((await f.call('POST','/v1/staff/voucher-cards/lookup',{code:'not a code'},'agent')).statusCode,400);
  // Activation is an ordinary cash sale: stock, shift and exact cash still apply.
  const sale=(code,extra={})=>({siteId:f.site,bundleId:'mini',delivery:'card',cardCode:code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'},...extra});
  assert.equal((await f.call('POST','/v1/staff/sales',sale(first),'agent')).json().error,'out_of_stock');
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,bundleId:'mini',quantity:2,reason:'Stock for the printed card sheet'})).statusCode,201);
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.otherAgent,bundleId:'mini',quantity:1,reason:'Stock for the other agent'})).statusCode,201);
  for(const bad of [sale('ABCD'),sale(first,{pairingCode:'ABCDEFGHJK'}),sale(first,{phone:'263771234567'}),{...sale(first),delivery:'paper'}])
   assert.equal((await f.call('POST','/v1/staff/sales',bad,'agent')).json().error,'invalid_sale');
  assert.equal((await f.call('POST','/v1/staff/sales',sale(first,{payment:{method:'cash',confirmed:true,amountMinor:40,currency:'USD'}}),'agent')).json().error,'cash_amount_mismatch');
  assert.equal((await f.call('POST','/v1/staff/sales',sale(first,{bundleId:'flex',payment:{method:'cash',confirmed:true,amountMinor:100,currency:'USD'}}),'agent')).json().error,'card_bundle_mismatch');
  assert.equal((await f.call('POST','/v1/staff/sales',sale(first),'other')).json().error,'card_other_agent');
  assert.equal((await f.call('POST','/v1/staff/sales',sale('ABCD-EFGH-JKLM-NPQR'),'agent')).json().error,'card_not_found');
  const saleKey=randomUUID(),[activated,racing]=await Promise.all([f.call('POST','/v1/staff/sales',sale(first),'agent',saleKey),f.call('POST','/v1/staff/sales',sale(first),'agent')]);
  assert.equal(activated.statusCode,201,activated.body);assert.equal(activated.json().sale.delivery,'card');assert.deepEqual(activated.json().card,{serial:`${batch.label}-001`});
  assert.equal(racing.json().error,'card_already_sold','a second scan of the same card cannot sell it twice');
  assert.equal(activated.body.includes(first),false);
  const again=await f.call('POST','/v1/staff/sales',sale(first),'agent',saleKey);assert.equal(again.statusCode,200);assert.equal(again.json().replayed,true);
  assert.equal((await f.call('POST','/v1/staff/sales',sale(second),'agent',saleKey)).json().error,'idempotency_conflict');
  assert.equal((await f.pool.query('SELECT quantity FROM agent_stock WHERE agent_id=$1 AND bundle_id=$2',[f.agent,'mini'])).rows[0].quantity,1,'one card, one stock unit');
  const saleId=activated.json().sale.id;
  assert.deepEqual((await f.pool.query('SELECT channel,paired_customer_id FROM agent_sale_deliveries WHERE sale_id=$1',[saleId])).rows[0],{channel:'card',paired_customer_id:null});
  assert.equal((await f.pool.query('SELECT count(*)::integer AS count FROM paid_invoices WHERE sale_id=$1',[saleId])).rows[0].count,1);
  assert.equal((await f.call('GET',`/v1/staff/sales/${saleId}/receipt`,undefined,'agent')).json().receipt.voucher.code,first,'the sale issues the code printed on the card');
  assert.equal((await f.call('POST','/v1/staff/voucher-cards/lookup',{code:first},'agent')).json().state,'sold');
  // The customer redeems the printed code once.
  const redeemed=await f.call('POST','/v1/vouchers/redeem',{code:first},'customer');assert.equal(redeemed.statusCode,200,redeemed.body);
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:first},'customer2')).json().error,'invalid_or_used');
  // A reprint never shows a sold card's code; voiding keeps sold cards sold.
  const reprint=(await f.call('GET',`/v1/admin/voucher-cards/batches/${batch.id}/sheet`)).json();
  assert.deepEqual(reprint.cards.map(card=>[card.state,card.code===null]),[['sold',true],['printed',false],['printed',false]]);
  assert.equal((await f.call('POST',`/v1/admin/voucher-cards/batches/${batch.id}/void`,{reason:'short'})).json().error,'invalid_card_void');
  const voided=(await f.call('POST',`/v1/admin/voucher-cards/batches/${batch.id}/void`,{reason:'Sheet two was lost at the site',numbers:[1,2]})).json();
  assert.equal(voided.voided,1);assert.deepEqual(voided.batch.counts,{printed:1,sold:1,void:1});
  assert.equal((await f.call('POST','/v1/staff/sales',sale(second),'agent')).json().error,'card_void');
  assert.equal((await f.call('POST','/v1/vouchers/redeem',{code:second},'customer')).json().error,'invalid_or_used');
  assert.equal((await f.call('GET',`/v1/admin/voucher-cards/batches/${batch.id}/sheet`)).json().cards[1].code,null);
  assert.equal((await f.call('POST',`/v1/admin/voucher-cards/batches/${batch.id}/void`,{reason:'Retire the rest of this sheet'})).json().voided,1);
  assert.equal((await f.call('POST','/v1/staff/voucher-cards/lookup',{code:third},'agent')).json().state,'void');
  // An unassigned batch can be activated by any approved agent.
  const open=(await f.call('POST','/v1/admin/voucher-cards/batches',{bundleId:'mini',quantity:1,reason:'Cards for any agent at Lawfield'})).json().batch;assert.equal(open.agentId,null);
  const openCode=(await f.call('GET',`/v1/admin/voucher-cards/batches/${open.id}/sheet`)).json().cards[0].code;
  assert.equal((await f.call('POST','/v1/staff/sales',sale(openCode),'other')).statusCode,201);
  const audit=(await f.pool.query("SELECT action FROM commerce_audit WHERE actor_id=$1 AND action LIKE 'voucher_cards.%' ORDER BY created_at",[f.admin])).rows.map(row=>row.action);
  assert.deepEqual(audit,['voucher_cards.print','voucher_cards.void','voucher_cards.void','voucher_cards.print']);
 }finally{await f.cleanup();}
});

async function stockOf(f,agentId=f.agent) {
 return Object.fromEntries((await f.pool.query('SELECT bundle_id,quantity FROM agent_stock WHERE agent_id=$1 ORDER BY bundle_id',[agentId])).rows.map(row=>[row.bundle_id,row.quantity]));
}
test('every card batch stays reachable behind a cursor, and a page without one still gets the newest hundred',{skip:!url},async()=>{
 const f=await setup({shifts:false});
 try{
  const path='/v1/admin/voucher-cards/batches',older=Array.from({length:102},()=>randomUUID()),letters='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  // They share one time, so only the id tells which comes first.
  await f.pool.query(`INSERT INTO voucher_card_batches(id,actor_id,request_key,request_hash,bundle_id,quantity,label,reason,created_at)
    SELECT id,$3,gen_random_uuid(),sha256(label::bytea),'mini',1,label,'Cards for the paging check',now()-interval '1 day'
    FROM unnest($1::uuid[],$2::text[]) AS u(id,label)`,[older,older.map((_,n)=>`QA${letters[n>>5]}${letters[n&31]}`),f.admin]);
  const newest=(await f.call('POST',path,{bundleId:'mini',quantity:1,reason:'The newest batch of this check'})).json().batch;
  const first=(await f.call('GET',path)).json();assert.equal(first.batches.length,100);assert.ok(first.batches.some(batch=>batch.id===newest.id));assert.equal(first.nextCursor,first.batches.at(-1).id);
  const rest=(await f.call('GET',`${path}?before=${first.nextCursor}`)).json();
  const mine=[...first.batches,...rest.batches].map(batch=>batch.id).filter(id=>older.includes(id));
  assert.deepEqual(mine,[...older].sort().reverse());assert.equal(rest.nextCursor,null);
  assert.equal((await f.call('GET',`${path}?before=nope`)).statusCode,400);assert.equal((await f.call('GET',`${path}?before=${first.nextCursor}`,undefined,'agent')).statusCode,403);
 }finally{await f.cleanup();}
});

test('a new site needs a name no other site has, while the repeat of a lost answer still succeeds',{skip:!url},async()=>{
 const f=await setup({shifts:false}),name=`Mbare ${f.site.slice(0,8)} Hall`,first=randomUUID();
 try{
  const add=(id,value)=>f.call('POST','/v1/admin/sites',{id,name:value});
  assert.equal((await add(first,name)).statusCode,201);assert.equal((await add(first,name)).statusCode,200);
  for(const same of [name,` ${name.toUpperCase().replace(/ /g,'  ')} `]){
   const second=randomUUID(),result=await add(second,same);assert.equal(result.statusCode,409);assert.equal(result.json().error,'site_name_taken');
   assert.equal((await f.pool.query('SELECT 1 FROM sales_locations WHERE id=$1',[second])).rowCount,0);
  }
  assert.equal((await add(first,`${name} two`)).json().error,'idempotency_conflict');
 }finally{await f.pool.query('DELETE FROM sales_locations WHERE id=$1',[first]);await f.cleanup();}
});

test('several bundles are given to an agent in one request that commits once or not at all',{skip:!url},async()=>{
 const f=await setup(),path='/v1/admin/inventory/allocations';
 try{
  assert.equal((await f.call('GET','/v1/capabilities')).json().stockReturns,true);
  const body={agentId:f.agent,items:[{bundleId:'mini',quantity:2},{bundleId:'flex',quantity:3}],reason:'Weekly stock for this agent'},key=randomUUID();
  assert.equal((await f.call('POST',path,body,'agent')).statusCode,403);
  for(const bad of [{items:[]},{items:'mini'},{items:[null]},{items:[{bundleId:'mini',quantity:0}]},{items:[{bundleId:'mini',quantity:1},{bundleId:'mini',quantity:2}]},{items:Array.from({length:51},(_,n)=>({bundleId:`b${n}`,quantity:1}))},{bundleId:'mini',quantity:1}])
   assert.equal((await f.call('POST',path,{...body,...bad})).json().error,'invalid_allocation');
  const responses=await Promise.all(Array.from({length:5},()=>f.call('POST',path,body,'admin',key)));
  assert.ok(responses.every(response=>[200,201].includes(response.statusCode)),responses[0].body);
  assert.equal(responses.filter(response=>response.statusCode===201).length,1);
  const {items}=responses[0].json();
  assert.deepEqual(items.map(({bundleId,quantity})=>({bundleId,quantity})),[{bundleId:'flex',quantity:3},{bundleId:'mini',quantity:2}]);
  assert.ok(responses.every(response=>JSON.stringify(response.json().items)===JSON.stringify(items)));
  assert.deepEqual(await stockOf(f),{flex:3,mini:2});
  // The saved request is recognised in any order, and never as another request.
  const again=await f.call('POST',path,{...body,items:[...body.items].reverse()},'admin',key);
  assert.equal(again.statusCode,200);assert.equal(again.json().replayed,true);
  for(const changed of [{...body,items:[{bundleId:'mini',quantity:2}]},{...body,items:[{bundleId:'mini',quantity:2},{bundleId:'flex',quantity:4}]},{...body,agentId:f.otherAgent},{...body,reason:'Another reason for the stock'},{agentId:f.agent,bundleId:'flex',quantity:3,reason:body.reason}])
   assert.equal((await f.call('POST',path,changed,'admin',key)).json().error,'idempotency_conflict');
  const missing=await f.call('POST',path,{...body,items:[{bundleId:'flex',quantity:1},{bundleId:'not-published',quantity:1}]});
  assert.equal(missing.statusCode,409);assert.deepEqual(missing.json(),{error:'site_or_bundle_unavailable',bundleId:'not-published'});
  assert.deepEqual(await stockOf(f),{flex:3,mini:2});
  // The single form keeps its answer, and its key cannot be reused for a list.
  const singleKey=randomUUID(),single=await f.call('POST',path,{agentId:f.agent.toUpperCase(),bundleId:'mini',quantity:1,reason:body.reason},'admin',singleKey);
  assert.equal(single.statusCode,201,single.body);assert.deepEqual(Object.keys(single.json()).sort(),['allocationId','replayed']);
  assert.equal((await f.call('POST',path,{...body,items:[{bundleId:'mini',quantity:1}]},'admin',singleKey)).json().error,'idempotency_conflict');
  assert.deepEqual(await stockOf(f),{flex:3,mini:3});
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM commerce_audit WHERE actor_id=$1 AND action='inventory.allocate'",[f.admin])).rows[0].n,3);
 }finally{await f.cleanup();}
});
test('stock is taken back once, never below zero, and also after an agent has left',{skip:!url},async()=>{
 const f=await setup(),path='/v1/admin/inventory/returns',reason='Typed two hundred instead of twenty',bundleId=`return-${randomUUID().slice(0,8)}`;
 try{
  const give=(items)=>f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,items,reason:'Stock before taking some back'});
  assert.equal((await give([{bundleId:'mini',quantity:20},{bundleId:'flex',quantity:2}])).statusCode,201);
  const body={agentId:f.agent,bundleId:'mini',quantity:18,reason},key=randomUUID();
  assert.equal((await f.app.inject({method:'POST',url:path,headers:{origin},payload:body})).statusCode,401);
  for(const who of ['agent','support'])assert.equal((await f.call('POST',path,body,who)).statusCode,403);
  const verified=f.staff.admin.mfaVerifiedAt;f.staff.admin.mfaVerifiedAt=new Date(Date.now()-600_000).toISOString();
  assert.equal((await f.call('POST',path,body)).statusCode,428);f.staff.admin.mfaVerifiedAt=verified;
  for(const bad of [{quantity:0},{quantity:1.5},{quantity:-1},{reason:'short'},{agentId:'nope'},{items:[{bundleId:'mini',quantity:1}]}])assert.equal((await f.call('POST',path,{...body,...bad})).json().error,'invalid_return');
  assert.deepEqual((await f.call('POST',path,{...body,quantity:21})).json(),{error:'insufficient_stock',bundleId:'mini'});
  assert.equal((await f.call('POST',path,{...body,agentId:f.otherAgent,quantity:1})).json().error,'insufficient_stock');
  // One bundle that is short leaves the whole list untouched.
  assert.deepEqual((await f.call('POST',path,{agentId:f.agent,items:[{bundleId:'flex',quantity:2},{bundleId:'mini',quantity:21}],reason})).json(),{error:'insufficient_stock',bundleId:'mini'});
  assert.deepEqual(await stockOf(f),{flex:2,mini:20});
  // The agent has left: taking stock back does not ask whether they may sell.
  f.staff.agent.status='disabled';
  const taken=await Promise.all(Array.from({length:4},()=>f.call('POST',path,body,'admin',key)));
  assert.ok(taken.every(response=>[200,201].includes(response.statusCode)),taken[0].body);assert.equal(taken.filter(response=>response.statusCode===201).length,1);
  assert.equal(new Set(taken.map(response=>response.json().returnId)).size,1);
  assert.deepEqual(await stockOf(f),{flex:2,mini:2});
  assert.equal((await f.call('POST',path,{...body,quantity:1},'admin',key)).json().error,'idempotency_conflict');
  // One key names one request, so a return is never answered as an allocation.
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',body,'admin',key)).json().error,'idempotency_conflict');
  const last=await Promise.all([1,2].map(()=>f.call('POST',path,{...body,quantity:2})));
  assert.deepEqual(last.map(response=>response.statusCode).sort(),[201,409]);
  const list=await f.call('POST',path,{agentId:f.agent,items:[{bundleId:'flex',quantity:1}],reason});
  assert.equal(list.statusCode,201,list.body);assert.deepEqual(list.json().items.map(({bundleId:id,quantity})=>[id,quantity]),[['flex',1]]);
  assert.deepEqual(await stockOf(f),{flex:1,mini:0});
  const audit=(await f.pool.query("SELECT reason,details FROM commerce_audit WHERE actor_id=$1 AND action='inventory.return' ORDER BY created_at",[f.admin])).rows;
  assert.deepEqual(audit.map(row=>[row.reason,row.details.agentId,row.details.bundleId,row.details.quantity]),[[reason,f.agent,'mini',18],[reason,f.agent,'mini',2],[reason,f.agent,'flex',1]]);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM inventory_allocations WHERE agent_id=$1 AND kind='return'",[f.agent])).rows[0].n,3);
  // Stock of a bundle that is no longer sold can still be taken back.
  f.staff.agent.status='approved';
  assert.equal((await f.call('POST','/v1/admin/bundles',{id:bundleId,priceMinor:100,currency:'USD',byteLimit:'1000000',validitySeconds:86400,published:true,reason:'Bundle withdrawn while in stock'})).statusCode,201);
  assert.equal((await give([{bundleId,quantity:1}])).statusCode,201);
  await f.pool.query('UPDATE bundle_versions SET published=false WHERE id=$1',[bundleId]);
  assert.equal((await give([{bundleId,quantity:1}])).json().error,'site_or_bundle_unavailable');
  assert.equal((await f.call('POST',path,{agentId:f.agent,bundleId,quantity:1,reason})).statusCode,201);
  assert.equal((await stockOf(f))[bundleId],0);
 }finally{
  await f.pool.query('DELETE FROM inventory_allocations WHERE bundle_id=$1',[bundleId]);await f.pool.query('DELETE FROM agent_stock WHERE bundle_id=$1',[bundleId]);
  await f.pool.query('DELETE FROM bundle_versions WHERE id=$1',[bundleId]);await f.cleanup();
 }
});
test('staff find a sale by card, invoice, reference or address only inside their own role and sites',{skip:!url},async()=>{
 const f=await setup(),orderId=randomUUID(),digitalId=randomUUID();
 try{
  assert.equal((await f.call('GET','/v1/capabilities')).json().salesSearch,true);
  for(const agentId of [f.agent,f.otherAgent])assert.equal((await f.call('POST','/v1/admin/inventory/allocations',{agentId,bundleId:'mini',quantity:3,reason:'Stock for the sales search'})).statusCode,201);
  // An unassigned batch: either agent may sell one of its cards.
  const batch=(await f.call('POST','/v1/admin/voucher-cards/batches',{bundleId:'mini',quantity:3,reason:'Cards for the sales search'})).json().batch;
  const codes=(await f.call('GET',`/v1/admin/voucher-cards/batches/${batch.id}/sheet`)).json().cards.map(card=>card.code);
  const payment={method:'cash',confirmed:true,amountMinor:50,currency:'USD'};
  const sell=async(body,who)=>{const sold=await f.call('POST','/v1/staff/sales',{bundleId:'mini',payment,...body},who);assert.equal(sold.statusCode,201,sold.body);return sold.json();};
  const mine=await sell({siteId:f.site,delivery:'card',cardCode:codes[0],invoiceDelivery:{channel:'email',recipient:'First.Buyer@example.invalid'}},'agent');
  const theirs=await sell({siteId:f.otherSite,delivery:'card',cardCode:codes[1],invoiceDelivery:{channel:'email',recipient:'second.buyer@example.invalid'}},'other');
  const paper=await sell({siteId:f.site,delivery:'paper'},'agent');
  assert.equal(mine.sale.cardSerial,`${batch.label}-001`);assert.deepEqual(mine.card,{serial:`${batch.label}-001`});
  assert.equal(Object.hasOwn(paper.sale,'cardSerial'),false);
  assert.equal((await f.call('GET',`/v1/staff/sales/${mine.sale.id}/receipt`,undefined,'agent')).json().receipt.sale.cardSerial,`${batch.label}-001`);
  const list=(await f.call('GET','/v1/staff/sales',undefined,'agent')).json().sales;
  assert.deepEqual(list.map(sale=>[sale.id,sale.cardSerial]),[[paper.sale.id,undefined],[mine.sale.id,`${batch.label}-001`]]);

  const search=(value,who='admin',list='sales',page={})=>f.call('POST',`/v1/staff/${list}/search`,{search:value,...page},who);
  const found=async(...args)=>{const response=await search(...args);assert.equal(response.statusCode,200,response.body);return (response.json().sales??response.json().invoices.map(invoice=>({id:invoice.saleId??invoice.orderId}))).map(sale=>sale.id);};
  const short=mine.invoice.number.replace(/^PFI-0*/,'pfi ');
  for(const value of [`${batch.label}-001`,` ${batch.label.toLowerCase()} 1`,mine.invoice.number,short,mine.sale.id,mine.sale.id.toUpperCase()]){
   for(const who of ['admin','agent','support'])assert.deepEqual(await found(value,who),[mine.sale.id],`${who}: ${value}`);
   assert.deepEqual(await found(value,'other'),[],'another agent never sees the sale');
   assert.deepEqual(await found(value,'agent','invoices'),[mine.sale.id]);assert.deepEqual(await found(value,'other','invoices'),[]);
   // The answer itself says what was bought, so nobody has to open the invoice for it.
   const {bundle}=(await search(value,'agent','invoices')).json().invoices[0];assert.equal(bundle.bundleId,mine.sale.bundleId);assert.equal(bundle.allowanceType,mine.sale.allowanceType??'metered');
   assert.equal(bundle.byteLimit,mine.sale.byteLimit);assert.equal(bundle.validitySeconds,mine.sale.validitySeconds);
  }
  // Support reads only its own site; an unsold card has no sale to show.
  assert.deepEqual(await found(`${batch.label}-002`,'support'),[]);assert.deepEqual(await found(`${batch.label}-002`),[theirs.sale.id]);
  assert.deepEqual(await found(`${batch.label}-003`),[]);assert.deepEqual(await found(randomUUID()),[]);
  // Only an administrator may ask by address, and the answer never repeats one.
  const byAddress=await search('first.buyer@EXAMPLE.invalid');
  assert.deepEqual(byAddress.json().sales.map(sale=>sale.id),[mine.sale.id]);assert.equal(byAddress.body.toLowerCase().includes('buyer@'),false);assert.equal(byAddress.json().searchIncomplete,undefined);
  assert.deepEqual(await found('second.buyer@example.invalid','admin','invoices'),[theirs.sale.id]);assert.deepEqual(await found('nobody@example.invalid'),[]);
  for(const [who,listName] of [['agent','sales'],['support','sales'],['agent','invoices']]){const refused=await search('first.buyer@example.invalid',who,listName);assert.equal(refused.statusCode,403);assert.equal(refused.json().error,'forbidden');}
  for(const listName of ['sales','invoices'])for(const value of ['hello',' ','buyer@'])assert.equal((await search(value,'admin',listName)).json().error,'invalid_search');
  // The search page works like the list, and a page from elsewhere cannot use it.
  const all=await search(mine.sale.id,'admin','sales',{limit:1});assert.deepEqual([all.json().hasMore,all.json().nextOffset],[false,null]);assert.deepEqual((await search(mine.sale.id,'admin','sales',{limit:1,offset:1})).json().sales,[]);
  assert.equal((await f.call('POST','/v2/staff/sales/search',{search:mine.sale.id})).json().sales[0].id,mine.sale.id);
  for(const listName of ['sales','invoices']){
   assert.equal((await f.call('POST',`/v1/staff/${listName}/search`,{})).statusCode,400);
   assert.equal((await f.app.inject({method:'POST',url:`/v1/staff/${listName}/search`,headers:{origin:'https://elsewhere.invalid',cookie:'staff=admin'},payload:{search:mine.sale.id}})).json().error,'origin_rejected');
   // Not part of the web address: a list request with a search is not answered as one.
   assert.notDeepEqual((await f.call('GET',`/v1/staff/${listName}?search=${mine.sale.id}`)).json(),(await search(mine.sale.id,'admin',listName)).json());
  }
  // An address that can no longer be read is reported, not passed off as no sale.
  await f.pool.query("UPDATE invoice_deliveries SET key_id='retired' WHERE invoice_id=$1",[theirs.invoice.id]);
  const unread=(await search('second.buyer@example.invalid')).json();assert.deepEqual(unread.sales,[]);assert.equal(unread.searchIncomplete,true);
  // A card payment has no agent sale. The administrator finds its invoice.
  await f.pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode) SELECT $1,$2,$3,id,price_minor,currency,byte_limit,validity_seconds,'payment_confirmed',now(),'checkout' FROM bundle_versions WHERE id='mini'",[orderId,f.customer,randomUUID()]);
  const number=`PFI-${String((await f.pool.query("SELECT nextval('paid_invoice_number_seq')::text AS serial")).rows[0].serial).padStart(10,'0')}`;
  await f.pool.query("INSERT INTO paid_invoices(id,number,source_type,order_id,customer_id,issued_at,paid_at,currency,total_minor,simulation,snapshot) VALUES($1,$2,'digital',$3,$4,now(),now(),'USD',50,true,'{}')",[digitalId,number,orderId,f.customer]);
  await f.pool.query("INSERT INTO invoice_deliveries(invoice_id,channel) VALUES($1,'download')",[digitalId]);
  for(const value of [number,orderId]){assert.deepEqual(await found(value,'admin','invoices'),[orderId]);assert.deepEqual(await found(value,'agent','invoices'),[]);assert.deepEqual(await found(value),[]);}

  // A sold card names its sale only to its seller and to an administrator.
  const lookup=async(code,who)=>(await f.call('POST','/v1/staff/voucher-cards/lookup',{code},who)).json();
  for(const who of ['agent','admin']){
   const card=await lookup(codes[0],who);assert.equal(card.state,'sold');
   assert.deepEqual(card.sale,{id:mine.sale.id,agentId:f.agent,siteId:f.site,siteName:'Test site one',soldAt:mine.sale.soldAt});
  }
  const others=await lookup(codes[0],'other');assert.equal(others.state,'sold');assert.equal(Object.hasOwn(others,'sale'),false);
  assert.equal(Object.hasOwn(await lookup(codes[2],'admin'),'sale'),false);
 }finally{
  await cleanupInvoiceEvidence(f.pool,{orderIds:[orderId]});await f.pool.query('DELETE FROM purchase_orders WHERE id=$1',[orderId]);await f.cleanup();
 }
});
test('the day total counts cash, returns and differences on their own local day',{skip:!url},async()=>{
 const f=await setup({shifts:false}),path='/v1/admin/cash-day';
 try{
  assert.equal((await f.call('GET','/v1/capabilities')).json().cashDay,true);
  assert.equal((await f.app.inject({url:path})).statusCode,401);
  for(const who of ['agent','support'])assert.equal((await f.call('GET',path,undefined,who)).statusCode,403);
  for(const date of ['yesterday','2001-02-30','2001-3-5','0000-01-01'])assert.equal((await f.call('GET',`${path}?date=${date}`)).statusCode,400);
  const shift=async(agentId,siteId,openedAt,openingMinor=0)=>{const id=randomUUID();await f.pool.query("INSERT INTO cash_shifts(id,agent_id,site_id,currency,request_key,opening_minor,opened_at) VALUES($1,$2,$3,'USD',$4,$5,$6)",[id,agentId,siteId,randomUUID(),openingMinor,openedAt]);return id;};
  const sale=async(shiftId,agentId,siteId,soldAt)=>{const id=randomUUID();await f.pool.query(`INSERT INTO agent_sales
    (id,agent_id,site_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,start_by,payment_method,cash_received_minor,cash_confirmed_at,shift_id,sold_at)
    VALUES($1,$2,$3,$4,'mini',50,'USD',2000000000,259200,$5::timestamptz+interval '30 days','cash',50,$5,$6,$5)`,[id,agentId,siteId,randomUUID(),soldAt,shiftId]);return id;};
  const close=(id,closedAt,counted,expected)=>f.pool.query("UPDATE cash_shifts SET closed_at=$2,close_key=$3,counted_minor=$4,expected_minor=$5,close_note='Counted the drawer' WHERE id=$1",[id,closedAt,randomUUID(),counted,expected]);
  // Midnight in Harare is 22:00 UTC.
  const main=await shift(f.agent,f.site,'2001-03-04T06:00:00Z',1000);
  const early=await sale(main,f.agent,f.site,'2001-03-04T21:59:59Z');
  await sale(main,f.agent,f.site,'2001-03-04T22:00:00Z');await sale(main,f.agent,f.site,'2001-03-05T21:59:59Z');
  await sale(main,f.agent,f.site,'2001-03-05T22:00:00Z');
  await f.pool.query(`INSERT INTO cash_refunds(id,sale_id,requested_by,request_key,reason,state,decided_by,decision_key,decision_note,decided_at,reserved_by,reserve_key,reserved_at,payout_shift_id,paid_by,payout_key,paid_at)
   VALUES($1,$2,$3,$4,'Returned the next day','paid',$5,$6,'Checked the unused sale','2001-03-05T08:00:00Z',$3,$7,'2001-03-05T08:00:00Z',$8,$3,$9,'2001-03-05T08:05:00Z')`,[randomUUID(),early,f.agent,randomUUID(),f.admin,randomUUID(),randomUUID(),main,randomUUID()]);
  await close(main,'2001-03-05T21:00:00Z',1120,1150);
  const second=await shift(f.agent,f.otherSite,'2001-03-05T06:00:00Z');await close(second,'2001-03-05T20:00:00Z',20,0);
  const open=await shift(f.otherAgent,f.site,'2001-03-05T09:00:00Z');await sale(open,f.otherAgent,f.site,'2001-03-05T10:00:00Z');

  const day=async date=>{const response=await f.call('GET',`${path}?date=${date}`);assert.equal(response.statusCode,200,response.body);return response.json();};
  const none={currency:'USD',saleCount:0,salesMinor:'0',refundCount:0,refundsMinor:'0',netMinor:'0',uncountedMinor:'0',shortMinor:'0',overMinor:'0',closedShifts:0,openShifts:0,openSince:null};
  const total=await day('2001-03-05'),openSince='2001-03-05T09:00:00+00:00',at=value=>value&&Date.parse(value);
  assert.equal(total.date,'2001-03-05');assert.equal(total.timeZone,'Africa/Harare');
  // A short count and an over count are both shown, never set against each other.
  assert.deepEqual(total.totals.map(row=>({...row,openSince:at(row.openSince)})),[{...none,saleCount:3,salesMinor:'150',refundCount:1,refundsMinor:'50',netMinor:'100',uncountedMinor:'50',shortMinor:'30',overMinor:'20',closedShifts:2,openShifts:1,openSince:at(openSince)}]);
  const row=(agentId,siteId)=>{const {siteName,...entry}=total.entries.find(item=>item.agentId===agentId&&item.siteId===siteId);assert.ok(siteName.startsWith('Test site'));return {...entry,openSince:at(entry.openSince)};};
  assert.equal(total.entries.length,3);
  assert.deepEqual(row(f.agent,f.site),{...none,siteId:f.site,agentId:f.agent,saleCount:2,salesMinor:'100',refundCount:1,refundsMinor:'50',netMinor:'50',shortMinor:'30',closedShifts:1});
  assert.deepEqual(row(f.agent,f.otherSite),{...none,siteId:f.otherSite,agentId:f.agent,overMinor:'20',closedShifts:1});
  assert.deepEqual(row(f.otherAgent,f.site),{...none,siteId:f.site,agentId:f.otherAgent,saleCount:1,salesMinor:'50',netMinor:'50',uncountedMinor:'50',openShifts:1,openSince:at(openSince)});
  // The refund does not lower the day of the sale, and an open shift is not listed before it began.
  assert.deepEqual((await day('2001-03-04')).totals,[{...none,saleCount:1,salesMinor:'50',netMinor:'50'}]);
  const next=(await day('2001-03-06')).totals[0];assert.equal(next.salesMinor,'50');assert.equal(next.openShifts,1);
  assert.deepEqual(await day('2001-03-01'),{date:'2001-03-01',timeZone:'Africa/Harare',totals:[],entries:[]});
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Harare'}).format(new Date()),before=today(),current=(await f.call('GET',path)).json();
  assert.ok([before,today()].includes(current.date));
 }finally{await f.cleanup();}
});
test('a blocked customer and the administrator read the same purchase details',{skip:!url},async()=>{
 const f=await setup(),grant=randomUUID();
 try{
  assert.equal((await f.call('POST','/v1/admin/inventory/allocations',{agentId:f.agent,bundleId:'mini',quantity:1,reason:'Stock for the blocked session'})).statusCode,201);
  const batch=(await f.call('POST','/v1/admin/voucher-cards/batches',{bundleId:'mini',agentId:f.agent,quantity:1,reason:'Card for the blocked session'})).json().batch;
  const code=(await f.call('GET',`/v1/admin/voucher-cards/batches/${batch.id}/sheet`)).json().cards[0].code;
  const sold=(await f.call('POST','/v1/staff/sales',{siteId:f.site,bundleId:'mini',delivery:'card',cardCode:code,payment:{method:'cash',confirmed:true,amountMinor:50,currency:'USD'}},'agent')).json();
  const {entitlementId}=(await f.call('POST','/v1/vouchers/redeem',{code},'customer')).json();
  assert.equal(Object.hasOwn((await f.call('GET','/v1/usage',undefined,'customer')).json().hold,'reference'),false);
  await f.pool.query("INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,generation,state,reserved_bytes,deadline) VALUES($1,$2,$3,$4,$5,$6,'uncertain',1000,now()+interval '1 minute')",[grant,f.customer,entitlementId,f.site,randomUUID(),randomUUID()]);
  await f.pool.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'usage_after_final_stop')",[f.customer,grant]);
  const {hold}=(await f.call('GET','/v1/usage',undefined,'customer')).json();
  assert.equal(hold.active,true);assert.equal(hold.reference.bundleId,'mini');assert.equal(hold.reference.invoiceNumber,sold.invoice.number);assert.equal(hold.reference.cardSerial,`${batch.label}-001`);
  const review=(await f.call('GET','/v1/admin/network/reviews?limit=100')).json().reviews.find(row=>row.id===grant);
  assert.deepEqual({bundleId:review.bundleId,purchasedAt:Date.parse(review.purchasedAt),invoiceNumber:review.invoiceNumber,cardSerial:review.cardSerial},{...hold.reference,purchasedAt:Date.parse(hold.reference.purchasedAt)});
  // Another customer never receives it.
  assert.equal((await f.call('GET','/v1/usage',undefined,'customer2')).body.includes(batch.label),false);
 }finally{await f.pool.query('DELETE FROM network_account_holds WHERE grant_id=$1',[grant]);await f.cleanup();}
});
