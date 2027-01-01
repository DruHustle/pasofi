import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomInt,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {jwtVerify} from 'jose';
import pg from 'pg';
import {buildApp} from '../dist/app.js';
const url=process.env.PAMOFI_TEST_DATABASE_URL,origin='http://localhost:5173',secret='test_identity_secret_at_least_32_bytes';
const hour=3600,day=24*hour,alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const cookieOf=value=>`pamofi_demo_session=${value}`;
const openedCookie=value=>`${cookieOf(value)}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`;

/** The prepaid service with a stand-in for identity that keeps the contract of its two routes. */
async function setup(){
 const pool=new pg.Pool({connectionString:url,max:4}),sessions=new Map(),accounts=new Set(),opened=new Map(),asked=[],customers=[],sales=[],orders=[];
 const state={down:false,loseAnswer:false};
 const server=createServer(async(req,res)=>{
  const answer=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  try{
   const {payload}=await jwtVerify((req.headers.authorization??'').replace(/^Bearer /,''),new TextEncoder().encode(secret),{issuer:'prepaid-access',subject:'prepaid-access',audience:'identity'});
   const token=/pamofi_demo_session=([\w-]{43})/.exec(req.headers.cookie??'')?.[1],session=sessions.get(token),live=session&&!session.ended;
   if(state.down)return answer(503,{error:'identity_unavailable'});
   if(req.method==='GET'&&req.url==='/internal/v1/session'&&payload.scope==='identity:resolve')
    return live?answer(200,{customerId:session.customer,guest:!accounts.has(session.customer)}):answer(401,{error:'not_authenticated'});
   if(req.method!=='POST'||req.url!=='/internal/v1/guest-sessions'||payload.scope!=='identity:open-guest')return answer(404,{});
   let text='';for await(const part of req)text+=part;
   const {customerId}=JSON.parse(text);asked.push({customerId,forBrowser:!!req.headers.cookie});
   if(accounts.has(customerId))return answer(409,{error:'member_target'});
   if(session&&accounts.has(session.customer))return answer(409,{error:'member_session'});
   const before=session?.became?.customerId===customerId?session.became.value:null;
   if(!before&&!live)return answer(401,{error:'not_authenticated'});
   if(!before&&(opened.get(customerId)??0)>=5)return answer(409,{error:'too_many'});
   const value=before??randomBytes(32).toString('base64url');
   if(!before){opened.set(customerId,(opened.get(customerId)??0)+1);sessions.set(value,{customer:customerId});Object.assign(session,{ended:true,became:{customerId,value}});}
   if(state.loseAnswer){state.loseAnswer=false;return req.socket.destroy();}
   return answer(200,{setCookie:openedCookie(value)});
  }catch{answer(401,{error:'unauthorized'});}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const env={DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',PUBLIC_ORIGIN:origin,IDENTITY_URL:`http://127.0.0.1:${server.address().port}`,INTERNAL_IDENTITY_SECRET:secret,
  PAMOFI_COMMERCE_ENABLED:'true',VOUCHER_DELIVERY_ACTIVE_KEY_ID:'v1',VOUCHER_DELIVERY_KEYS_JSON:JSON.stringify({v1:randomBytes(32).toString('base64')}),PAYMENT_RECONCILIATION_WORKER_ENABLED:'false'};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 const app=buildApp(),sealed=()=>[randomBytes(32),randomBytes(12),randomBytes(16)];
 const f={
  pool,state,asked,accounts,sessions,
  /** A browser window with a guest of its own, or one more window of `customer`. */
  window(customer=randomUUID()){const value=randomBytes(32).toString('base64url');sessions.set(value,{customer});if(!customers.includes(customer))customers.push(customer);return {customer,cookie:cookieOf(value)};},
  /** An agent's sale; `paired` sells it for that customer's own cash code. Times are seconds from now. */
  async voucher({paired=null,startBy=30*day,bundle='mini',timeOnly=false}={}){
   const sale=randomUUID(),id=randomUUID(),code=Array.from({length:16},()=>alphabet[randomInt(alphabet.length)]).join('');sales.push(sale);
   await pool.query(`INSERT INTO agent_sales(id,agent_id,site_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,start_by,allowance_type)
    VALUES($1,$2,$3,$4,$5,50,'USD',$6,$7,now()+make_interval(secs=>$8::float8),$9)`,[sale,randomUUID(),randomUUID(),randomUUID(),bundle,timeOnly?null:1000,7*day,startBy,timeOnly?'time_only':'metered']);
   const [cipher,iv,tag]=sealed();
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
  async cardPayment(customer,attempt){
   const id=randomUUID();orders.push(id);
   await pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,purchase_mode) VALUES($1::uuid,$2,$1::uuid::text,'flex',100,'USD',1000,3600,'awaiting_payment',now()+interval '10 minutes','checkout')",[id,customer]);
   await pool.query("INSERT INTO provider_payment_attempts(id,order_id,customer_id,request_key,site_id,method_code,provider,state) VALUES($1,$2,$3,$4,$5,'STRIPE_CARD','stripe_test',$6)",[randomUUID(),id,customer,randomUUID(),randomUUID(),attempt]);
  },
  redeem:(who,code,extra={reopen:true},{version=1,from=origin}={})=>app.inject({method:'POST',url:`/v${version}/vouchers/redeem`,headers:{origin:from,...(who?{cookie:who.cookie}:{})},payload:{code,...extra}}),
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
   for(const table of ['access_grants','purchase_entitlements','receipt_pairings','provider_payment_attempts'])await pool.query(`DELETE FROM ${table} WHERE customer_id=ANY($1::uuid[])`,[customers]);
   await pool.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[orders]);
   await pool.query('DELETE FROM cash_refunds WHERE sale_id=ANY($1::uuid[])',[sales]);
   for(const [table,column] of [['agent_sale_deliveries','sale_id'],['issued_vouchers','sale_id'],['agent_sales','id']])await pool.query(`DELETE FROM ${table} WHERE ${column}=ANY($1::uuid[])`,[sales]);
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
  const entitlement=(await f.pool.query('SELECT id FROM purchase_entitlements WHERE source_voucher_id=$1',[voucher.id])).rows[0].id;
  assert.deepEqual(answer.json(),{entitlementId:entitlement,replayed:true});
  assert.equal(answer.headers['cache-control'],'no-store');
  const cookie=answer.headers['set-cookie'];assert.match(cookie,/^pamofi_demo_session=[\w-]{43}; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Lax$/);
  // The bundle stays where it is; nothing is added and nothing moves.
  assert.deepEqual(await f.owner(voucher),[guest]);assert.deepEqual(await f.counts(),before);
  assert.deepEqual(f.asked,[{customerId:guest,forBrowser:true}]);
  // In the opened window the code is the guest's own, as today.
  const own=await f.redeem({cookie:cookie.split(';')[0]},voucher.code);
  assert.deepEqual([own.statusCode,own.json(),own.headers['set-cookie']],[200,{entitlementId:entitlement,replayed:true},undefined]);
  assert.equal(f.asked.length,1);
  // Not started yet works the same, and so does the newer address of this route.
  const waiting=await f.lost(null);
  assert.equal((await f.redeem(f.window(),waiting.voucher.code,{reopen:true},{version:2})).headers['set-cookie']?.startsWith('pamofi_demo_session='),true);
 }finally{await f.cleanup();}
});

