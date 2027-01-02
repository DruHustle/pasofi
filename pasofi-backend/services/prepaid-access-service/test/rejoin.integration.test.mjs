import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {SignJWT,jwtVerify} from 'jose';
import pg from 'pg';
import {buildApp} from '../dist/app.js';
import {issueGrant,markNasRestart,reconcileGrant,recordAccounting} from '../dist/grants.js';
import {rejoin} from '../dist/rejoin.js';
import {phonesOn} from './fixtures/phones.mjs';

// A phone that was online before comes back by its Wi-Fi address. The network
// service vouches for the phone; only the ledger decides whether it may connect.
const url=process.env.PAMOFI_TEST_DATABASE_URL,skip=!url;
const signedIn=async()=>true;
async function customer(){
 const pool=new pg.Pool({connectionString:url,max:6}),id=randomUUID(),site=randomUUID(),nas=randomUUID(),orders=[],keys=[];
 const buy=async({bytes=100000,seconds=604800,bundle='mini'}={})=>{
  // No bytes: a bundle without a data limit.
  const order=randomUUID(),entitlement=randomUUID(),mode=bytes===null?'time_only':'metered';orders.push(order);
  await pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,allowance_type) VALUES($1,$2,$3,$4,50,'USD',$5,$6,'payment_confirmed',now()+interval '15 minutes',$7)",[order,id,randomUUID(),bundle,bytes,seconds,mode]);
  await pool.query("INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by,allowance_type) VALUES($1,$2,$3,$4,$5,$6,now()+interval '30 days',$7)",[entitlement,order,id,bundle,bytes,seconds,mode]);
  return entitlement;
 };
 const event=(grant,sessionId)=>({grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId});
 const packet=(connection,kind,upload=0n,download=0n,extra={})=>recordAccounting(pool,{...connection.event,kind,upload,download,...extra});
 // An ordinary sign-in on the website; the network service remembers its key.
 const connect=async()=>{
  const key=randomUUID(),sessionId=`s-${randomUUID()}`,grant=await issueGrant(pool,id,site,nas,key,sessionId);keys.push(key);
  const connection={key,grant,event:event(grant,sessionId)};
  await packet(connection,'start');
  return connection;
 };
 // The phone's question, as the network service passes it on. Like there, a key
 // is remembered only when it was let in.
 const ask=async({tap=false,standing=signedIn,...change}={})=>{
  const request={customerId:id,siteId:site,nasId:nas,requestKey:randomUUID(),sessionId:`s-${randomUUID()}`,tap,contractVersion:1,priorKeys:[...keys],...change};
  const answer=await rejoin(pool,request,standing);
  if('refused' in answer)return answer.refused;
  if(!keys.includes(request.requestKey))keys.push(request.requestKey);
  return {request,key:request.requestKey,grant:answer.grant,event:event(answer.grant,request.sessionId)};
 };
 // What the clean-up worker reports after it asked the router.
 const router=async(connection,absent,{ago=0,fenced=120000}={})=>{
  const now=(await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime()-ago;
  return reconcileGrant(pool,{...connection.event,observationId:randomUUID(),observedAt:new Date(now).toISOString(),credentialRevokedAt:new Date(now-fenced).toISOString(),absent});
 };
 const row=connection=>pool.query('SELECT * FROM access_grants WHERE id=$1',[connection.grant.id]).then(result=>result.rows[0]);
 const open=()=>pool.query("SELECT count(*)::int AS n FROM access_grants WHERE customer_id=$1 AND state<>'closed'",[id]).then(result=>result.rows[0].n);
 const held=()=>pool.query('SELECT reason FROM network_account_holds WHERE customer_id=$1',[id]).then(result=>result.rows[0]?.reason??null);
 const consumed=entitlement=>pool.query('SELECT consumed_bytes::text AS used FROM purchase_entitlements WHERE id=$1',[entitlement]).then(result=>Number(result.rows[0].used));
 const close=async()=>{
  await pool.query('DELETE FROM network_account_holds WHERE customer_id=$1',[id]);
  await pool.query('DELETE FROM access_grants WHERE customer_id=$1',[id]);
  await pool.query('DELETE FROM purchase_entitlements WHERE customer_id=$1',[id]);
  await cleanupInvoiceEvidence(pool,{orderIds:orders});await pool.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[orders]);
  await pool.end();
 };
 // The database compares two times: a date here ends at the millisecond, and both may fall into the same one.
 const later=async(connection,after,before)=>(await pool.query(`SELECT ${after}>${before} AS later FROM access_grants WHERE id=$1`,[connection.grant.id])).rows[0].later;
 return {later,pool,id,site,nas,keys,buy,connect,ask,packet,router,row,open,held,consumed,close};
}
const withCustomer=(name,work)=>test(name,{skip},async()=>{const c=await customer();try{await work(c);}finally{await c.close();}});

