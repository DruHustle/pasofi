import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomInt,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {jwtVerify} from 'jose';
import pg from 'pg';
import {buildApp} from '../dist/app.js';
import {loadDeliveryKeys,seal} from '../dist/delivery-crypto.js';
import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {phonesOn} from './fixtures/phones.mjs';
const url=process.env.PAMOFI_TEST_DATABASE_URL,origin='http://localhost:5173',secret='test_identity_secret_at_least_32_bytes';
const hour=3600,day=24*hour,alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const cookieOf=value=>`pamofi_demo_session=${value}`;
const openedCookie=value=>`${cookieOf(value)}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`;

/** The prepaid service with a stand-in for identity that keeps the contract of its routes. */
async function setup(){
 const pool=new pg.Pool({connectionString:url,max:4}),sessions=new Map(),accounts=new Set(),opened=new Map(),asked=[],ended=[],customers=[],sales=[],orders=[],site=randomUUID();
 // `opening` and `ending` run while identity has the question and has not answered it yet.
 const state={down:false,loseAnswer:false,opening:null,ending:null};
 const server=createServer(async(req,res)=>{
  const answer=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  try{
   const {payload}=await jwtVerify((req.headers.authorization??'').replace(/^Bearer /,''),new TextEncoder().encode(secret),{issuer:'prepaid-access',subject:'prepaid-access',audience:'identity'});
   const token=/pamofi_demo_session=([\w-]{43})/.exec(req.headers.cookie??'')?.[1],session=sessions.get(token),live=session&&!session.ended;
   if(state.down)return answer(503,{error:'identity_unavailable'});
   if(req.method==='GET'&&req.url==='/internal/v1/session'&&payload.scope==='identity:resolve')
    return live?answer(200,{customerId:session.customer,guest:!accounts.has(session.customer)}):answer(401,{error:'not_authenticated'});
   if(req.method==='POST'&&req.url==='/internal/v1/guest-sessions/end-others'&&payload.scope==='identity:end-others'){
    if(state.ending&&await state.ending()===false)return answer(503,{error:'identity_unavailable'});
    if(!live||session.ended)return answer(401,{error:'not_authenticated'});
    // What is saved by now of this customer's payments and cash codes.
    ended.push({customer:session.customer,...(await pool.query(`SELECT (SELECT count(*)::int FROM provider_payment_attempts WHERE customer_id=$1) AS payments,(SELECT count(*)::int FROM receipt_pairings WHERE customer_id=$1) AS codes`,[session.customer])).rows[0]});
    const others=accounts.has(session.customer)?[]:[...sessions.values()].filter(other=>other!==session&&other.customer===session.customer&&other.voucher&&!other.ended);
    for(const other of others)other.ended=true;
    return answer(200,{ended:others.length});
   }
   if(req.method!=='POST'||req.url!=='/internal/v1/guest-sessions'||payload.scope!=='identity:open-guest')return answer(404,{});
   let text='';for await(const part of req)text+=part;
   const {customerId}=JSON.parse(text);asked.push({customerId,forBrowser:!!req.headers.cookie});
   if(accounts.has(customerId))return answer(409,{error:'member_target'});
   if(session&&accounts.has(session.customer))return answer(409,{error:'member_session'});
   const before=session?.became?.customerId===customerId?session.became.value:null;
   if(!before&&!live)return answer(401,{error:'not_authenticated'});
   if(!before&&(opened.get(customerId)??0)>=20)return answer(409,{error:'too_many'});
   const value=before??randomBytes(32).toString('base64url');
   if(!before){opened.set(customerId,(opened.get(customerId)??0)+1);if(state.opening)await state.opening('before');sessions.set(value,{customer:customerId,voucher:true});Object.assign(session,{ended:true,became:{customerId,value}});if(state.opening)await state.opening('after');}
   if(state.loseAnswer){state.loseAnswer=false;return req.socket.destroy();}
   return answer(200,{setCookie:openedCookie(value)});
  }catch{answer(401,{error:'unauthorized'});}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const env={DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',PUBLIC_ORIGIN:origin,IDENTITY_URL:`http://127.0.0.1:${server.address().port}`,INTERNAL_IDENTITY_SECRET:secret,
  PAMOFI_COMMERCE_ENABLED:'true',VOUCHER_DELIVERY_ACTIVE_KEY_ID:'v1',VOUCHER_DELIVERY_KEYS_JSON:JSON.stringify({v1:randomBytes(32).toString('base64')}),PAYMENT_RECONCILIATION_WORKER_ENABLED:'false',PAMOFI_PAYMENTS_ENABLED:'true',PAMOFI_PAYMENT_MODE:'mock'};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 await pool.query('INSERT INTO sales_locations(id,name,enabled) VALUES($1,$2,true)',[site,`Voucher test ${site.slice(0,8)}`]);
 const app=buildApp(),sealed=()=>[randomBytes(32),randomBytes(12),randomBytes(16)];
 const f={
  pool,state,asked,ended,accounts,sessions,
  /** A browser window with a guest of its own, or one more window of `customer`. */
  window(customer=randomUUID()){const value=randomBytes(32).toString('base64url');sessions.set(value,{customer});if(!customers.includes(customer))customers.push(customer);return {customer,cookie:cookieOf(value)};},
  /** An agent's sale; `paired` sells it for that customer's own cash code. Times are seconds from now. */
  async voucher({paired=null,startBy=30*day,bundle='mini',timeOnly=false,readable=true}={}){
   const sale=randomUUID(),id=randomUUID(),code=Array.from({length:16},()=>alphabet[randomInt(alphabet.length)]).join('');sales.push(sale);
   await pool.query(`INSERT INTO agent_sales(id,agent_id,site_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,start_by,allowance_type)
    VALUES($1,$2,$3,$4,$5,50,'USD',$6,$7,now()+make_interval(secs=>$8::float8),$9)`,[sale,randomUUID(),randomUUID(),randomUUID(),bundle,timeOnly?null:1000,7*day,startBy,timeOnly?'time_only':'metered']);
   const kept=seal(code,loadDeliveryKeys(),`${sale}:${id}`),[cipher,iv,tag]=readable?[kept.cipher,kept.iv,kept.tag]:sealed();
   await pool.query("INSERT INTO issued_vouchers(id,sale_id,code_hash,code_cipher,code_iv,code_tag,key_id,state) VALUES($1,$2,$3,$4,$5,$6,'v1','valid')",[id,sale,createHash('sha256').update(code).digest(),cipher,iv,tag]);
   if(paired){
    await pool.query("INSERT INTO agent_sale_deliveries(sale_id,channel,key_id,payload_cipher,payload_iv,payload_tag,paired_customer_id) VALUES($1,'receipt','v1',$2,$3,$4,$5)",[sale,cipher,iv,tag,paired]);
    await f.cashCode(paired,{sale});
   }
   return {sale,id,code:code.match(/.{4}/g).join('-')};
  },
  async cashCode(customer,{sale=null,expires=300}={}){
   const [cipher,iv,tag]=sealed();
   await pool.query(`INSERT INTO receipt_pairings(id,customer_id,request_key,code_hash,key_id,code_cipher,code_iv,code_tag,sale_id,expires_at) VALUES($1,$2,$3,$4,'v1',$5,$6,$7,$8,now()+make_interval(secs=>$9::float8))`,
    [randomUUID(),customer,randomUUID(),randomBytes(32),cipher,iv,tag,sale,expires]);
  },
  /** A bundle that was bought by card, with its own paid order. */
  async cardBundle(customer,{ended=false}={}){
   const id=randomUUID();orders.push(id);
   await pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode) VALUES($1::uuid,$2,$1::uuid::text,'flex',100,'USD',1000,3600,'payment_confirmed',now(),'checkout')",[id,customer]);
   await pool.query("INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by,activated_at) VALUES($1,$1,$2,'flex',1000,3600,now()+interval '30 days',CASE WHEN $3 THEN now()-interval '3 days' END)",[id,customer,ended]);
  },
  /** A payment that was begun; its order can be paid for another `payable` seconds, unless the customer cancelled it. */
  async cardPayment(customer,attempt,{payable=600,cancelled=false,provider='stripe_test',manual=null}={}){
   const id=randomUUID(),attemptId=randomUUID();orders.push(id);
   await pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode) VALUES($1::uuid,$2,$1::uuid::text,'flex',100,'USD',1000,3600,'awaiting_payment',now()+make_interval(secs=>$3::float8),'checkout')",[id,customer,payable]);
   await pool.query("INSERT INTO provider_payment_attempts(id,order_id,customer_id,request_key,site_id,method_code,provider,state) VALUES($1,$2,$3,$4,$5,'TEST',$6,$7)",[attemptId,id,customer,randomUUID(),randomUUID(),provider,attempt]);
   if(cancelled)await pool.query('UPDATE purchase_orders SET expired_unused_at=now() WHERE id=$1',[id]);
   if(manual)await pool.query(`INSERT INTO ecocash_manual_payments(attempt_id,order_id,amount_minor,currency,wallet_number,wallet_name,state,approval_code,code_key,submissions,submitted_at)
    VALUES($1,$2,100,'USD','770000001','Test Wallet',$3,$4::text,$5,$6,CASE WHEN $4::text IS NULL THEN NULL ELSE now() END)`,[attemptId,id,manual,...(manual==='to_check'?['PP270101.0001.A00001','PP2701010001A00001',1]:[null,null,0])]);
  },
  /** What the website does when a customer taps to pay, by card or with a cash code. */
  async order(who){const made=await app.inject({method:'POST',url:'/v1/orders',headers:{origin,cookie:who.cookie,'idempotency-key':randomUUID()},payload:{bundleId:'flex',mode:'checkout'}});assert.equal(made.statusCode,201,made.body);orders.push(made.json().order.id);return made.json().order.id;},
  checkout:(who,order,key=randomUUID())=>app.inject({method:'POST',url:`/v1/orders/${order}/checkout`,headers:{origin,cookie:who.cookie,'idempotency-key':key},payload:{siteId:site,methodCode:'MOCKPAY'}}),
  askCashCode:(who,key=randomUUID())=>app.inject({method:'POST',url:'/v1/receipt-pairings',headers:{origin,cookie:who.cookie,'idempotency-key':key},payload:{bundleId:'flex',siteId:site}}),
  payments:async customer=>(await pool.query('SELECT (SELECT count(*)::int FROM provider_payment_attempts WHERE customer_id=$1) AS payments,(SELECT count(*)::int FROM receipt_pairings WHERE customer_id=$1) AS codes',[customer])).rows[0],
  /** One more window of the guest who holds this code. */
  async opened(voucher){const answer=await f.redeem(f.window(),voucher.code);assert.equal(answer.statusCode,200,answer.body);return {customer:answer.json().customerId,cookie:answer.headers['set-cookie'].split(';')[0]};},
  lives:who=>{const session=sessions.get(who.cookie.split('=')[1]);return !!session&&!session.ended;},
  redeem:(who,code,extra={reopen:true},{version=1,from=origin}={})=>app.inject({method:'POST',url:`/v${version}/vouchers/redeem`,headers:{origin:from,...(who?{cookie:who.cookie}:{})},payload:{code,...extra}}),
  access:(who,{version=1,query=''}={})=>app.inject({method:'GET',url:`/v${version}/access${query}`,headers:who?{cookie:who.cookie}:{}}),
  usage:who=>app.inject({method:'GET',url:'/v1/usage',headers:{cookie:who.cookie}}),
  /** The bundle a code became, used as the customer did. Times are seconds before now. */
  async use(voucher,{started=hour,used=0,last=0,startBy}={}){
   await pool.query(`UPDATE purchase_entitlements SET activated_at=CASE WHEN $2::float8 IS NULL THEN NULL ELSE now()-make_interval(secs=>$2::float8) END,consumed_bytes=$3,
    start_by=COALESCE(now()+make_interval(secs=>$4::float8),start_by) WHERE source_voucher_id=$1`,[voucher.id,started,used,startBy??null]);
   // The connection that used the data, last heard of `last` seconds ago.
   if(used)await pool.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,generation,state,reserved_bytes,charged_bytes,issued_at,deadline,last_accounting_at,closed_at)
    SELECT $1,customer_id,id,$2,$3,$4,'closed',$5::bigint,$5::bigint,activated_at,now()+interval '1 second',now()-make_interval(secs=>$6::float8),now() FROM purchase_entitlements WHERE source_voucher_id=$7`,[randomUUID(),randomUUID(),randomUUID(),randomUUID(),used,last,voucher.id]);
  },
  owner:async voucher=>(await pool.query('SELECT customer_id FROM purchase_entitlements WHERE source_voucher_id=$1',[voucher.id])).rows.map(row=>row.customer_id),
  counts:async()=>(await pool.query(`SELECT (SELECT count(*)::int FROM purchase_entitlements WHERE customer_id=ANY($1::uuid[])) AS bundles,
    (SELECT count(*)::int FROM issued_vouchers WHERE sale_id=ANY($2::uuid[]) AND state='redeemed') AS redeemed`,[customers,sales])).rows[0],
  /** A guest who has redeemed a code and lost the window since. */
  async lost(use,options){const before=f.window(),voucher=await f.voucher(options);assert.equal((await f.redeem(before,voucher.code,{})).statusCode,200);if(use)await f.use(voucher,use);return {guest:before.customer,before,voucher};},
  async cleanup(){
   await app.close();await new Promise(resolve=>server.close(resolve));
   await pool.query('DELETE FROM ecocash_manual_payments WHERE order_id=ANY($1::uuid[])',[orders]);await pool.query('DELETE FROM mock_provider_payments WHERE order_id=ANY($1::uuid[])',[orders]);
   await pool.query('DELETE FROM payment_reconciliation_jobs WHERE attempt_id IN (SELECT id FROM provider_payment_attempts WHERE order_id=ANY($1::uuid[]))',[orders]);
   await cleanupInvoiceEvidence(pool,{orderIds:orders,customerIds:customers});
   for(const table of ['access_grants','purchase_entitlements','receipt_pairings','provider_payment_attempts'])await pool.query(`DELETE FROM ${table} WHERE customer_id=ANY($1::uuid[])`,[customers]);
   await pool.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[orders]);
   await pool.query('DELETE FROM cash_refunds WHERE sale_id=ANY($1::uuid[])',[sales]);
   for(const [table,column] of [['agent_sale_deliveries','sale_id'],['issued_vouchers','sale_id'],['agent_sales','id']])await pool.query(`DELETE FROM ${table} WHERE ${column}=ANY($1::uuid[])`,[sales]);
   await pool.query('DELETE FROM sales_locations WHERE id=$1',[site]);
   await pool.end();for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  },
 };
 return f;
}
const refused=(answer,error,status=409)=>{
 assert.deepEqual([answer.statusCode,answer.json()],[status,{error}]);
 assert.equal(answer.headers['set-cookie'],undefined);
};

test('an empty window that enters a used code becomes the window of the guest who used it',{skip:!url},async()=>{
 const f=await setup();
 try{
  const {guest,voucher}=await f.lost({started:hour,used:400}),window=f.window(),before=await f.counts();
  const answer=await f.redeem(window,voucher.code.toLowerCase());
  assert.equal(answer.statusCode,200,answer.body);
  const {id:entitlement,activated_at:started}=(await f.pool.query('SELECT id,activated_at FROM purchase_entitlements WHERE source_voucher_id=$1',[voucher.id])).rows[0];
  // The browser learns who it is now, and since when the code has been in use.
  assert.deepEqual(answer.json(),{entitlementId:entitlement,replayed:true,customerId:guest,firstUsedAt:started.toISOString()});
  assert.equal(answer.headers['cache-control'],'no-store');
  const cookie=answer.headers['set-cookie'];assert.match(cookie,/^pamofi_demo_session=[\w-]{43}; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Lax$/);
  // The bundle stays where it is; nothing is added and nothing moves.
  assert.deepEqual(await f.owner(voucher),[guest]);assert.deepEqual(await f.counts(),before);
  assert.deepEqual(f.asked,[{customerId:guest,forBrowser:true}]);
  // In the opened window the code is the guest's own, as today.
  const own=await f.redeem({cookie:cookie.split(';')[0]},voucher.code);
  assert.deepEqual([own.statusCode,own.json(),own.headers['set-cookie']],[200,{entitlementId:entitlement,replayed:true,customerId:guest},undefined]);
  assert.equal(f.asked.length,1);
  // Not started yet works the same, and so does the newer address of this route.
  const waiting=await f.lost(null);
  const unused=await f.redeem(f.window(),waiting.voucher.code,{reopen:true},{version:2});
  assert.equal(unused.headers['set-cookie']?.startsWith('pamofi_demo_session='),true);
  assert.deepEqual([unused.json().customerId,unused.json().firstUsedAt],[waiting.guest,null],'redeemed, but never connected');
 }finally{await f.cleanup();}
});

test('a request without reopen is answered as before, whoever holds the code',{skip:!url},async()=>{
 const f=await setup();
 try{
  const used=await f.lost({started:hour}),ended=await f.lost({started:20*day}),paired=await f.voucher({paired:f.window().customer}),old=await f.voucher({startBy:-60}),account=await f.lost({started:hour});
  f.accounts.add(account.guest);
  const plain=(await f.redeem(used.before,used.voucher.code,{})),names=Object.keys(plain.headers).sort();
  assert.equal(plain.statusCode,200);assert.equal(plain.json().replayed,true);assert.deepEqual(Object.keys(plain.json()),['entitlementId','replayed']);
  assert.ok(!names.includes('set-cookie'));
  for(const extra of [{},{reopen:false},{reopen:'true'},{reopen:1},{reopen:null}]){
   const window=f.window();
   for(const voucher of [used.voucher,ended.voucher,paired,old,account.voucher,{code:'ABCD-EFGH-JKLM-NPQR'},{code:'short'}]){
    const answer=await f.redeem(window,voucher.code,extra);
    assert.deepEqual([answer.statusCode,answer.body,Object.keys(answer.headers).sort()],[409,'{"error":"invalid_or_used"}',names]);
   }
  }
  assert.deepEqual([(await f.redeem(null,used.voucher.code,{})).body,(await f.redeem(null,used.voucher.code,{})).statusCode],['{"error":"not_authenticated"}',401]);
  assert.deepEqual(f.asked,[],'identity is never asked to open anybody');
  // A new code is redeemed by the window that enters it, with reopen as without.
  for(const extra of [{},{reopen:true}]){
   const window=f.window(),voucher=await f.voucher(),answer=await f.redeem(window,voucher.code,extra);
   assert.deepEqual([answer.statusCode,answer.json().replayed,Object.keys(answer.headers).sort()],[200,false,names]);assert.deepEqual(await f.owner(voucher),[window.customer]);
   // Only a page that sends the field gets the new ones; installed apps see the answer they know.
   assert.deepEqual(Object.keys(answer.json()),extra.reopen?['entitlementId','replayed','customerId']:['entitlementId','replayed']);
   if(extra.reopen)assert.equal(answer.json().customerId,window.customer);
  }
  assert.deepEqual(f.asked,[]);
 }finally{await f.cleanup();}
});

test('a code opens its guest until a day after the bundle ended',{skip:!url},async()=>{
 const f=await setup();
 try{
  const opens=async use=>(await f.redeem(f.window(),(await f.lost(use)).voucher.code));
  for(const use of [{started:7*day+hour},{started:8*day-60},{started:hour,used:1000},{started:5*day,used:1000,last:23*hour}])assert.equal((await opens(use)).statusCode,200,JSON.stringify(use));
  const asked=f.asked.length;
  for(const use of [{started:8*day+60},{started:5*day,used:1000,last:25*hour},{started:20*day,used:1000,last:0}])refused(await opens(use),'voucher_used_up');
  refused(await opens({started:null,startBy:-60}),'voucher_expired');
  refused(await f.redeem(f.window(),(await f.voucher({startBy:-60})).code),'voucher_expired');
  assert.equal(f.asked.length,asked,'nobody is asked for these');
 }finally{await f.cleanup();}
});

test('wrong, replaced, refunded and card codes are answered as before, with reopen too',{skip:!url},async()=>{
 const f=await setup();
 try{
  const window=f.window();
  for(const code of ['ABCD-EFGH-JKLM-NPQR','short',''])refused(await f.redeem(window,code),'invalid_or_used');
  refused(await f.redeem(window,undefined),'invalid_or_used',400);
  const replaced=await f.voucher();await f.pool.query("UPDATE issued_vouchers SET state='revoked' WHERE id=$1",[replaced.id]);
  refused(await f.redeem(window,replaced.code),'invalid_or_used');
  const withdrawn=await f.lost({started:hour});await f.pool.query('UPDATE purchase_entitlements SET revoked_at=now() WHERE source_voucher_id=$1',[withdrawn.voucher.id]);
  refused(await f.redeem(f.window(),withdrawn.voucher.code),'invalid_or_used');
  const refund=await f.lost({started:hour});
  await f.pool.query("INSERT INTO cash_refunds(id,sale_id,requested_by,request_key,reason,state,decided_by,decision_key,decision_note,decided_at) VALUES($1,$2,$3,$4,'Customer asked for it','approved',$5,$6,'Approved for the test',now())",[randomUUID(),refund.voucher.sale,randomUUID(),randomUUID(),randomUUID(),randomUUID()]);
  refused(await f.redeem(f.window(),refund.voucher.code),'voucher_refunded');
  // A bundle that an older page cannot show is not opened there.
  const unlimited=await f.voucher({timeOnly:true});
  assert.equal((await f.redeem(f.window(),unlimited.code,{},{version:2})).statusCode,200);
  refused(await f.redeem(f.window(),unlimited.code),'upgrade_required',426);
  assert.deepEqual(f.asked,[]);
  assert.equal((await f.redeem(f.window(),unlimited.code,{reopen:true},{version:2})).statusCode,200);
 }finally{await f.cleanup();}
});

test('a code never opens more than codes paid for',{skip:!url},async()=>{
 const f=await setup();
 try{
  for(const more of ['bundle','pending','unknown','review']){
   const {guest,voucher}=await f.lost({started:hour}),window=f.window();
   if(more==='bundle')await f.cardBundle(guest);else await f.cardPayment(guest,more);
   refused(await f.redeem(window,voucher.code),'voucher_needs_help');
   assert.deepEqual(f.asked.pop(),{customerId:guest,forBrowser:false},'nothing can open while this is asked');
   assert.equal(f.sessions.get(window.cookie.split('=')[1]).ended,undefined);
  }
  // A bought bundle that is used up, a card payment that failed and another voucher do not stand in the way.
  const {guest,before,voucher}=await f.lost({started:hour});
  await f.cardBundle(guest,{ended:true});await f.cardPayment(guest,'failed');assert.equal((await f.redeem(before,(await f.voucher()).code,{})).statusCode,200);
  const older=await f.redeem(f.window(),voucher.code);
  // Where several phones may share a bundle, the older code no longer opens the newer one.
  if(phonesOn){assert.equal(older.statusCode,409);assert.deepEqual(older.json(),{error:'voucher_needs_help',newerCode:true});}
  else assert.equal(older.statusCode,200);
 }finally{await f.cleanup();}
});

test('a payment that was left, cancelled or declined stands in the way only as long as it can be paid',{skip:!url},async()=>{
 const f=await setup();
 try{
  const left=[['pending',{payable:-5}],['unknown',{payable:-5}],['initiating',{payable:-5}],['pending',{cancelled:true}],['pending',{provider:'ecocash_manual_test',manual:'awaiting_code'}]];
  const open=[['pending',{}],['review',{payable:-5}],['pending',{provider:'ecocash_manual_test',manual:'to_check',payable:-5}],['pending',{provider:'ecocash_test',payable:-5}]];
  const {voucher}=await f.lost({started:hour});
  for(const [payment,refusals] of [[left,[200,200]],[open,['voucher_needs_help','voucher_window_in_use']]])for(const [state,options] of payment){
   // Of the guest who holds the code, and of the empty window in which it is entered.
   const paying=await f.lost({started:hour}),window=f.window();await f.cardPayment(paying.guest,state,options);await f.cardPayment(window.customer,state,options);
   const answers=[await f.redeem(f.window(),paying.voucher.code),await f.redeem(window,voucher.code)];
   assert.deepEqual(answers.map(answer=>answer.json().error??answer.statusCode),refusals,`${state} ${JSON.stringify(options)}`);
  }
 }finally{await f.cleanup();}
});

test('before a guest pays, the other windows that a voucher opened end',{skip:!url},async()=>{
 const f=await setup();
 try{
  for(const way of ['card','cash code']){
   const {guest,before,voucher}=await f.lost({started:hour}),mine=await f.opened(voucher),old=await f.opened(voucher),stranger=await f.lost({started:hour}),elsewhere=await f.opened(stranger.voucher);
   const order=way==='card'&&await f.order(mine),key=randomUUID(),pay=()=>way==='card'?f.checkout(mine,order,key):f.askCashCode(mine,key);
   f.ended.length=0;
   const answer=await pay();assert.ok([200,201].includes(answer.statusCode),answer.body);
   assert.deepEqual(f.ended,[{customer:guest,payments:0,codes:0}],'nothing was saved yet when the others ended');
   assert.deepEqual([mine,old,before,elsewhere].map(f.lives),[true,false,true,true],way);
   // The same request again, as after a lost answer: the same payment, and the paying window stays.
   const again=await pay();assert.equal(again.statusCode,200);
   assert.deepEqual(way==='card'?[again.json().attemptId]:[again.json().pairing.id],way==='card'?[answer.json().attemptId]:[answer.json().pairing.id]);
   assert.ok(f.lives(mine));assert.deepEqual(await f.payments(guest),way==='card'?{payments:1,codes:0}:{payments:0,codes:1});
  }
  // A payment that is shown again much later ends the windows opened since.
  const {guest,voucher}=await f.lost({started:hour}),first=await f.opened(voucher),order=await f.order(first),key=randomUUID();
  assert.equal((await f.checkout(first,order,key)).statusCode,200);
  await f.pool.query("UPDATE provider_payment_attempts SET state='failed' WHERE customer_id=$1",[guest]);const since=await f.opened(voucher);
  assert.equal((await f.checkout(first,order,key)).statusCode,200);assert.deepEqual([first,since].map(f.lives),[true,false]);
 }finally{await f.cleanup();}
});

test('nothing can be paid when the other windows could not be ended, or this one has ended',{skip:!url},async()=>{
 const f=await setup();
 try{
  const {guest,voucher}=await f.lost({started:hour}),window=await f.opened(voucher),order=await f.order(window),key=randomUUID(),code=randomUUID();
  for(const [ending,status,error] of [[async()=>false,503,'identity_unavailable'],[async()=>{f.sessions.get(window.cookie.split('=')[1]).ended=true;},401,'not_authenticated']]){
   for(const request of [()=>f.checkout(window,order,key),()=>f.askCashCode(window,code)]){
    f.state.ending=ending;const answer=await request();
    assert.deepEqual([answer.statusCode,answer.json()],[status,{error}]);assert.deepEqual(await f.payments(guest),{payments:0,codes:0});
    f.sessions.get(window.cookie.split('=')[1]).ended=false;
   }
  }
  // The same requests work as soon as identity answers.
  f.state.ending=null;assert.equal((await f.checkout(window,order,key)).statusCode,200);assert.equal((await f.askCashCode(window,code)).statusCode,201);
  // Of two windows that pay at once only one goes on.
  const both=await f.lost({started:hour}),windows=[await f.opened(both.voucher),await f.opened(both.voucher)],theirs=[await f.order(windows[0]),await f.order(windows[1])];
  const answers=await Promise.all(windows.map((who,index)=>f.checkout(who,theirs[index])));
  assert.deepEqual(answers.map(answer=>answer.statusCode).sort(),[200,401]);
  assert.deepEqual(windows.map(f.lives),answers.map(answer=>answer.statusCode===200));assert.equal((await f.payments(both.guest)).payments,1);
  // A double tap in one window is one payment.
  const tapped=await f.lost({started:hour}),only=await f.opened(tapped.voucher),one=await f.order(only),tap=randomUUID();
  assert.deepEqual((await Promise.all([f.checkout(only,one,tap),f.checkout(only,one,tap)])).map(answer=>answer.statusCode),[200,200]);
  assert.ok(f.lives(only));assert.equal((await f.payments(tapped.guest)).payments,1);
 }finally{await f.cleanup();}
});

test('a code entered at the very moment the guest begins to pay opens nothing',{skip:!url},async()=>{
 const f=await setup();
 try{
  // The code comes while the payment is being prepared, and the payment while the guest is being opened.
  for(const moment of ['ending','before','after']){
   const {before,voucher}=await f.lost({started:hour}),order=await f.order(before);let entered,paid;
   if(moment==='ending')f.state.ending=async()=>{f.state.ending=null;entered=f.redeem(f.window(),voucher.code);await new Promise(resolve=>setTimeout(resolve,300));};
   else f.state.opening=async at=>{if(at!==moment)return;f.state.opening=null;paid=await f.checkout(before,order);};
   if(moment==='ending')paid=await f.checkout(before,order);else entered=f.redeem(f.window(),voucher.code);
   refused(await entered,'voucher_needs_help');assert.equal(paid.statusCode,200,paid.body);assert.ok(f.lives(before));
   assert.equal((await f.redeem(f.window(),voucher.code)).json().error,'voucher_needs_help');
  }
 }finally{await f.cleanup();}
});

test('a new voucher ends the other windows that an older code opened',{skip:!url},async()=>{
 const f=await setup();
 try{
  const state=async voucher=>(await f.pool.query('SELECT state FROM issued_vouchers WHERE id=$1',[voucher.id])).rows[0].state;
  // In the usual window with and without the new field, and with a code that was bought with a cash
  // code and is entered in an empty window.
  for(const [way,extra] of [['own',{reopen:true}],['own',{}],['paired',{reopen:true}]]){
   const {guest,before,voucher}=await f.lost({started:hour}),known=await f.opened(voucher),stranger=await f.lost({started:hour}),elsewhere=await f.opened(stranger.voucher);
   // The older code itself is over by now; the window it opened is not.
   await f.use(voucher,{started:20*day});refused(await f.redeem(f.window(),voucher.code),'voucher_used_up');assert.ok(f.lives(known));
   const fresh=await f.voucher(way==='paired'?{paired:guest}:{}),window=way==='own'?before:f.window();
   f.ended.length=0;let saved;f.state.ending=async()=>{saved=[await state(fresh),await f.owner(fresh)];};
   const answer=await f.redeem(window,fresh.code,extra);f.state.ending=null;
   assert.deepEqual([answer.statusCode,answer.json().replayed],[200,false],answer.body);assert.deepEqual(await f.owner(fresh),[guest]);
   assert.deepEqual(saved,['valid',[]],'nothing was saved yet when the others ended');
   const mine=way==='own'?before:{cookie:answer.headers['set-cookie'].split(';')[0]};
   assert.deepEqual([mine,known,before,elsewhere].map(f.lives),[true,false,true,true],way);
   // An honest second window comes back with the new code, and the same code again ends nothing.
   const second=await f.opened(fresh);assert.equal(second.customer,guest);
   const again=await f.redeem(window,fresh.code,extra);
   assert.deepEqual([again.statusCode,again.json().replayed],[200,true]);assert.equal(f.ended.length,1);assert.deepEqual([mine,second].map(f.lives),[true,true]);
  }
  // A code that is worth nothing ends nothing either.
  const {before,voucher}=await f.lost({started:hour}),known=await f.opened(voucher),worthless=[await f.voucher({startBy:-60}),(await f.lost({started:hour})).voucher,{code:'ABCD-EFGH-JKLM-NPQR'}];
  f.ended.length=0;
  for(const {code} of worthless)assert.equal((await f.redeem(before,code,{})).statusCode,409);
  assert.deepEqual([f.ended,f.lives(known)],[[],true]);
 }finally{await f.cleanup();}
});

test('a new voucher keeps its worth when the other windows could not be ended, or this one has ended',{skip:!url},async()=>{
 const f=await setup();
 try{
  const state=async voucher=>(await f.pool.query('SELECT state FROM issued_vouchers WHERE id=$1',[voucher.id])).rows[0].state;
  // The newest code opens the guest with every setting of the switch for several phones.
  const first=await f.lost({started:hour}),{guest}=first;let {voucher}=first;
  for(const [way,extra] of [['own',{reopen:true}],['own',{}],['paired',{reopen:true}]]){
   const window=way==='own'?await f.opened(voucher):f.window(),fresh=await f.voucher(way==='paired'?{paired:guest}:{});
   f.state.ending=async()=>false;refused(await f.redeem(window,fresh.code,extra),'identity_unavailable',503);f.state.ending=null;
   assert.deepEqual([await state(fresh),await f.owner(fresh)],['valid',[]],way);
   // The same request works as soon as identity answers, also when the empty window has become the guest's by then.
   const answer=await f.redeem(window,fresh.code,extra);assert.equal(answer.statusCode,200,answer.body);assert.deepEqual(await f.owner(fresh),[guest]);voucher=fresh;
  }
  // Of two windows that redeem at once one ends the other, whose code stays good.
  const windows=[await f.opened(voucher),await f.opened(voucher)],codes=[await f.voucher(),await f.voucher()];
  const answers=await Promise.all(windows.map((who,index)=>f.redeem(who,codes[index].code)));
  assert.deepEqual(answers.map(answer=>answer.statusCode).sort(),[200,401]);
  assert.deepEqual(windows.map(f.lives),answers.map(answer=>answer.statusCode===200));
  assert.deepEqual(await Promise.all(codes.map(state)),answers.map(answer=>answer.statusCode===200?'redeemed':'valid'));
  // A double tap is one bundle, and ends the other windows once.
  const only=f.window(),tapped=await f.voucher();f.ended.length=0;
  assert.deepEqual((await Promise.all([f.redeem(only,tapped.code),f.redeem(only,tapped.code)])).map(answer=>[answer.statusCode,answer.json().replayed]).sort(),[[200,false],[200,true]]);
  assert.equal(f.ended.length,1);
 }finally{await f.cleanup();}
});

test('vouchers, payments and opened windows of one guest take turns and never wait for each other for ever',{skip:!url},async()=>{
 const f=await setup(),pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const deadlocks=async()=>{await f.pool.query('SELECT pg_stat_clear_snapshot()');return Number((await f.pool.query('SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()')).rows[0].deadlocks);};
 const inTime=(work,ms=20000)=>{let timer;return Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('still waiting')),ms);})]).finally(()=>clearTimeout(timer));};
 try{
  const before=await deadlocks();
  // Whoever still waits for a voucher or an order does not hold the guest yet. So nobody who holds
  // the guest can be waiting for one of them.
  const held=await f.pool.connect();
  try{
   for(const [table,start] of [['issued_vouchers',async guest=>{const {id,code}=await f.voucher();return [id,()=>f.redeem(guest.before,code,{})];}],
    ['issued_vouchers',async guest=>[guest.voucher.id,()=>f.redeem(f.window(),guest.voucher.code)]],
    ['purchase_orders',async guest=>{const id=await f.order(guest.before);return [id,()=>f.checkout(guest.before,id)];}]]){
    const guest=await f.lost({started:hour}),[id,request]=await start(guest);
    await held.query('BEGIN');const {pid}=(await held.query(`SELECT pg_backend_pid() AS pid FROM ${table} WHERE id=$1 FOR UPDATE`,[id])).rows[0];
    const answer=request();
    await inTime((async()=>{while(!(await f.pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).rowCount)await pause(20);})());
    assert.equal((await f.pool.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS free',['guest-windows:'+guest.guest])).rows[0].free,true,table);
    await held.query('ROLLBACK');assert.equal((await inTime(answer)).statusCode,200);
   }
  }finally{await held.query('ROLLBACK');held.release();}
  // While the first one holds the guest and identity thinks, the others arrive. Each way round.
  const work={
   voucher:async guest=>f.redeem(guest.before,(await f.voucher()).code),
   payment:async guest=>f.checkout(guest.before,await f.order(guest.before)),
   opened:async guest=>f.redeem(f.window(),(await f.voucher({paired:guest.guest})).code),
  };
  for(const first of Object.keys(work)){
   const guest=await f.lost({started:hour}),later=[];
   f.state.ending=async()=>{f.state.ending=null;for(const [name,start] of Object.entries(work))if(name!==first)later.push(start(guest).then(answer=>[name,answer]));await pause(300);};
   const answers=await inTime(work[first](guest).then(async answer=>[[first,answer],...await Promise.all(later)]));
   assert.equal(answers.length,3);
   // Once the guest pays, a code opens nothing more; everything else succeeds.
   for(const [name,answer] of answers)assert.ok(answer.statusCode===200||(name==='opened'&&answer.json().error==='voucher_needs_help'),`${first} first, ${name}: ${answer.body}`);
   assert.ok(f.lives(guest.before));
  }
  // Everything of one guest at the same moment, several times over.
  f.state.ending=()=>pause(5);
  for(let round=0;round<4;round++){
   const {guest,before:mine,voucher}=await f.lost({started:hour}),orders=[await f.order(mine),await f.order(mine)];
   const fresh=await Promise.all([{},{},{paired:guest},{paired:guest}].map(options=>f.voucher(options)));
   const answers=await inTime(Promise.all([
    f.redeem(mine,fresh[0].code),f.redeem(mine,fresh[1].code,{}),f.redeem(f.window(),fresh[2].code),f.redeem(f.window(),fresh[3].code),
    ...orders.map(order=>f.checkout(mine,order)),f.askCashCode(mine),f.redeem(f.window(),voucher.code),f.redeem(f.window(),voucher.code),f.redeem(f.window(),fresh[2].code)]));
   // 503 would be a broken deadlock or a used-up pool.
   for(const answer of answers)assert.ok([200,201,401,409].includes(answer.statusCode),answer.body);
   assert.deepEqual(answers.slice(0,2).map(answer=>answer.statusCode),[200,200]);assert.deepEqual(answers.slice(4,7).map(answer=>answer.statusCode),[200,200,201]);
   assert.ok(f.lives(mine));
  }
  assert.equal(await deadlocks(),before);
 }finally{await f.cleanup();}
});

test('a window with something of its own keeps its guest',{skip:!url},async()=>{
 const f=await setup();
 try{
  const {voucher}=await f.lost({started:hour});
  for(const own of ['voucher','running voucher','card bundle','card payment','cash code','paid cash code']){
   const window=f.window();
   if(own==='voucher')await f.redeem(window,(await f.voucher()).code,{});
   if(own==='running voucher'){const mine=await f.voucher();await f.redeem(window,mine.code,{});await f.use(mine);}
   if(own==='card bundle')await f.cardBundle(window.customer);
   if(own==='card payment')await f.cardPayment(window.customer,'pending');
   if(own==='cash code')await f.cashCode(window.customer);
   if(own==='paid cash code')await f.voucher({paired:window.customer});
   refused(await f.redeem(window,voucher.code),'voucher_window_in_use');
   assert.equal(f.asked.pop().forBrowser,false,own);
   assert.equal(f.sessions.get(window.cookie.split('=')[1]).ended,undefined,own);
  }
  // Everything here is used up or never came to anything, so nothing is out of reach afterwards.
  const window=f.window(),mine=await f.voucher();
  await f.redeem(window,mine.code,{});await f.use(mine,{started:20*day});await f.cardBundle(window.customer,{ended:true});await f.cardPayment(window.customer,'failed');await f.cashCode(window.customer,{expires:-60});
  assert.equal((await f.redeem(window,voucher.code)).statusCode,200);
 }finally{await f.cleanup();}
});

test('accounts never open with a code, and a signed-in customer stays signed in',{skip:!url},async()=>{
 const f=await setup();
 try{
  const theirs=await f.lost({started:hour}),guests=await f.lost({started:hour}),member=f.window(),busy=f.window();
  for(const id of [theirs.guest,member.customer,busy.customer])f.accounts.add(id);
  await f.redeem(busy,(await f.voucher()).code,{});
  refused(await f.redeem(f.window(),theirs.voucher.code),'voucher_in_account');
  for(const window of [member,busy]){
   refused(await f.redeem(window,guests.voucher.code),'voucher_signed_in');
   refused(await f.redeem(window,theirs.voucher.code),'voucher_in_account');
   assert.equal(f.sessions.get(window.cookie.split('=')[1]).ended,undefined);
  }
  // The account comes first, also when it has more than this code or the window is in use.
  await f.cardBundle(theirs.guest);refused(await f.redeem(f.window(),theirs.voucher.code),'voucher_in_account');
  const used=f.window();await f.cardBundle(used.customer);refused(await f.redeem(used,theirs.voucher.code),'voucher_in_account');
  // In the account itself the code is the customer's own.
  const own=(await f.redeem(theirs.before,theirs.voucher.code)).json();
  assert.equal(own.replayed,true);assert.deepEqual(Object.keys(own),['entitlementId','replayed'],'the two further fields are for guests');
 }finally{await f.cleanup();}
});

test('a code sold for a cash code works in a new window before it was ever redeemed',{skip:!url},async()=>{
 const f=await setup();
 try{
  const lost=f.window(),voucher=await f.voucher({paired:lost.customer}),window=f.window();
  const answer=await f.redeem(window,voucher.code);
  assert.equal(answer.statusCode,200,answer.body);assert.equal(answer.json().replayed,false);
  assert.equal(answer.json().customerId,lost.customer);assert.ok(!('firstUsedAt' in answer.json()),'nobody has used this code before');
  assert.ok(answer.headers['set-cookie']);assert.deepEqual(await f.owner(voucher),[lost.customer]);
  assert.deepEqual((await f.pool.query('SELECT state,redeemed_by FROM issued_vouchers WHERE id=$1',[voucher.id])).rows,[{state:'redeemed',redeemed_by:lost.customer}]);
  const again=await f.redeem(window,voucher.code);
  assert.deepEqual([again.json().entitlementId,again.headers['set-cookie']],[answer.json().entitlementId,answer.headers['set-cookie']]);
  // Refused means not redeemed: the code keeps its full worth.
  const account=f.window(),theirs=await f.voucher({paired:account.customer});f.accounts.add(account.customer);
  refused(await f.redeem(f.window(),theirs.code),'voucher_in_account');
  const down=await f.voucher({paired:lost.customer}),waiting=f.window();
  const real=process.env.IDENTITY_URL;let calls=0;
  const half=createServer((req,res)=>{if(req.method==='GET'){++calls;res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({customerId:waiting.customer,guest:true}));}else{res.writeHead(503);res.end('{}');}});
  await new Promise(resolve=>half.listen(0,'127.0.0.1',resolve));process.env.IDENTITY_URL=`http://127.0.0.1:${half.address().port}`;
  try{refused(await f.redeem(waiting,down.code),'unavailable',503);assert.equal(calls,1);}finally{process.env.IDENTITY_URL=real;await new Promise(resolve=>half.close(resolve));}
  for(const kept of [theirs,down])assert.equal((await f.pool.query('SELECT state FROM issued_vouchers WHERE id=$1',[kept.id])).rows[0].state,'valid');
 }finally{await f.cleanup();}
});

