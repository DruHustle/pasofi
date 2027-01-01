import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {jwtVerify} from 'jose';
import pg from 'pg';
import {buildApp} from '../dist/app.js';
import {EcoCashManualAdapter,ecocashManualConfiguration} from '../dist/ecocash-manual.js';
import {createPaymentMaintenance,processPaymentReconciliation} from '../dist/payment-reconciliation.js';
import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';

const url=process.env.PAMOFI_TEST_DATABASE_URL,origin='http://localhost:5173';
const identitySecret='test_identity_secret_at_least_32_bytes';
let serial=0;
// Synthetic, unique per use: codes stay unique across the whole database.
const newCode=()=>`PP261226.${String(1000+(++serial)).slice(-4)}.P${randomBytes(4).readUInt32BE(0).toString().padStart(10,'2').slice(0,9)}`;

async function setup(changes={}){
 const pool=new pg.Pool({connectionString:url,max:12}),site=randomUUID(),bundle=`ecocash-${site.slice(0,8)}`;
 const customers={main:randomUUID(),other:randomUUID()};
 const staff=Object.fromEntries([['admin','admin'],['support','support'],['second','support'],['agent','agent']].map(([name,role])=>[name,{staffId:randomUUID(),role,siteIds:[site],version:1,mfaVerified:true,mfaVerifiedAt:new Date().toISOString()}]));
 // What identity answers before a guest pays, and how often it was asked.
 const others={status:200,body:{ended:0},asked:0};
 const server=createServer(async(req,res)=>{
  const send=(status,body={})=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  try{
   await jwtVerify((req.headers.authorization??'').replace(/^Bearer /,''),new TextEncoder().encode(identitySecret),{issuer:'prepaid-access',audience:'identity'});
   const cookie=req.headers.cookie??'';
   if(req.url==='/internal/v1/session'){const id=customers[/customer=(\w+)/.exec(cookie)?.[1]];return id?send(200,{customerId:id}):send(401);}
   if(req.url==='/internal/v1/guest-sessions/end-others'&&req.method==='POST'){others.asked++;return send(others.status,others.body);}
   if(req.url==='/internal/v1/staff/session'){const found=staff[/staff=(\w+)/.exec(cookie)?.[1]];return found?send(200,found):send(401);}
   return send(404);
  }catch{return send(401);}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const env={DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',IDENTITY_URL:`http://127.0.0.1:${server.address().port}`,INTERNAL_IDENTITY_SECRET:identitySecret,PUBLIC_ORIGIN:origin,
  PAMOFI_COMMERCE_ENABLED:'false',PAMOFI_PAYMENTS_ENABLED:'true',PAMOFI_PAYMENT_MODE:'sandbox',PAYMENT_RECONCILIATION_WORKER_ENABLED:'false',
  VOUCHER_DELIVERY_ACTIVE_KEY_ID:'v1',VOUCHER_DELIVERY_KEYS_JSON:JSON.stringify({v1:randomBytes(32).toString('base64')}),
  PAMOFI_ECOCASH_MANUAL_ENABLED:'true',PAMOFI_ECOCASH_MANUAL_NUMBER:'0770000001',PAMOFI_ECOCASH_MANUAL_NAME:'Synthetic Wallet',PAMOFI_ECOCASH_MANUAL_HOURS:'07:00-21:00',
  PAMOFI_ECOCASH_MANUAL_SITE_IDS_JSON:JSON.stringify([site]),...changes};
 const saved=Object.fromEntries([...Object.keys(env),'PAMOFI_PAYMENT_PROVIDER'].map(name=>[name,process.env[name]]));
 delete process.env.PAMOFI_PAYMENT_PROVIDER;Object.assign(process.env,env);
 await pool.query("INSERT INTO sales_locations(id,name,enabled) VALUES($1,$2,true)",[site,`EcoCash test ${site.slice(0,8)}`]);
 await pool.query("INSERT INTO bundle_versions(id,price_minor,currency,byte_limit,validity_seconds,published) VALUES($1,125,'USD',5000000000,604800,true)",[bundle]);
 let app=buildApp();const adapter=()=>new EcoCashManualAdapter(ecocashManualConfiguration(true),pool);
 const call=async(method,path,body,who='main',key=randomUUID(),extra={})=>{
  const response=await app.inject({method,url:path,headers:{origin,cookie:customers[who]?`customer=${who}`:`staff=${who}`,'idempotency-key':key,...extra},...(body===undefined?{}:{payload:body})});
  return {status:response.statusCode,body:response.body?response.json():null};
 };
 const ok=async(...args)=>{const result=await call(...args);assert.ok(result.status<300,`${args[0]} ${args[1]}: ${result.status} ${JSON.stringify(result.body)}`);return result.body;};
 const f={pool,site,bundle,customers,staff,others,adapter,call,ok,
  async restart(next){Object.assign(process.env,next);await app.close();app=buildApp();},
  async order(who='main',bundleId=bundle){return (await ok('POST','/v1/orders',{bundleId,mode:'checkout'},who)).order;},
  checkout:(order,who='main',key=randomUUID())=>call('POST',`/v1/orders/${order.id}/checkout`,{siteId:site,methodCode:'ECOCASH_MANUAL'},who,key),
  submit:(order,code,who='main')=>call('POST',`/v1/orders/${order.id}/ecocash-code`,{code},who),
  status:(order,who='main')=>ok('GET',`/v1/orders/${order.id}/status`,undefined,who),
  // Creates an order whose code is already waiting for a check.
  async waiting(who='main',code=newCode()){
   const order=await f.order(who),started=await f.checkout(order,who);assert.equal(started.status,200,JSON.stringify(started.body));
   const sent=await f.submit(order,code,who);assert.equal(sent.status,200,JSON.stringify(sent.body));
   return {order,code,id:started.body.attemptId};
  },
  confirm:(id,body={},who='support',key=randomUUID())=>call('POST',`/v1/staff/ecocash-payments/${id}/confirm`,{confirmed:true,submission:1,receivedMinor:125,...body},who,key),
  notFound:(id,reason='code_not_found',submission=1,who='support',key=randomUUID())=>call('POST',`/v1/staff/ecocash-payments/${id}/not-found`,{reason,submission},who,key),
  reverse:(id,body={},who='admin',key=randomUUID())=>call('POST',`/v1/admin/ecocash-payments/${id}/reverse`,{kind:'money_returned',note:'Returned to the customer in EcoCash',...body},who,key),
  count:async(table,orderId)=>(await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE order_id=$1`,[orderId])).rows[0].n,
  jobs:async id=>(await pool.query('SELECT state FROM payment_reconciliation_jobs WHERE attempt_id=$1',[id])).rows,
  async cleanup(){
   await app.close();await new Promise(resolve=>server.close(resolve));
   const ids=Object.values(customers),orders=(await pool.query('SELECT id FROM purchase_orders WHERE customer_id=ANY($1::uuid[])',[ids])).rows.map(row=>row.id);
   const attempts=(await pool.query('SELECT id FROM provider_payment_attempts WHERE order_id=ANY($1::uuid[])',[orders])).rows.map(row=>row.id);
   await pool.query('DELETE FROM commerce_audit WHERE actor_id=ANY($1::uuid[])',[Object.values(staff).map(item=>item.staffId)]);
   await pool.query('DELETE FROM payment_reconciliation_jobs WHERE attempt_id=ANY($1::uuid[])',[attempts]);
   await pool.query('DELETE FROM ecocash_manual_payments WHERE order_id=ANY($1::uuid[])',[orders]);
   await pool.query('DELETE FROM payment_reviews WHERE order_id=ANY($1::uuid[])',[orders]);
   await pool.query('DELETE FROM network_account_holds WHERE customer_id=ANY($1::uuid[])',[ids]);
   await pool.query('DELETE FROM access_grants WHERE customer_id=ANY($1::uuid[])',[ids]);
   await pool.query('DELETE FROM verified_charges WHERE order_id=ANY($1::uuid[])',[orders]);
   await pool.query('DELETE FROM purchase_entitlements WHERE customer_id=ANY($1::uuid[])',[ids]);
   await pool.query('DELETE FROM provider_payment_attempts WHERE order_id=ANY($1::uuid[])',[orders]);
   await cleanupInvoiceEvidence(pool,{orderIds:orders,customerIds:ids});
   await pool.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[orders]);
   await pool.query('DELETE FROM sales_locations WHERE id=$1',[site]);await pool.query('DELETE FROM bundle_versions WHERE id=$1',[bundle]);await pool.end();
   for(const [name,value] of Object.entries(saved))if(value===undefined)delete process.env[name];else process.env[name]=value;
  },
 };
 return f;
}
const run=(name,body,changes)=>test(name,{skip:!url},async()=>{const f=await setup(changes);try{await body(f);}finally{await f.cleanup();}});

run('a customer pays, support confirms and the bundle, receipt and audit record follow once',async f=>{
 const caps=await f.ok('GET','/v1/capabilities');assert.equal(caps.ecocashManual,true);assert.equal(caps.ecocashManualReview,true);
 const methods=await f.ok('GET',`/v1/payments/methods?siteId=${f.site}&bundleId=${f.bundle}`);
 // Apps from before Send Money read only `methods` and must not offer what they cannot finish.
 assert.deepEqual(methods.methods,[]);assert.equal(methods.unavailableReason,null);
 assert.deepEqual(methods.manualMethods,[{code:'ECOCASH_MANUAL',name:'EcoCash',currency:'USD',minMinor:50,maxMinor:50000}]);
 const order=await f.order(),key=randomUUID(),started=await f.checkout(order,'main',key);
 assert.equal(started.status,200,JSON.stringify(started.body));assert.equal(started.body.state,'pending');assert.equal(started.body.simulation,true);
 assert.deepEqual(started.body.ecocashManual,{state:'awaiting_code',amountMinor:125,currency:'USD',number:'0770000001',name:'Synthetic Wallet',open:true,hours:{from:'07:00',to:'21:00'},code:null,reason:null,submittedAt:null,submissionsLeft:5});
 // A repeated tap opens nothing new; the wait schedules no automatic check.
 assert.equal((await f.checkout(order,'main',key)).body.attemptId,started.body.attemptId);
 assert.equal((await f.checkout(order)).body.error,'payment_pending');
 assert.deepEqual(await f.jobs(started.body.attemptId),[]);
 assert.equal((await f.ok('GET','/v1/staff/ecocash-payments',undefined,'support')).payments.some(item=>item.orderId===order.id),false,'nothing to check before a code arrives');
 const code=newCode();
 assert.equal((await f.submit(order,code.toLowerCase())).body.ecocashManual.state,'to_check');
 assert.equal((await f.submit(order,code)).status,200,'sending the same code again changes nothing');
 assert.equal((await f.submit(order,newCode())).body.error,'ecocash_code_being_checked');
 assert.deepEqual(await f.jobs(started.body.attemptId),[],'a waiting code raises no failed checks');
 const listed=(await f.ok('GET','/v1/staff/ecocash-payments',undefined,'support')).payments.find(item=>item.orderId===order.id);
 assert.equal(listed.code,code);assert.equal(listed.amountMinor,125);assert.equal(listed.codeUsed,false);assert.equal(JSON.stringify(listed).includes(f.customers.main),false,'staff never see the customer account');
 assert.equal(await f.count('purchase_entitlements',order.id),0);
 const decision=randomUUID(),confirmed=await f.confirm(listed.id,{},'support',decision);
 assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));assert.equal(confirmed.body.payment.state,'confirmed');assert.equal(confirmed.body.payment.bundleAdded,true);assert.equal(confirmed.body.payment.checkedByYou,true);
 const again=await f.confirm(listed.id,{},'support',decision);assert.equal(again.status,200);assert.equal(again.body.replayed,true);
 assert.equal((await f.confirm(listed.id,{},'second')).body.error,'ecocash_payment_already_checked');
 assert.equal((await f.notFound(listed.id)).body.error,'ecocash_payment_already_checked');
 const status=await f.status(order);assert.equal(status.fulfillmentState,'fulfilled');assert.equal(status.ecocashManual.state,'confirmed');assert.ok(status.entitlementId);
 while(await processPaymentReconciliation(f.pool,f.adapter()));
 for(const table of ['purchase_entitlements','verified_charges','paid_invoices'])assert.equal(await f.count(table,order.id),1,table);
 const invoice=(await f.pool.query('SELECT snapshot,simulation FROM paid_invoices WHERE order_id=$1',[order.id])).rows[0];
 assert.equal(invoice.simulation,true);assert.deepEqual(invoice.snapshot.payment,{method:'ECOCASH_MANUAL',evidence:'wallet_checked',reference:code,provider:'ecocash_manual_test'});
 const audit=(await f.pool.query('SELECT actor_id,action,details FROM commerce_audit WHERE target_id=$1',[listed.id])).rows;
 assert.equal(audit.length,1);assert.equal(audit[0].actor_id,f.staff.support.staffId);assert.equal(audit[0].action,'ecocash_payment_confirmed');assert.equal(audit[0].details.code,code);
 const checked=await f.ok('GET','/v1/staff/ecocash-payments?view=checked',undefined,'admin');
 assert.equal(checked.payments[0].id,listed.id);assert.equal(checked.payments[0].checkedByYou,false);
 assert.ok(checked.days[0].payments>=1&&Number(checked.days[0].receivedMinor)>=125);
 assert.equal((await f.submit(order,newCode())).body.error,'ecocash_payment_closed');
});

run('only signed-in admin and support can decide; agents, customers, strangers and foreign pages cannot',async f=>{
 const {id,order}=await f.waiting();
 for(const who of ['agent'])for(const result of [await f.call('GET','/v1/staff/ecocash-payments',undefined,who),await f.confirm(id,{},who),await f.notFound(id,'code_not_found',1,who),await f.reverse(id,{},who)]){assert.equal(result.status,403);assert.equal(result.body.error,'forbidden');}
 for(const who of ['main','nobody'])for(const result of [await f.call('GET','/v1/staff/ecocash-payments',undefined,who),await f.confirm(id,{},who)])assert.equal(result.status,401);
 const foreign=await f.call('POST',`/v1/staff/ecocash-payments/${id}/confirm`,{confirmed:true,submission:1,receivedMinor:125},'support',randomUUID(),{origin:'https://attacker.example'});
 assert.equal(foreign.status,403);assert.equal(foreign.body.error,'origin_rejected');
 f.staff.support.mfaVerified=false;assert.equal((await f.confirm(id)).status,503,'a session without the second step decides nothing');f.staff.support.mfaVerified=true;
 assert.equal((await f.reverse(id,{},'support')).body.error,'forbidden','only an admin may withdraw a bundle');
 // Another customer can neither read, use nor cancel this payment.
 assert.equal((await f.submit(order,newCode(),'other')).status,404);
 assert.equal((await f.call('GET',`/v1/orders/${order.id}/status`,undefined,'other')).status,404);
 assert.equal((await f.call('POST',`/v1/orders/${order.id}/expire-unused`,{},'other')).status,404);
 assert.equal((await f.call('POST',`/v1/orders/${order.id}/ecocash-code`,{code:newCode()},'main',randomUUID(),{origin:'https://attacker.example'})).status,403);
 assert.equal(await f.count('purchase_entitlements',order.id),0);
});

run('one EcoCash payment buys one bundle, also with look-alike characters or two checkers at once',async f=>{
 const code='PP261226.1010.P1'+randomBytes(4).readUInt32BE(0).toString().padStart(10,'3').slice(0,8);
 const first=await f.waiting('main',code),copied=await f.waiting('other',code.replaceAll('0','O').replaceAll('1','I').replaceAll('.','-'));
 let rows=(await f.ok('GET','/v1/staff/ecocash-payments',undefined,'support')).payments.filter(item=>[first.id,copied.id].includes(item.id));
 assert.ok(rows.every(item=>item.sameCodeWaiting===1),'staff see that two orders name one payment');
 const race=await Promise.all([f.confirm(first.id),f.confirm(copied.id,{},'second')]);
 assert.deepEqual(race.map(item=>item.status).sort(),[200,409]);assert.equal(race.find(item=>item.status===409).body.error,'ecocash_code_used');
 const winner=race[0].status===200?first:copied,loser=winner===first?copied:first;
 assert.equal(await f.count('purchase_entitlements',winner.order.id),1);assert.equal(await f.count('purchase_entitlements',loser.order.id),0);
 rows=(await f.ok('GET','/v1/staff/ecocash-payments',undefined,'support')).payments;assert.equal(rows.find(item=>item.id===loser.id).codeUsed,true);
 // The wrong person was served first: undoing that frees the payment for its owner.
 assert.equal((await f.reverse(winner.id,{kind:'confirmed_by_mistake',note:'Payment belongs to another customer'})).status,200);
 assert.equal((await f.confirm(loser.id)).status,200);assert.equal(await f.count('purchase_entitlements',loser.order.id),1);
 const revoked=(await f.pool.query('SELECT revoked_at FROM purchase_entitlements WHERE order_id=$1',[winner.order.id])).rows[0];assert.ok(revoked.revoked_at);
 // Money that went back never pays for another bundle.
 assert.equal((await f.reverse(loser.id)).status,200);
 const reused=await f.waiting('main',code);assert.equal((await f.confirm(reused.id)).body.error,'ecocash_code_used');
});

run('amounts: too little is refused, more than the price is recorded, and nonsense never counts',async f=>{
 const {id,order,code}=await f.waiting();
 for(const receivedMinor of [124,1])assert.equal((await f.confirm(id,{receivedMinor})).body.error,'ecocash_amount_too_low');
 for(const change of [{receivedMinor:0},{receivedMinor:-125},{receivedMinor:'125'},{receivedMinor:125.5},{receivedMinor:50001},{receivedMinor:null},{confirmed:false},{confirmed:'true'},{submission:null}])
  assert.equal((await f.confirm(id,change)).body.error,'invalid_ecocash_decision',JSON.stringify(change));
 assert.equal((await f.confirm(id,{},'support','not-a-key')).status,400);
 assert.equal((await f.confirm(randomUUID())).status,404);assert.equal((await f.confirm('not-an-id')).status,400);
 assert.equal((await f.notFound(id,'wrong_amount')).status,200);
 const told=(await f.status(order)).ecocashManual;assert.equal(told.state,'not_found');assert.equal(told.reason,'wrong_amount');assert.equal(told.code,code);
 // The rest arrived, or the first look was wrong: staff may still confirm it.
 assert.equal((await f.confirm(id,{receivedMinor:200})).status,200);
 const paid=(await f.pool.query('SELECT c.amount_minor,m.received_minor FROM verified_charges c JOIN ecocash_manual_payments m ON m.attempt_id=c.attempt_id WHERE c.order_id=$1',[order.id])).rows[0];
 assert.deepEqual(paid,{amount_minor:125,received_minor:200});
});

run('a wrong code can be corrected a few times, and a late decision never applies to a newer code',async f=>{
 const {id,order}=await f.waiting();
 for(const wrong of ['1234','0770000001','hello there',''])assert.equal((await f.submit(order,wrong)).status,400);
 const key=randomUUID();assert.equal((await f.notFound(id,'code_not_found',1,'support',key)).status,200);assert.equal((await f.notFound(id,'code_not_found',1,'support',key)).body.replayed,true);
 assert.equal((await f.notFound(id)).body.error,'ecocash_payment_already_checked');
 const second=newCode();assert.equal((await f.submit(order,second)).body.ecocashManual.submissionsLeft,3);
 assert.equal((await f.confirm(id,{submission:1})).body.error,'ecocash_code_changed','the checker looked at the previous code');
 assert.equal((await f.notFound(id,'code_not_found',1)).body.error,'ecocash_code_changed');
 for(let submission=2;submission<=5;submission++){
  assert.equal((await f.notFound(id,'code_not_found',submission)).status,200);
  const next=await f.submit(order,newCode());
  if(submission<5)assert.equal(next.status,200);else assert.equal(next.body.error,'ecocash_code_limit');
 }
 const history=(await f.pool.query("SELECT details->>'code' AS code FROM commerce_audit WHERE target_id=$1 AND action='ecocash_payment_not_found'",[id])).rows;
 assert.equal(new Set(history.map(row=>row.code)).size,5,'every rejected code stays on record');
});

run('one customer cannot bury the queue',async f=>{
 for(let index=0;index<3;index++)await f.waiting();
 const extra=await f.order();await f.checkout(extra);
 assert.equal((await f.submit(extra,newCode())).body.error,'ecocash_checks_waiting');
 await f.waiting('other');
});

run('cancelling: allowed before a code or after "not found", never while a code is being checked',async f=>{
 const cancel=(order,who='main')=>f.call('POST',`/v1/orders/${order.id}/expire-unused`,{},who);
 const unused=await f.order(),started=(await f.checkout(unused)).body;
 assert.equal((await cancel(unused)).status,200);assert.equal((await cancel(unused)).body.replayed,true);
 assert.equal((await f.submit(unused,newCode())).body.error,'ecocash_payment_closed');
 assert.equal((await f.jobs(started.attemptId)).length,1);while(await processPaymentReconciliation(f.pool,f.adapter()));
 assert.equal((await f.pool.query('SELECT state FROM provider_payment_attempts WHERE id=$1',[started.attemptId])).rows[0].state,'failed');
 const {id,order,code}=await f.waiting();
 assert.equal((await cancel(order)).body.error,'payment_in_progress');
 assert.equal((await f.notFound(id)).status,200);assert.equal((await cancel(order)).status,200);
 assert.equal((await f.confirm(id)).body.error,'ecocash_payment_closed');
 // Money that was really sent is not lost: the same code works on a new order.
 const next=await f.waiting('main',code);assert.equal((await f.confirm(next.id)).status,200);
 // A code and a cancellation at the same moment end in exactly one of the two.
 for(let round=0;round<4;round++){
  const raced=await f.order('other');await f.checkout(raced,'other');
  const [sent,closed]=await Promise.all([f.submit(raced,newCode(),'other'),cancel(raced,'other')]);
  assert.notEqual(sent.status===200,closed.status===200,`${sent.status} ${closed.status}`);
  if(sent.status===200){const row=(await f.ok('GET','/v1/staff/ecocash-payments',undefined,'support')).payments.find(item=>item.orderId===raced.id);assert.equal((await f.notFound(row.id)).status,200);}
 }
});

run('an expired quote still honours the price once the customer was told to pay',async f=>{
 const order=await f.order();const started=(await f.checkout(order)).body;
 await f.pool.query("UPDATE purchase_orders SET quote_expires_at=now()-interval '2 hours' WHERE id=$1",[order.id]);
 assert.equal((await f.submit(order,newCode())).status,200);assert.equal((await f.confirm(started.attemptId)).status,200);
 assert.equal((await f.status(order)).fulfillmentState,'fulfilled');
});

run('pausing stops new payments and keeps checking the ones already sent',async f=>{
 const sent=await f.waiting(),unsent=await f.order(),later=await f.order();await f.checkout(unsent);
 await f.restart({PAMOFI_ECOCASH_MANUAL_ENABLED:'false'});
 const caps=await f.ok('GET','/v1/capabilities');assert.equal(caps.ecocashManual,false);assert.equal(caps.ecocashManualReview,true);assert.equal(caps.paymentCheckout,false);
 assert.equal((await f.checkout(later)).status,404);
 assert.equal((await f.status(unsent)).ecocashManual.open,false,'the page stops asking for money');
 assert.equal((await f.submit(unsent,newCode())).status,200,'a code for money already sent is still accepted');
 assert.equal((await f.confirm(sent.id)).status,200);assert.equal((await f.status(sent.order)).fulfillmentState,'fulfilled');
 await f.restart({PAMOFI_ECOCASH_MANUAL_ENABLED:'true',PAMOFI_ECOCASH_MANUAL_NUMBER:'0770000002'});
 const changed=await f.order();await f.checkout(changed);assert.equal((await f.status(changed)).ecocashManual.number,'0770000002');
 assert.equal((await f.status(unsent)).ecocashManual.open,false,'an old wallet number is never shown as payable');
});

run('reversal withdraws the bundle, needs a fresh verification and a reason, and stays final',async f=>{
 const {id,order}=await f.waiting();
 assert.equal((await f.reverse(id)).body.error,'ecocash_payment_not_confirmed');assert.equal((await f.confirm(id)).status,200);
 f.staff.admin.mfaVerifiedAt=new Date(Date.now()-301_000).toISOString();assert.equal((await f.reverse(id)).status,428);f.staff.admin.mfaVerifiedAt=new Date().toISOString();
 for(const change of [{kind:'other'},{note:'short'},{note:'x'.repeat(501)},{note:7}])assert.equal((await f.reverse(id,change)).status,400);
 // The bundle was already in use, which normally opens a second review.
 await f.pool.query("UPDATE purchase_entitlements SET activated_at=now(),consumed_bytes=1000 WHERE order_id=$1",[order.id]);
 const key=randomUUID(),done=await f.reverse(id,{},'admin',key);assert.equal(done.status,200,JSON.stringify(done.body));assert.equal(done.body.payment.state,'reversed');
 assert.equal((await f.reverse(id,{},'admin',key)).body.replayed,true);assert.equal((await f.reverse(id)).body.error,'ecocash_payment_already_reversed');assert.equal((await f.confirm(id)).body.error,'ecocash_payment_already_checked');
 const status=await f.status(order);assert.equal(status.fulfillmentState,'reversed');assert.equal(status.entitlementId,null);
 assert.equal((await f.pool.query('SELECT 1 FROM payment_reviews WHERE order_id=$1',[order.id])).rowCount,0,'the admin decision is the review, so no alarm stays open');
 const days=(await f.ok('GET','/v1/staff/ecocash-payments?view=checked',undefined,'support')).days;assert.ok(Number(days[0].returnedMinor)>=125);
});

run('a crash after the decision only delays the bundle, and the worker finishes it',async f=>{
 const {id,order}=await f.waiting();
 await f.pool.query("UPDATE ecocash_manual_payments SET state='confirmed',received_minor=125,checked_by=$2,checked_at=now(),check_key=$3,updated_at=now() WHERE attempt_id=$1",[id,f.staff.support.staffId,randomUUID()]);
 await f.pool.query('INSERT INTO payment_reconciliation_jobs(attempt_id) VALUES($1)',[id]);
 assert.equal((await f.status(order)).fulfillmentState,'unconfirmed');
 while(await processPaymentReconciliation(f.pool,f.adapter()));
 assert.equal((await f.status(order)).fulfillmentState,'fulfilled');assert.equal((await f.jobs(id))[0].state,'idle');
});

run('payments without a code are closed after a week; a waiting code never is',async f=>{
 const forgotten=await f.order(),old=(await f.checkout(forgotten)).body.attemptId,recent=await f.order();const fresh=(await f.checkout(recent)).body.attemptId,sent=await f.waiting();
 await f.pool.query("UPDATE ecocash_manual_payments SET updated_at=now()-interval '8 days' WHERE attempt_id=ANY($1::uuid[])",[[old,sent.id]]);
 await createPaymentMaintenance(f.pool,[f.adapter()])();
 const states=Object.fromEntries((await f.pool.query('SELECT attempt_id,state FROM ecocash_manual_payments WHERE attempt_id=ANY($1::uuid[])',[[old,fresh,sent.id]])).rows.map(row=>[row.attempt_id,row.state]));
 assert.deepEqual(states,{[old]:'cancelled',[fresh]:'awaiting_code',[sent.id]:'to_check'});
});

run('neither the payment nor its code is taken before the guest\'s other windows ended',async f=>{
 const order=await f.order(),key=randomUUID(),pay=()=>f.call('POST',`/v1/orders/${order.id}/checkout`,{siteId:f.site,methodCode:'ECOCASH_MANUAL'},'main',key),code=newCode(),send=()=>f.call('POST',`/v1/orders/${order.id}/ecocash-code`,{code});
 const refusals=async request=>{
  for(const [status,error] of [[503,'identity_unavailable'],[401,'not_authenticated']]){
   Object.assign(f.others,{status,body:{error}});const answer=await request();assert.deepEqual([answer.status,answer.body],[status,{error}]);
  }
  Object.assign(f.others,{status:200,body:{ended:0}});
 };
 await refusals(pay);assert.equal(await f.count('provider_payment_attempts',order.id),0);assert.equal((await pay()).status,200);
 const state=async()=>(await f.pool.query('SELECT state,submissions FROM ecocash_manual_payments WHERE order_id=$1',[order.id])).rows;
 await refusals(send);assert.deepEqual(await state(),[{state:'awaiting_code',submissions:0}]);
 f.others.asked=0;assert.equal((await send()).status,200);assert.equal(f.others.asked,1);assert.deepEqual(await state(),[{state:'to_check',submissions:1}]);
});
run('a customer who left the page finds the waiting order, and staff find a payment by its code',async f=>{
 const {order,code}=await f.waiting();
 const mine=(await f.ok('GET','/v1/orders')).orders.find(item=>item.id===order.id);assert.equal(mine.ecocash_manual_state,'to_check');
 assert.equal('ecocash_manual_state' in await f.order(),false);
 const found=await f.ok('GET',`/v1/staff/ecocash-payments?code=${encodeURIComponent(code.toLowerCase())}`,undefined,'support');assert.deepEqual(found.payments.map(item=>item.orderId),[order.id]);
 assert.equal((await f.call('GET','/v1/staff/ecocash-payments?code=12345',undefined,'support')).status,400);
 // Paging through checked payments neither repeats nor skips one.
 for(let index=0;index<2;index++){const next=await f.waiting('other');await f.confirm(next.id);}
 const first=await f.ok('GET','/v1/staff/ecocash-payments?view=checked&limit=1',undefined,'support'),second=await f.ok('GET',`/v1/staff/ecocash-payments?view=checked&limit=1&before=${first.nextCursor}`,undefined,'support');
 assert.notEqual(first.payments[0].id,second.payments[0].id);assert.equal(second.days,undefined);
});

run('the database itself refuses rewritten evidence, a second use of a code and a bundle below its price',async f=>{
 const {id,code}=await f.waiting(),other=await f.waiting('other',code);
 const refuse=(sql,params=[id])=>assert.rejects(f.pool.query(sql,params),error=>['23514','23505'].includes(error.code),sql);
 await refuse("UPDATE ecocash_manual_payments SET amount_minor=1 WHERE attempt_id=$1");
 await refuse("UPDATE ecocash_manual_payments SET wallet_number='770000009' WHERE attempt_id=$1");
 await refuse("UPDATE ecocash_manual_payments SET approval_code='PP261226.9999.P99999',code_key='PP2612269999P99999' WHERE attempt_id=$1");
 const decide="UPDATE ecocash_manual_payments SET state='confirmed',received_minor=$2,checked_by=gen_random_uuid(),checked_at=now(),check_key=gen_random_uuid() WHERE attempt_id=$1";
 await refuse(decide,[id,124]);await refuse("UPDATE ecocash_manual_payments SET state='confirmed' WHERE attempt_id=$1");
 await refuse("UPDATE ecocash_manual_payments SET state='cancelled' WHERE attempt_id=$1");
 await f.pool.query(decide,[id,125]);await refuse(decide,[other.id,125]);
 await refuse("UPDATE ecocash_manual_payments SET received_minor=500 WHERE attempt_id=$1");
 await refuse("UPDATE ecocash_manual_payments SET state='to_check',received_minor=NULL WHERE attempt_id=$1");
});