withCustomer('a phone whose session ended is let in at once, and its usage is counted exactly once',async c=>{
 const bundle=await c.buy(),first=await c.connect();
 await c.pool.query("UPDATE access_grants SET issued_at=now()-interval '10 minutes' WHERE id=$1",[first.grant.id]);
 await c.packet(first,'interim',100n,200n);
 await c.packet(first,'stop',150n,250n);
 // The Stop alone keeps an ordinary sign-in waiting for clean-up.
 await assert.rejects(issueGrant(c.pool,c.id,c.site,c.nas,randomUUID(),'another'),{code:'session_pending_or_active'});
 const second=await c.ask();
 assert.equal(second.grant.reserved_bytes,'99600','the rest of the same bundle');
 const old=await c.row(first);
 assert.equal(old.state,'closed');assert.ok(old.closed_at);assert.ok(old.absent_verified_at);assert.ok(old.credential_fenced_at);
 assert.deepEqual((await c.pool.query("SELECT detail FROM grant_reconciliation_events WHERE grant_id=$1 AND kind='closed'",[first.grant.id])).rows,[{detail:{settlement:'rejoined'}}]);
 // Everything that can still arrive about the first session changes nothing.
 assert.equal((await c.packet(first,'stop',150n,250n)).state,'closed');
 assert.equal((await c.packet(first,'interim',120n,210n)).state,'closed');
 assert.equal((await c.router(first,true)).state,'closed');
 // A sighting from before the end, delivered late by a slow router.
 assert.equal((await c.router(first,false,{ago:1000})).state,'closed');
 assert.equal(await c.held(),null);
 await c.packet(second,'start');await c.packet(second,'interim',10n,20n);await c.packet(second,'stop',30n,40n);
 const third=await c.ask();
 assert.equal(third.grant.reserved_bytes,'99530');
 assert.equal(await c.consumed(bundle),470);assert.equal(await c.open(),1);assert.equal(await c.held(),null);
});

withCustomer('a question that overtakes the Stop waits, and is answered as soon as the Stop is there',async c=>{
 await c.buy();const first=await c.connect();
 await c.packet(first,'interim',10n,10n);
 assert.equal(await c.ask(),'wait');
 const marked=await c.row(first);
 assert.equal(await c.later(first,'rejoin_asked_at','last_accounting_at'),true);
 assert.equal(marked.state,'active','asking neither ends nor disconnects anything');assert.equal(marked.disconnect_requested_at,null);
 await c.packet(first,'stop',20n,20n);
 assert.ok((await c.ask()).grant);assert.equal(await c.open(),1);
});

withCustomer('a phone that is online twice stays online once',async c=>{
 const bundle=await c.buy(),first=await c.connect();
 assert.equal(await c.ask(),'wait');assert.equal(await c.ask(),'wait');
 await c.packet(first,'interim',500n,500n);
 assert.equal((await c.row(first)).state,'active');assert.equal(await c.open(),1);
 assert.equal(await c.consumed(bundle),1000);
});

withCustomer('a connection on another phone or router is left alone',async c=>{
 await c.buy();const first=await c.connect();
 await c.packet(first,'stop');
 assert.equal(await c.ask({priorKeys:[]}),'wait');
 assert.equal(await c.ask({priorKeys:[randomUUID()]}),'wait');
 const row=await c.row(first);assert.equal(row.rejoin_asked_at,null);assert.equal(row.state,'uncertain');
});