test('a lost answer, a double tap and a stranger without a session',{skip:!url},async()=>{
 const f=await setup();
 try{
  const {guest,voucher}=await f.lost({started:hour}),window=f.window(),other=await f.lost({started:hour});
  f.state.loseAnswer=true;refused(await f.redeem(window,voucher.code),'unavailable',503);
  // The window's own session has ended by now. The same request still brings the guest.
  const again=await f.redeem(window,voucher.code);
  assert.equal(again.statusCode,200,again.body);const cookie=again.headers['set-cookie'];assert.ok(cookie);
  assert.deepEqual((await f.redeem(window,voucher.code)).headers['set-cookie'],cookie);
  assert.deepEqual(await f.owner(voucher),[guest]);
  // That ended cookie opens nobody else, and tells nothing about other codes.
  const expired=await f.voucher({startBy:-60}),fresh=await f.voucher(),account=await f.lost({started:hour});f.accounts.add(account.guest);
  for(const who of [window,{cookie:cookieOf(randomBytes(32).toString('base64url'))}]){
   for(const code of [other.voucher.code,expired.code,fresh.code])refused(await f.redeem(who,code),'not_authenticated',401);
  }
  const stranger={cookie:cookieOf(randomBytes(32).toString('base64url'))};
  for(const code of [voucher.code,account.voucher.code,'ABCD-EFGH-JKLM-NPQR'])refused(await f.redeem(stranger,code),'not_authenticated',401);
  for(const who of [null,{cookie:'pamofi_demo_session=short'}])refused(await f.redeem(who,voucher.code),'not_authenticated',401);
  assert.equal((await f.pool.query('SELECT state FROM issued_vouchers WHERE id=$1',[fresh.id])).rows[0].state,'valid');
  f.state.down=true;refused(await f.redeem(window,voucher.code),'identity_unavailable',503);f.state.down=false;
  refused(await f.redeem(f.window(),voucher.code,{reopen:true},{from:'https://untrusted.example.test'}),'origin_rejected',403);
  const tapped=f.window(),answers=await Promise.all([f.redeem(tapped,other.voucher.code),f.redeem(tapped,other.voucher.code)]);
  assert.deepEqual(answers.map(answer=>answer.statusCode),[200,200]);assert.equal(new Set(answers.map(answer=>answer.headers['set-cookie'])).size,1);
 }finally{await f.cleanup();}
});