test('a request without reopen is answered as before, whoever holds the code',{skip:!url},async()=>{
 const f=await setup();
 try{
  const used=await f.lost({started:hour}),ended=await f.lost({started:20*day}),paired=await f.voucher({paired:f.window().customer}),old=await f.voucher({startBy:-60}),account=await f.lost({started:hour});
  f.accounts.add(account.guest);
  const plain=(await f.redeem(used.before,used.voucher.code,{})),names=Object.keys(plain.headers).sort();
  assert.equal(plain.statusCode,200);assert.equal(plain.json().replayed,true);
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
  assert.equal((await f.redeem(f.window(),voucher.code)).statusCode,200);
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
  assert.equal((await f.redeem(theirs.before,theirs.voucher.code)).json().replayed,true);
 }finally{await f.cleanup();}
});

test('a code sold for a cash code works in a new window before it was ever redeemed',{skip:!url},async()=>{
 const f=await setup();
 try{
  const lost=f.window(),voucher=await f.voucher({paired:lost.customer}),window=f.window();
  const answer=await f.redeem(window,voucher.code);
  assert.equal(answer.statusCode,200,answer.body);assert.equal(answer.json().replayed,false);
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

test('five openings a day, and ten tries a minute with or without a session',{skip:!url},async()=>{
 const f=await setup();
 try{
  const {voucher}=await f.lost({started:hour});
  for(let index=0;index<5;index++)assert.equal((await f.redeem(f.window(),voucher.code)).statusCode,200);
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