withCustomer('the same question repeated gets the same answer until the session starts',async c=>{
 await c.buy();const first=await c.ask({tap:true}),same={requestKey:first.request.requestKey,sessionId:first.request.sessionId};
 const again=await c.ask(same);
 assert.equal(again.grant.id,first.grant.id);assert.equal(again.grant.generation,first.grant.generation);assert.equal(again.grant.reserved_bytes,first.grant.reserved_bytes);
 await c.packet(first,'start');
 // A late duplicate must not hand the router the full allowance a second time.
 assert.equal(await c.ask(same),'wait');
 assert.equal((await c.row(first)).rejoin_asked_at,null);assert.equal(await c.open(),1);
});

withCustomer('two questions at the same moment open one connection',async c=>{
 await c.buy();const first=await c.connect();await c.packet(first,'stop',5n,5n);
 const answers=await Promise.all(Array.from({length:6},()=>c.ask()));
 assert.equal(answers.filter(answer=>answer.grant).length,1);
 assert.deepEqual([...new Set(answers.filter(answer=>!answer.grant))],['wait']);
 assert.equal(await c.open(),1);assert.equal(await c.held(),null);
});

withCustomer('a bundle that has ended is named, for a day',async c=>{
 const bundle=await c.buy({bytes:1000}),first=await c.connect();
 await c.packet(first,'interim',400n,600n);await c.packet(first,'stop',400n,600n);
 assert.equal(await c.ask(),'used-up');assert.equal(await c.ask({tap:true}),'used-up');
 assert.equal((await c.row(first)).state,'closed','the answer also ends the finished connection');
 await c.pool.query("UPDATE access_grants SET last_accounting_at=now()-interval '25 hours' WHERE id=$1",[first.grant.id]);
 assert.equal(await c.ask(),'none');
 // Ended by time, with data left.
 const set=(left,from='now()')=>c.pool.query(`UPDATE purchase_entitlements SET consumed_bytes=0,activated_at=${from}-make_interval(secs=>validity_seconds)+$2::interval WHERE id=$1`,[bundle,left]);
 await set('-1 hour');assert.equal(await c.ask(),'used-up');
 await set('-25 hours');assert.equal(await c.ask(),'none');
 // The router needs at least 31 seconds.
 await set('25 seconds');assert.equal(await c.ask(),'used-up');assert.equal(await c.ask({tap:true}),'used-up');
 await set('1 minute');assert.ok((await c.ask()).grant);
});

withCustomer('a waiting bundle starts only when somebody presses the button',async c=>{
 await c.buy({bytes:1000});const first=await c.connect();await c.packet(first,'stop',500n,500n);
 const waiting=await c.buy({bytes:7000});
 assert.equal(await c.ask(),'next');assert.equal(await c.ask(),'next');
 assert.equal((await c.pool.query('SELECT activated_at FROM purchase_entitlements WHERE id=$1',[waiting])).rows[0].activated_at,null);
 const next=await c.ask({tap:true});
 assert.equal(next.grant.reserved_bytes,'7000');
});