test('twenty openings a day, and ten tries a minute with or without a session',{skip:!url},async()=>{
 const f=await setup();
 try{
  const {voucher}=await f.lost({started:hour});
  for(let index=0;index<20;index++)assert.equal((await f.redeem(f.window(),voucher.code)).statusCode,200);
  refused(await f.redeem(f.window(),voucher.code),'voucher_open_limit');
  for(const who of [f.window(),{cookie:cookieOf(randomBytes(32).toString('base64url'))}]){
   const known=f.sessions.has(who.cookie.split('=')[1]);
   // Requests with and without the field count together.
   for(let index=0;index<10;index++)assert.equal((await f.redeem(who,'ABCD-EFGH-JKLM-NPQR',known&&index%2?{}:{reopen:true})).statusCode,known?409:401);
   const limited=await f.redeem(who,voucher.code);refused(limited,'voucher_redemption_rate_limited',429);assert.ok(Number(limited.headers['retry-after'])>0);
  }
 }finally{await f.cleanup();}
});

test('only the customer cookie passes from identity to the browser',{skip:!url},async()=>{
 const f=await setup(),value=randomBytes(32).toString('base64url');let setCookie;
 const {guest,voucher}=await f.lost({started:hour}),window=f.window(),real=process.env.IDENTITY_URL;
 const odd=createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(req.method==='GET'?{customerId:window.customer,guest:true}:{setCookie}));});
 await new Promise(resolve=>odd.listen(0,'127.0.0.1',resolve));process.env.IDENTITY_URL=`http://127.0.0.1:${odd.address().port}`;
 try{
  assert.ok(guest);
  for(const bad of [undefined,'',`pamofi_demo_staff_session=${value}; Path=/`,`${cookieOf(value)}; Path=/, other=1`,`${cookieOf(value)}; Domain=example.test`,`${cookieOf('short')}; Path=/`,`${openedCookie(value)}\r\nX-Other: 1`]){
   setCookie=bad;refused(await f.redeem(window,voucher.code),'unavailable',503);
  }
  setCookie=openedCookie(value);assert.equal((await f.redeem(window,voucher.code)).headers['set-cookie'],setCookie);
 }finally{process.env.IDENTITY_URL=real;await new Promise(resolve=>odd.close(resolve));await f.cleanup();}
});

