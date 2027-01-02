import {createServer} from 'node:http';
import https from 'node:https';
import {chmodSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID,X509Certificate} from 'node:crypto';
import Fastify from 'fastify';
import pg from 'pg';
import {SignJWT} from 'jose';
import {buildRadiusApp} from '../dist/radius-app.js';
import {issueRadiusCredential} from '../dist/credentials.js';
import {phoneHasher} from '../dist/known-phones.js';
import {LedgerRefused,reconciliationTick} from '../dist/reconciler.js';
import {RouterOS} from '../dist/routeros.js';
import {registerRadiusInternal} from '../../prepaid-access-service/dist/radius-internal.js';

// One made-up site: the real RADIUS listener, ledger routes, clean-up pass and
// RouterOS client on two throwaway databases. Only the router itself and the
// identity service are imitated.
export const networkUrl=process.env.PAMOFI_TEST_NETWORK_DATABASE_URL,prepaidDb=process.env.PAMOFI_TEST_DATABASE_URL;
const secret='test_known_phones_network_secret_32_bytes',identitySecret='test_known_phones_identity_secret_32_bytes';
const attr=value=>({type:'string',value:[value]});
// Locally administered addresses, which belong to no real device.
export const madeUpAddress=()=>['02',...randomBytes(5).toString('hex').toUpperCase().match(/../g)].join(':');
function certificates(dir){
 const file=name=>join(dir,name),run=args=>execFileSync('openssl',args,{stdio:'ignore'});
 run(['req','-x509','-newkey','rsa:2048','-nodes','-keyout',file('ca.key'),'-out',file('ca.crt'),'-days','1','-subj','/CN=PasoFi known phones test CA']);
 for(const name of ['server','radius']){
  run(['req','-newkey','rsa:2048','-nodes','-keyout',file(`${name}.key`),'-out',file(`${name}.csr`),'-subj',`/CN=${name}`]);
  writeFileSync(file(`${name}.ext`),name==='server'?'subjectAltName=DNS:router.invalid,DNS:radius-api,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n':'extendedKeyUsage=clientAuth\n');
  run(['x509','-req','-in',file(`${name}.csr`),'-CA',file('ca.crt'),'-CAkey',file('ca.key'),'-CAcreateserial','-out',file(`${name}.crt`),'-days','1','-extfile',file(`${name}.ext`)]);
 }
 chmodSync(file('ca.crt'),0o444);
 return Object.fromEntries(['ca.crt','server.crt','server.key','radius.crt','radius.key'].map(name=>[name,readFileSync(file(name))]));
}
/** `ledger` puts another prepaid service in the place of the real one: a function that adds its routes. */
export async function site({switchedTo='on',ledger:standIn}={}){
 const env={APP_ENV:'demo',NODE_ENV:'development',INTERNAL_RADIUS_ENABLED:'true',PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',INTERNAL_NETWORK_SECRET:secret,
  INTERNAL_IDENTITY_SECRET:identitySecret,PASOFI_KNOWN_PHONES:switchedTo,PASOFI_PAID_RADIUS_RATE_LIMIT:'5M/15M'};
 const saved=Object.fromEntries([...Object.keys(env),'IDENTITY_URL'].map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 const dir=mkdtempSync(join(tmpdir(),'pasofi-known-phones-')),c=certificates(dir);
 const network=new pg.Pool({connectionString:networkUrl,max:3,connectionTimeoutMillis:2000}),prepaid=new pg.Pool({connectionString:prepaidDb,max:6});
 const siteId=randomUUID(),nasId=randomUUID(),clientName=`phones_${randomUUID().replaceAll('-','')}`,customers=[],orders=[],lines=[];
 // First of all: if the database does not answer, no server is left open and the test ends.
 await network.query('INSERT INTO radius_nas(id,site_id,client_name,enabled) VALUES($1,$2,$3,true)',[nasId,siteId,clientName]);
 const identity={open:true,up:true};
 const identityServer=createServer((_request,reply)=>{reply.writeHead(identity.up?200:503,{'content-type':'application/json'}).end(JSON.stringify({open:identity.open}));});
 await new Promise(resolve=>identityServer.listen(0,'127.0.0.1',resolve));process.env.IDENTITY_URL=`http://127.0.0.1:${identityServer.address().port}`;
 const ledgerApp=Fastify();if(standIn)standIn(ledgerApp);else registerRadiusInternal(ledgerApp,prepaid,true);
 const ledgerUrl=await ledgerApp.listen({host:'127.0.0.1',port:0});
 const tls={ca:c['ca.crt'],cert:c['server.crt'],key:c['server.key']},listeners=[];
 async function listen({port=0,seen,...options}={}){
  const app=buildRadiusApp({pool:network,tls,clientFingerprint:new X509Certificate(c['radius.crt']).fingerprint256,prepaidUrl:ledgerUrl,networkSecret:secret,report:line=>lines.push(line),...options});
  if(seen)app.addHook('preHandler',async request=>{seen.push(request.body);});
  listeners.push(app);return {app,base:await app.listen({host:'127.0.0.1',port})};
 }
 let radius=await listen();
 const post=(path,body)=>new Promise((resolve,reject)=>{
  const request=https.request(radius.base+path,{method:'POST',ca:c['ca.crt'],cert:c['radius.crt'],key:c['radius.key'],headers:{'content-type':'application/json','x-pasofi-nas':clientName}},reply=>{
   let data='';reply.setEncoding('utf8');reply.on('data',part=>{data+=part;});reply.on('end',()=>resolve({status:reply.statusCode,body:data?JSON.parse(data):null}));});
  request.on('error',reject);request.end(JSON.stringify(body));
 });
 // The router: its list of people who are online, and nothing else. `before` and
 // `after` run around the moment at which it reads the list.
 const router={active:[],before:async()=>{},after:async()=>{},requests:[]};
 const restServer=https.createServer({key:tls.key,cert:tls.cert},async(request,reply)=>{
  const at=new URL(request.url,'https://router.invalid'),user=at.searchParams.get('user');router.requests.push([request.method,at.pathname+at.search]);
  reply.setHeader('content-type','application/json');
  if(request.method==='DELETE'){const id=decodeURIComponent(at.pathname.split('/').pop());router.active=router.active.filter(row=>row['.id']!==id);reply.end();return;}
  await router.before();const rows=router.active.filter(row=>user===null||row.user===user).map(row=>({...row}));await router.after();
  reply.end(JSON.stringify(rows));
 });
 await new Promise(resolve=>restServer.listen(0,'127.0.0.1',resolve));
 const routeros=new RouterOS({nasId,url:`https://router.invalid:${restServer.address().port}/rest/`,username:'operator',password:'test-only-secret',caFile:join(dir,'ca.crt')},
  {resolveHost:async()=>[{address:'127.0.0.1',family:4}],isPrivateAddress:address=>address==='127.0.0.1',allowNonstandardPort:true,timeoutMs:5000});
 async function ledger(path,body){
  const token=await new SignJWT({scope:'radius:reconcile'}).setProtectedHeader({alg:'HS256'}).setIssuer('network').setSubject('network').setAudience('prepaid-access').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(secret));
  const reply=await fetch(ledgerUrl+path,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body)});
  if(reply.status===409)throw new LedgerRefused();
  if(!reply.ok)throw Error('ledger_unavailable');return reply.json();
 }
 const problems=[];
 const round=reconciliationTick({pool:network,routers:new Map([[nasId,routeros]]),ledger,signal:new AbortController().signal,stopping:()=>false,phoneHash:phoneHasher(secret),report:line=>{if(!line.includes('no router control'))problems.push(line);}});// that one is about other sites
 async function customer(bytes=100000){
  const id=randomUUID();customers.push(id);
  const buy=async(limit=bytes)=>{
   const order=randomUUID(),entitlement=randomUUID();orders.push(order);
   await prepaid.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at) VALUES($1,$2,$3,'mini',50,'USD',$4,604800,'payment_confirmed',now()+interval '15 minutes')",[order,id,randomUUID(),limit]);
   await prepaid.query("INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by) VALUES($1,$2,$3,'mini',$4,604800,now()+interval '30 days')",[entitlement,order,id,limit]);
   return entitlement;
  };
  await buy();
  return {id,buy,
   credential:(windowKey,accessContractVersion)=>issueRadiusCredential(network,{customerId:id,nasId,requestKey:randomUUID(),windowKey,accessContractVersion},{version:1,key:randomBytes(32)}),
   used:async()=>Number((await prepaid.query('SELECT sum(consumed_bytes)::text AS used FROM purchase_entitlements WHERE customer_id=$1',[id])).rows[0].used),
   grants:async()=>(await prepaid.query('SELECT * FROM access_grants WHERE customer_id=$1 ORDER BY issued_at',[id])).rows,
   open:async()=>(await prepaid.query("SELECT count(*)::int AS n FROM access_grants WHERE customer_id=$1 AND state<>'closed'",[id])).rows[0].n,
   held:async()=>(await prepaid.query('SELECT reason FROM network_account_holds WHERE customer_id=$1',[id])).rows[0]?.reason??null};
 }
 let numbers=0;const sessionNumber=()=>(0x80200000+ ++numbers).toString(16);
 // One sign-in as the router sends it: page sign-ins carry a password, questions by address do not.
 const access=(address,user,password,sessionId)=>({'User-Name':attr(user),...(password===undefined?{}:{'User-Password':attr(password)}),'Calling-Station-Id':attr(address),'Acct-Session-Id':attr(sessionId)});
 /** What the router does with an accept: it lists the session and sends a Start. */
 async function online(reply,{address,user,sessionId},{start=true,ip=randomBytes(4).toString('hex')}={}){
  if(reply.status!==200)throw Error(`not accepted: ${JSON.stringify(reply)}`);
  const row={'.id':`*${ip.toUpperCase()}`,user,'mac-address':address},context={'Class':attr(reply.body['reply:Class'].value[0]),'Acct-Session-Id':attr(sessionId)};
  router.active.push(row);
  const packet=(status,upload=0,download=0,extra={})=>post('/radius/accounting',{...context,'Acct-Status-Type':attr(status),'Acct-Input-Octets':attr(upload),'Acct-Input-Gigawords':attr(0),'Acct-Output-Octets':attr(download),'Acct-Output-Gigawords':attr(0),...extra}).then(answer=>answer.status);
  const session={row,sessionId,reply,packet,
   leave:()=>{router.active=router.active.filter(other=>other!==row);},
   stop:(upload,download,cause='Lost-Service')=>{session.leave();return packet('Stop',upload,download,{'Acct-Terminate-Cause':attr(cause)});}};
  if(start&&await packet('Start')!==204)throw Error('Start refused');
  return session;
 }
 function phone(address=madeUpAddress()){
  const page=async(person,windowKey,version)=>{
   const details=await person.credential(windowKey,version),asked={details,address,user:details.username,sessionId:sessionNumber()};
   return {...asked,reply:await post('/radius/authorize',access(address,details.username,details.password,asked.sessionId))};
  };
  const ask=async(word='',sessionId=sessionNumber())=>({sessionId,address,user:word+address,reply:await post('/radius/authorize',access(address,word+address,undefined,sessionId))});
  return {address,ask,
   /** The refusal's text, or the session. */
   back:async(word='',options)=>{const asked=await ask(word);return asked.reply.status===200?online(asked.reply,asked,options):asked.reply.body['reply:Reply-Message']??asked.reply.status;},
   /** A page sign-in that is not expected to work: the refusal's text. */
   tryIn:async(person,windowKey)=>{const {reply}=await page(person,windowKey);if(reply.status===200)throw Error('accepted');return reply.body['reply:Reply-Message']??reply.status;},
   signIn:async(person,options)=>{
    const {details,...asked}=await page(person,options?.windowKey,options?.version),session=await online(asked.reply,asked,options);
    // Remembering the phone runs beside the answer.
    if(process.env.PASOFI_KNOWN_PHONES!=='off')for(let i=0;i<100&&!(await network.query('SELECT 1 FROM radius_credentials WHERE username=$1 AND phone_hash IS NOT NULL',[details.username])).rowCount;i++)await new Promise(resolve=>setTimeout(resolve,10));
    return session;
   }};
 }
 /** Lets time pass for everything that is stored about these customers. */
 async function wait(seconds){
  const by=[customers,seconds];
  await prepaid.query(`UPDATE access_grants SET issued_at=issued_at-make_interval(secs=>$2),deadline=deadline-make_interval(secs=>$2),last_accounting_at=last_accounting_at-make_interval(secs=>$2),accounting_started_at=accounting_started_at-make_interval(secs=>$2),
   stop_received_at=stop_received_at-make_interval(secs=>$2),disconnect_requested_at=disconnect_requested_at-make_interval(secs=>$2),customer_ended_at=customer_ended_at-make_interval(secs=>$2),restart_seen_at=restart_seen_at-make_interval(secs=>$2),rejoin_asked_at=rejoin_asked_at-make_interval(secs=>$2),closed_at=closed_at-make_interval(secs=>$2),
   absent_verified_at=absent_verified_at-make_interval(secs=>$2),credential_fenced_at=credential_fenced_at-make_interval(secs=>$2) WHERE customer_id=ANY($1::uuid[])`,by);
  await prepaid.query('UPDATE grant_reconciliation_events SET observed_at=observed_at-make_interval(secs=>$2) WHERE grant_id IN (SELECT id FROM access_grants WHERE customer_id=ANY($1::uuid[]))',by);
  await prepaid.query('UPDATE purchase_entitlements SET activated_at=activated_at-make_interval(secs=>$2) WHERE customer_id=ANY($1::uuid[])',by);
  await network.query('UPDATE radius_credentials SET created_at=created_at-make_interval(secs=>$2),expires_at=expires_at-make_interval(secs=>$2),revoked_at=revoked_at-make_interval(secs=>$2),superseded_at=superseded_at-make_interval(secs=>$2) WHERE customer_id=ANY($1::uuid[])',by);
 }
 async function close(){
  await Promise.all(listeners.map(app=>app.close()));await ledgerApp.close();
  for(const server of [identityServer,restServer]){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  await network.query('DELETE FROM known_phones WHERE site_id=$1',[siteId]);
  await network.query('DELETE FROM router_reconciliation_status WHERE nas_id=$1',[nasId]);
  await network.query('DELETE FROM radius_credentials WHERE nas_id=$1',[nasId]);await network.query('DELETE FROM radius_nas WHERE id=$1',[nasId]);
  await prepaid.query('DELETE FROM network_account_holds WHERE customer_id=ANY($1::uuid[])',[customers]);
  await prepaid.query('DELETE FROM access_grants WHERE customer_id=ANY($1::uuid[])',[customers]);
  await prepaid.query('DELETE FROM purchase_entitlements WHERE customer_id=ANY($1::uuid[])',[customers]);
  await prepaid.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[orders]);
  await Promise.all([network.end(),prepaid.end()]);rmSync(dir,{recursive:true,force:true});
  for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
 return {siteId,nasId,clientName,certificates:c,network,prepaid,identity,router,round,problems,lines,customer,phone,wait,close,post,access,online,sessionNumber,
  restart:()=>post('/radius/accounting',{'Acct-Status-Type':attr('Accounting-On')}).then(answer=>answer.status),
  /** The same listener started again, for example with another setting. */
  listen:async options=>{radius=await listen(options);return radius.app;},flush:()=>radius.app.close()};
}