withCustomer('a next bundle is offered only to a phone that can start it at this site',async c=>{
 const saved=Object.fromEntries(['PAMOFI_TIME_ONLY_NETWORK_ENABLED','PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON'].map(key=>[key,process.env[key]]));
 Object.assign(process.env,{PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:JSON.stringify([c.site])});
 try{
  await c.buy({bytes:1000});const first=await c.connect();await c.packet(first,'stop',500n,500n);
  await c.buy({bytes:null});
  // Remembered from an app that knows no bundle without a data limit: no button that cannot work.
  for(const tap of [false,true])assert.equal(await c.ask({tap,contractVersion:1}),'none');
  assert.equal(await c.ask({contractVersion:2}),'next');
  process.env.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON=JSON.stringify([randomUUID()]);
  for(const tap of [false,true])assert.equal(await c.ask({tap,contractVersion:2}),'none');
  process.env.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON=JSON.stringify([c.site]);
  const next=await c.ask({tap:true,contractVersion:2});assert.equal(next.grant.allowance_type,'time_only');
  await c.packet(next,'start');await c.packet(next,'stop',5n,5n,{customerEnded:true});
  assert.equal(await c.ask({contractVersion:2}),'paused');assert.equal(await c.ask({contractVersion:1}),'none');
 }finally{for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});

// The website fetched the details while the phone was offline. Then the phone came back by
// its address, and the router ended that connection in favour of these details.
withCustomer('an ordinary sign-in right after the connection by address goes on, and ends the pause',async c=>{
 const bundle=await c.buy(),ordinary=(priorKeys,key=randomUUID(),sessionId=`s-${randomUUID()}`)=>issueGrant(c.pool,c.id,c.site,c.nas,key,sessionId,1,priorKeys).then(grant=>{c.keys.push(key);return {key,grant,event:{grantId:grant.id,siteId:c.site,nasId:c.nas,generation:grant.generation,sessionId}};});
 const waits=keys=>assert.rejects(ordinary(keys),{code:'session_pending_or_active'});
 const back=await c.ask({tap:true});await c.packet(back,'start');await c.packet(back,'interim',100n,100n);
 await c.pool.query("UPDATE access_grants SET issued_at=now()-interval '10 minutes' WHERE id=$1",[back.grant.id]);
 await waits([...c.keys]);// The connection is still there.
 await c.packet(back,'stop',200n,200n,{customerEnded:true});
 await waits(undefined);await waits([]);await waits([randomUUID()]);// Another phone, or an older network service.
 assert.equal((await c.row(back)).state,'uncertain');
 const key=randomUUID(),sessionId='the-same-question',next=await ordinary([...c.keys],key,sessionId);
 assert.equal(next.grant.reserved_bytes,'99600');
 assert.equal((await ordinary([...c.keys],key,sessionId)).grant.id,next.grant.id,'the router repeats its question');
 const old=await c.row(back);assert.equal(old.state,'closed');assert.ok(old.absent_verified_at);assert.ok(old.credential_fenced_at);
 assert.equal((await c.packet(back,'stop',200n,200n,{customerEnded:true})).state,'closed');
 assert.equal((await c.router(back,true)).state,'closed');assert.equal((await c.router(back,false,{ago:1000})).state,'closed');
 await c.packet(next,'start');await c.packet(next,'stop',10n,10n);
 assert.ok((await c.ask()).grant,'the phone comes back by itself again');
 assert.equal(await c.open(),1);assert.equal(await c.consumed(bundle),420);assert.equal(await c.held(),null);
});

withCustomer('an ordinary sign-in never settles contradictory counters',async c=>{
 await c.buy();const first=await c.connect();
 await c.packet(first,'interim',500n,500n);await c.packet(first,'stop',400n,400n);
 await assert.rejects(issueGrant(c.pool,c.id,c.site,c.nas,randomUUID(),'another',1,[...c.keys]),{code:'session_pending_or_active'});
 assert.equal((await c.row(first)).state,'uncertain');assert.equal(await c.open(),1);
});

withCustomer('a customer who disconnected on the router page stays offline until somebody presses Connect',async c=>{
 await c.buy();const first=await c.connect();
 await c.packet(first,'stop',1n,1n,{customerEnded:true});
 assert.equal(await c.ask(),'paused');assert.equal(await c.ask(),'paused');
 const second=await c.ask({tap:true});assert.ok(second.grant);
 // From here on the phone comes back by itself again.
 await c.packet(second,'start');await c.packet(second,'stop',1n,1n);
 assert.ok((await c.ask()).grant);
});

withCustomer('a Stop that arrives after the connection was closed still counts as Disconnect, and never as a hold',async c=>{
 const bundle=await c.buy(),first=await c.connect();
 await c.packet(first,'interim',300n,300n);
 assert.equal(await c.ask(),'wait');
 await c.pool.query("UPDATE access_grants SET issued_at=now()-interval '10 minutes',last_accounting_at=now()-interval '50 seconds',rejoin_asked_at=now()-interval '40 seconds' WHERE id=$1",[first.grant.id]);
 assert.equal((await c.router(first,true,{ago:20000})).closed,false);
 assert.equal((await c.router(first,true)).closed,true);
 assert.equal((await c.packet(first,'stop',300n,300n,{customerEnded:true})).state,'closed');
 assert.equal(await c.held(),null);assert.equal(await c.ask(),'paused');
 assert.equal(await c.consumed(bundle),600);
});

withCustomer('an account under review, or with contradictory counters, is sent to PasoFi',async c=>{
 await c.buy();const first=await c.connect();
 await c.packet(first,'interim',500n,500n);await c.packet(first,'stop',400n,400n);
 assert.equal((await c.row(first)).accounting_anomaly,true);
 assert.equal(await c.ask(),'review');
 assert.equal((await c.row(first)).state,'uncertain','contradictory counters are never settled by a question');
 await c.pool.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'counter_review')",[c.id,first.grant.id]);
 assert.equal(await c.ask(),'review');assert.equal(await c.ask({tap:true}),'review');
});