test('a guest reads the code that brings an unfinished bundle back, and the code does that',{skip:!url},async()=>{
 const f=await setup();
 try{
  // Paid with a ten-character cash code: the website redeems the voucher, and nobody has seen its code.
  const window=f.window(),paid=await f.voucher({paired:window.customer});
  assert.equal((await f.redeem(window,paid.code,{})).statusCode,200);
  for(const version of [1,2]){
   const answer=await f.access(window,{version});
   assert.equal(answer.statusCode,200,answer.body);assert.equal(answer.headers['cache-control'],'no-store');
   assert.deepEqual(answer.json().entitlements.map(item=>item.returnCode),[paid.code]);
  }
  // It stays there once the bundle runs, next to one from a printed card.
  await f.use(paid,{started:hour,used:400});
  const card=await f.voucher();assert.equal((await f.redeem(window,card.code)).statusCode,200);
  // With several phones per bundle both have the newest code, because only that one is taken then.
  const codes=phonesOn?[card.code,card.code]:[paid.code,card.code],both=(await f.access(window)).json().entitlements;
  assert.deepEqual(both.map(item=>item.returnCode),codes);
  const opened=await f.opened({code:both[0].returnCode});
  assert.equal(opened.customer,window.customer);
  assert.deepEqual((await f.access(opened)).json().entitlements.map(item=>item.returnCode),codes);
 }finally{await f.cleanup();}
});