withCustomer('no open session, no bundle and an unsupported bundle let nobody in',async c=>{
 assert.equal(await c.ask(),'none');
 await c.buy();const first=await c.connect();await c.packet(first,'stop');
 assert.equal(await c.ask({standing:async()=>false}),'none');
 assert.equal((await c.row(first)).state,'uncertain','a signed-out customer changes nothing in the ledger');
 assert.equal(await c.ask({standing:async()=>{throw Error('down');}}),'wait');
 assert.equal(await c.open(),1,'nothing is granted while nobody can tell');
 assert.equal((await c.row(first)).state,'uncertain');
});

withCustomer('a connection that began before a router restart ends, one that began after it stays',async c=>{
 const bundle=await c.buy(),first=await c.connect();
 await c.packet(first,'interim',100n,100n);
 // The router lost its power: no Stop. It is back and reports the restart.
 await c.pool.query("UPDATE access_grants SET issued_at=now()-interval '10 minutes',last_accounting_at=now()-interval '70 seconds' WHERE id=$1",[first.grant.id]);
 assert.equal((await markNasRestart(c.pool,c.site,c.nas)).affected,1);
 assert.equal((await c.row(first)).disconnect_requested_at,null);
 assert.equal(await c.ask(),'wait');
 assert.equal((await c.router(first,true,{ago:20000})).closed,false);
 assert.equal((await c.router(first,true)).closed,true);
 const second=await c.ask();assert.ok(second.grant);
 // RouterOS repeats Accounting-On. Just before and just after the Start:
 assert.equal((await markNasRestart(c.pool,c.site,c.nas)).affected,1);
 await c.packet(second,'start');
 assert.equal((await markNasRestart(c.pool,c.site,c.nas)).affected,1);
 let row=await c.row(second);
 assert.equal(row.state,'active');assert.equal(row.disconnect_requested_at,null);
 await c.packet(second,'interim',50n,50n);
 row=await c.row(second);assert.equal(row.state,'active');assert.equal(await c.later(second,'last_accounting_at','restart_seen_at'),true);
 assert.equal(await c.consumed(bundle),300);assert.equal(await c.held(),null);
});