test('a code goes to the customer who holds the bundle, in this one answer, and only while it is of use',{skip:!url},async()=>{
 const f=await setup();
 try{
  const held=await f.lost({started:hour,used:400}),other=await f.lost({started:hour}),id=(await f.access(held.before)).json().entitlements[0].id;
  // Nobody reads the code of another guest, by name or by bundle, and nobody at all without a session.
  const asked=await f.access(other.before,{query:`?customerId=${held.guest}&entitlementIds=${id}`});
  assert.deepEqual(asked.json().entitlements.map(item=>item.returnCode),[other.voucher.code]);assert.ok(!asked.body.includes(held.voucher.code));
  assert.deepEqual((await f.access(f.window())).json().entitlements,[]);
  for(const who of [null,{cookie:cookieOf(randomBytes(32).toString('base64url'))}]){
   const answer=await f.access(who);assert.deepEqual([answer.statusCode,answer.json()],[401,{error:'not_authenticated'}]);
  }
  // The balance is asked for every five seconds and needs no code.
  const usage=await f.usage(held.before);assert.equal(usage.statusCode,200,usage.body);assert.ok(!usage.body.includes(held.voucher.code.replaceAll('-',''))&&!usage.body.includes(held.voucher.code));
  // A bundle that was not paid with a code has none. With several phones per bundle the other one has none then either: its code is refused.
  const mixed=await f.lost({started:hour});await f.cardBundle(mixed.guest);
  assert.deepEqual((await f.access(mixed.before)).json().entitlements.map(item=>[item.bundle_id,item.returnCode]),[['mini',phonesOn?undefined:mixed.voucher.code],['flex',undefined]]);
  // Over, never started in time, withdrawn or given back: there is nothing left to bring back.
  const gone=[await f.lost({started:hour,used:1000}),await f.lost({started:20*day}),await f.lost({started:null,startBy:-60}),await f.lost({started:hour}),await f.lost({started:hour})];
  await f.pool.query('UPDATE purchase_entitlements SET revoked_at=now() WHERE source_voucher_id=$1',[gone[3].voucher.id]);
  await f.pool.query("INSERT INTO cash_refunds(id,sale_id,requested_by,request_key,reason,state,decided_by,decision_key,decision_note,decided_at) VALUES($1,$2,$3,$4,'Customer asked for it','approved',$5,$6,'Approved for the test',now())",[randomUUID(),gone[4].voucher.sale,randomUUID(),randomUUID(),randomUUID(),randomUUID()]);
  // A code sealed with a key that is gone cannot be read. The bundles are listed all the same.
  const sealed=await f.lost({started:hour},{readable:false});
  for(const {before} of [...gone,sealed]){
   const answer=await f.access(before);
   assert.equal(answer.statusCode,200,answer.body);assert.deepEqual(answer.json().entitlements.map(item=>'returnCode' in item),[false]);
  }
 }finally{await f.cleanup();}
});