test('the route speaks contract 1 and asks the identity service itself',{skip},async()=>{
 const secret='test_rejoin_network_secret_32_bytes_long',identitySecret='test_rejoin_identity_secret_32_bytes_long';
 const seen=[];let status=200,body='{"open":true}';
 const identity=createServer(async(request,reply)=>{
  const {payload}=await jwtVerify(request.headers.authorization.slice(7),new TextEncoder().encode(identitySecret),{issuer:'prepaid-access',subject:'prepaid-access',audience:'identity'});
  seen.push([request.method,request.url,payload.scope]);reply.writeHead(status,{'content-type':'application/json'}).end(body);
 });
 await new Promise(resolve=>identity.listen(0,'127.0.0.1',resolve));
 const env={DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',INTERNAL_RADIUS_ENABLED:'true',PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',INTERNAL_NETWORK_SECRET:secret,
  INTERNAL_IDENTITY_SECRET:identitySecret,IDENTITY_URL:`http://127.0.0.1:${identity.address().port}`,PAMOFI_PAYMENTS_ENABLED:'false'};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 const app=buildApp(),c=await customer();
 const post=async(path,payload,scope)=>{
  const token=await new SignJWT({scope}).setProtectedHeader({alg:'HS256'}).setIssuer('network').setSubject('network').setAudience('prepaid-access').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(secret));
  const reply=await app.inject({method:'POST',url:path,headers:{authorization:`Bearer ${token}`},payload});return [reply.statusCode,reply.json()];
 };
 const question=change=>({customerId:c.id,siteId:c.site,nasId:c.nas,requestKey:randomUUID(),sessionId:`s-${randomUUID()}`,tap:false,contractVersion:1,priorKeys:[...c.keys],...change});
 const ask=(change,scope='radius:rejoin')=>post('/internal/v1/radius/rejoin',question(change),scope);
 try{
  assert.deepEqual(await ask(),[409,{error:'refused',reason:'none'}]);
  assert.deepEqual(seen,[['GET',`/internal/v1/customers/${c.id}/standing`,'identity:standing']]);
  const bundle=await c.buy();
  assert.deepEqual(await ask(),[409,{error:'refused',reason:'next'}]);
  for(const scope of ['radius:grant','radius:account','radius:reconcile'])assert.equal((await ask({tap:true},scope))[0],403);
  for(const change of [{tap:undefined},{priorKeys:undefined},{priorKeys:['x']},{contractVersion:3},{customerId:'x'},{priorKeys:Array.from({length:51},()=>randomUUID())}])assert.equal((await ask(change))[0],400);
  status=503;assert.deepEqual(await ask({tap:true}),[409,{error:'refused',reason:'wait'}]);
  status=200;for(const broken of ['{}','{"open":"true"}','not json']){body=broken;assert.deepEqual(await ask({tap:true}),[409,{error:'refused',reason:'wait'}]);}
  body='{"open":false}';assert.deepEqual(await ask({tap:true}),[409,{error:'refused',reason:'none'}]);
  assert.equal(await c.open(),0);
  body='{"open":true}';
  const yes=question({tap:true}),[code,answer]=await post('/internal/v1/radius/rejoin',yes,'radius:rejoin');
  assert.equal(code,200);
  assert.deepEqual(Object.keys(answer).sort(),['deadline','endsAt','generation','grantId','issuedAt',...(phonesOn?['phones']:[]),'reservedBytes']);
  // The bundle ends a week after the connection began; the connection after a day.
  assert.equal(Date.parse(answer.endsAt)-Date.parse(answer.issuedAt),604800000);assert.equal(Date.parse(answer.deadline)-Date.parse(answer.issuedAt),86400000);
  // An ordinary sign-in is told the same end, before and after the bundle started.
  const grants=await post('/internal/v1/radius/grants',{customerId:c.id,siteId:c.site,nasId:c.nas,requestKey:yes.requestKey,sessionId:yes.sessionId},'radius:grant');
  assert.deepEqual(grants,[200,answer]);
  for(const priorKeys of [['x'],'x',Array.from({length:51},()=>randomUUID())])assert.equal((await post('/internal/v1/radius/grants',{customerId:c.id,siteId:c.site,nasId:c.nas,requestKey:yes.requestKey,sessionId:yes.sessionId,priorKeys},'radius:grant'))[0],400);
  const packet=extra=>post('/internal/v1/radius/accounting',{grantId:answer.grantId,siteId:c.site,nasId:c.nas,generation:answer.generation,sessionId:yes.sessionId,...extra},'radius:account');
  assert.equal((await packet({kind:'start',clientUpload:'0',clientDownload:'0'}))[0],200);
  assert.equal((await packet({kind:'stop',clientUpload:'5',clientDownload:'6',customerEnded:true}))[0],200);
  c.keys.push(yes.requestKey);
  assert.deepEqual(await ask(),[409,{error:'refused',reason:'paused'}]);
  await c.pool.query("UPDATE purchase_entitlements SET activated_at=now()-interval '3 days' WHERE id=$1",[bundle]);
  // The second contract answers with its own fields as well.
  const [,v2]=await ask({tap:true,contractVersion:2});
  assert.equal(v2.contractVersion,2);assert.equal(v2.allowanceType,'metered');assert.equal(v2.reservedBytes,'99989');
  assert.ok(Math.abs(Date.parse(v2.endsAt)-Date.now()-4*86400000)<60000);
  process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED='false';
  assert.deepEqual(await ask({tap:true}),[404,{error:'not_found'}]);
 }finally{
  await app.close();await c.close();await new Promise(resolve=>identity.close(resolve));
  for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
});

test('Disconnect on the website keeps the phone offline as well, Move my Wi-Fi does not',{skip},async()=>{
 const identitySecret='test_rejoin_identity_secret_32_bytes_long',c=await customer();
 const identity=createServer((_request,reply)=>{reply.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({customerId:c.id}));});
 await new Promise(resolve=>identity.listen(0,'127.0.0.1',resolve));
 const env={DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',PUBLIC_ORIGIN:'http://localhost:5173',INTERNAL_IDENTITY_SECRET:identitySecret,IDENTITY_URL:`http://127.0.0.1:${identity.address().port}`,PAMOFI_PAYMENTS_ENABLED:'false'};
 const saved=Object.fromEntries([...Object.keys(env),'PUBLIC_ORIGIN_ALIASES'].map(key=>[key,process.env[key]]));Object.assign(process.env,env);delete process.env.PUBLIC_ORIGIN_ALIASES;
 const app=buildApp();
 const disconnect=async(connection,extra)=>{const reply=await app.inject({method:'POST',url:'/v1/network/disconnect',headers:{origin:'http://localhost:5173',cookie:'x=y'},payload:{grantId:connection.grant.id,...extra}});return [reply.statusCode,reply.json()];};
 try{
  const bundle=await c.buy(),first=await c.connect();
  assert.deepEqual(await disconnect(first),[202,{state:'disconnect_pending'}]);
  assert.equal(await c.ask(),'wait');
  // The router ends the session because we asked it to, so the Stop says nothing of the customer.
  await c.packet(first,'stop',1n,1n);
  assert.equal(await c.ask(),'paused');const second=await c.ask({tap:true});assert.ok(second.grant);
  // After a power cut the earlier connection is over, but nobody has said so yet.
  await c.packet(second,'start');await c.packet(second,'interim',5n,5n);
  await c.pool.query("UPDATE access_grants SET issued_at=issued_at-interval '10 minutes',last_accounting_at=last_accounting_at-interval '5 minutes' WHERE customer_id=$1",[c.id]);
  assert.deepEqual(await disconnect(second,{move:true}),[202,{state:'disconnect_pending'}]);
  const row=await c.row(second);assert.ok(row.disconnect_requested_at);assert.equal(row.customer_ended_at,null);
  assert.equal((await c.router(second,true)).closed,true);
  const third=await c.ask();assert.ok(third.grant,'the phone the customer holds is back without a tap');
  // Now the phone is online while the customer moves the Wi-Fi to another one. The router
  // asks about it a second after its session ended, and the other phone is not in yet.
  await c.packet(third,'start');await c.packet(third,'interim',5n,5n);
  await disconnect(third,{move:true});await c.packet(third,'stop',5n,5n);
  assert.equal(await c.ask(),'wait');
  assert.equal((await c.row(third)).state,'closed','the way is free for the other phone');
  const other=await issueGrant(c.pool,c.id,c.site,c.nas,randomUUID(),'the-other-phone');
  assert.equal(await c.ask(),'wait');assert.equal(await c.open(),1);
  // If the other phone never came, nothing keeps this one out after two minutes, and a tap never waits.
  await c.pool.query('DELETE FROM access_grants WHERE id=$1',[other.id]);
  assert.equal(await c.ask(),'wait');
  await c.pool.query("UPDATE access_grants SET disconnect_requested_at=disconnect_requested_at-interval '2 minutes',stop_received_at=stop_received_at-interval '2 minutes' WHERE id=$1",[third.grant.id]);
  const fourth=await c.ask();assert.ok(fourth.grant);
  await c.packet(fourth,'start');await disconnect(fourth,{move:true});await c.packet(fourth,'stop',1n,1n);
  assert.equal(await c.ask(),'wait');const fifth=await c.ask({tap:true});assert.ok(fifth.grant);
  // Only true is a move, and a wish to be offline outlasts it.
  await c.packet(fifth,'start');assert.equal((await disconnect(fifth,{move:'later'}))[0],400);
  await disconnect(fifth,{move:false});await disconnect(fifth,{move:true});
  await c.packet(fifth,'stop',1n,1n);assert.equal(await c.ask(),'paused');
  assert.equal(await c.consumed(bundle),26);assert.equal(await c.held(),null);
 }finally{
  await app.close();await c.close();await new Promise(resolve=>identity.close(resolve));
  for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
});
