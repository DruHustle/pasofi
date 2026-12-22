import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import https from 'node:https';
import pg from 'pg';
import Fastify from 'fastify';
import { buildRadiusApp } from '../dist/radius-app.js';
import { issueRadiusCredential } from '../dist/credentials.js';
const networkUrl=process.env.PAMOFI_TEST_NETWORK_DATABASE_URL,prepaidDb=process.env.PAMOFI_TEST_DATABASE_URL,prepaidUrl=process.env.PAMOFI_TEST_PREPAID_URL;
const secret='DEMO_ONLY_network_lab_key_0123456789abcdef';
const attr=value=>({value:[value]});
const run=(args)=>execFileSync('openssl',args,{stdio:'ignore'});
function certs(dir){
 const p=name=>join(dir,name);
 run(['req','-x509','-newkey','rsa:2048','-nodes','-keyout',p('ca.key'),'-out',p('ca.crt'),'-days','1','-subj','/CN=Pasofi lab CA']);
 for(const name of ['server','radius','other']) {
  run(['req','-newkey','rsa:2048','-nodes','-keyout',p(`${name}.key`),'-out',p(`${name}.csr`),'-subj',`/CN=${name}`]);
  writeFileSync(p(`${name}.ext`),name==='server'?'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n':'extendedKeyUsage=clientAuth\n');
  run(['x509','-req','-in',p(`${name}.csr`),'-CA',p('ca.crt'),'-CAkey',p('ca.key'),'-CAcreateserial','-out',p(`${name}.crt`),'-days','1','-extfile',p(`${name}.ext`)]);
 }
 return Object.fromEntries(['ca.crt','server.crt','server.key','radius.crt','radius.key','other.crt','other.key'].map(f=>[f,readFileSync(p(f))]));
}
function post(url,ca,client,body,nas){return new Promise((resolve,reject)=>{
 const headers=typeof nas==='string'?{'x-pamofi-nas':nas}:nas;
 const req=https.request(url,{method:'POST',ca,cert:client?.cert,key:client?.key,headers:{'content-type':'application/json',...headers}},res=>{let data='';res.setEncoding('utf8');res.on('data',x=>data+=x);res.on('end',()=>resolve({status:res.statusCode,body:data ? JSON.parse(data) : null}));});
 req.on('error',reject);req.end(JSON.stringify(body));
});}
test('mutual TLS and two registered NASes share one authoritative reservation', {skip:!networkUrl||!prepaidDb||!prepaidUrl,timeout:60000}, async()=>{
 const old={...process.env};Object.assign(process.env,{APP_ENV:'demo',NODE_ENV:'development',INTERNAL_RADIUS_ENABLED:'true',PAMOFI_CUSTOMER_NETWORK_ENABLED:'true'});
 const dir=mkdtempSync(join(tmpdir(),'pamofi-radius-test-')),c=certs(dir),network=new pg.Pool({connectionString:networkUrl}),prepaid=new pg.Pool({connectionString:prepaidDb});
 const radius={cert:c['radius.crt'],key:c['radius.key']},other={cert:c['other.crt'],key:c['other.key']};
 const customer=randomUUID(),order=randomUUID(),entitlement=randomUUID(),sites=[randomUUID(),randomUUID()],nases=[randomUUID(),randomUUID()];
 const users=[],passwords=[],deliveryKey={version:1,key:randomBytes(32)};
 const app=buildRadiusApp({pool:network,tls:{ca:c['ca.crt'],cert:c['server.crt'],key:c['server.key']},clientFingerprint:new X509Certificate(c['radius.crt']).fingerprint256,prepaidUrl,networkSecret:secret});
 try {
  await prepaid.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at) VALUES($1,$2,$3,'flex',100,'USD',5000000000,604800,'payment_confirmed',now()+interval '15 minutes')`,[order,customer,randomUUID()]);
  await prepaid.query(`INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by) VALUES($1,$2,$3,'flex',5000000000,604800,now()+interval '30 days')`,[entitlement,order,customer]);
  for(let i=0;i<2;i++){
   await network.query('INSERT INTO radius_nas(id,site_id,client_name,enabled) VALUES($1,$2,$3,true)',[nases[i],sites[i],`nas_${i}`]);
   const issued=await issueRadiusCredential(network,{customerId:customer,nasId:nases[i],requestKey:randomUUID()},deliveryKey);
   users.push(issued.username);passwords.push(issued.password);
  }
  await app.listen({host:'127.0.0.1',port:0});
  const address=app.server.address();assert.equal(typeof address,'object');const base=`https://127.0.0.1:${address.port}`;
  const access=i=>({'User-Name':attr(users[i]),'User-Password':attr(passwords[i]),'Acct-Session-Id':attr(`LAB-${i}`)});
  await assert.rejects(post(`${base}/radius/authorize`,c['ca.crt'],null,access(0),'nas_0'));
  assert.equal((await post(`${base}/radius/authorize`,c['ca.crt'],other,access(0),'nas_0')).status,401);
  assert.equal((await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(0),'unregistered')).status,401);
  assert.equal((await post(`${base}/radius/authorize`,c['ca.crt'],radius,{...access(0),'User-Password':attr('x'.repeat(43))},'nas_0')).status,401);
  const first=await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(0),'nas_0');assert.equal(first.status,200);assert.equal(first.body['reply:Mikrotik-Total-Limit'],705032704);assert.equal(first.body['reply:Mikrotik-Total-Limit-Gigawords'],1);assert.equal(first.body['reply:Mikrotik-Rate-Limit'],'5M/15M');
  const repeat=await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(0),'nas_0');assert.equal(repeat.status,200);assert.deepEqual(repeat.body['reply:Class'],first.body['reply:Class']);assert.ok(repeat.body['reply:Session-Timeout']<=first.body['reply:Session-Timeout']);
  process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED='false';
  assert.equal((await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(0),'nas_0')).status,401,'paused customer network rejects even an unexpired credential');
  assert.equal((await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(1),'nas_1')).status,401);

  const classAttr=first.body['reply:Class'].value[0],baseEvent={'Class':attr(classAttr),'Acct-Session-Id':attr('LAB-0')};
  const start={...baseEvent,'Class':attr(Buffer.from(classAttr.slice(2),'hex').toString('utf8')),'Acct-Status-Type':attr('Start')};
  assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,start,'nas_1')).status,401);
  assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,start,'nas_0')).status,204,'accounting remains live while new customer authentication is paused');
  const interim={...baseEvent,'Acct-Status-Type':attr('Interim-Update'),'Acct-Input-Octets':attr(10),'Acct-Input-Gigawords':attr(0),'Acct-Output-Octets':attr(0),'Acct-Output-Gigawords':attr(1)};
  assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,interim,'nas_0')).status,204);
  assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,interim,'nas_0')).status,204);
  assert.equal((await prepaid.query('SELECT consumed_bytes::text FROM purchase_entitlements WHERE id=$1',[entitlement])).rows[0].consumed_bytes,'4294967306');
  assert.deepEqual((await prepaid.query('SELECT upload_high::text,download_high::text,octet_labels_reversed FROM access_grants WHERE customer_id=$1',[customer])).rows,
   [{upload_high:'4294967296',download_high:'10',octet_labels_reversed:true}],'new grants keep the pre-052 labels, so the customer upload of 10 is under download_high');
  assert.equal((await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(0),'nas_0')).status,401);
  const missing={...interim};delete missing['Acct-Output-Gigawords'];assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,missing,'nas_0')).status,401);
  assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,{...interim,'Acct-Status-Type':attr('Stop')},'nas_0')).status,204);
  assert.equal((await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(1),'nas_1')).status,401);
 } finally {
  await app.close();await network.query('DELETE FROM radius_credentials WHERE customer_id=$1',[customer]);await network.query('DELETE FROM radius_nas WHERE id=ANY($1::uuid[])',[nases]);
  await prepaid.query('DELETE FROM access_grants WHERE customer_id=$1',[customer]);await prepaid.query('DELETE FROM purchase_entitlements WHERE id=$1',[entitlement]);await prepaid.query('DELETE FROM purchase_orders WHERE id=$1',[order]);await network.end();await prepaid.end();rmSync(dir,{recursive:true,force:true});
  for(const k of ['APP_ENV','NODE_ENV','INTERNAL_RADIUS_ENABLED','PAMOFI_CUSTOMER_NETWORK_ENABLED']){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}
 }
});

test('stored v2 capability authorizes a time-only TLS session without byte caps and preserves accounting during a pause',{skip:!networkUrl||!prepaidDb,timeout:60000},async()=>{
 const {registerRadiusInternal}=await import('../../prepaid-access-service/dist/radius-internal.js');
 const site=randomUUID(),nas=randomUUID(),customer=randomUUID(),order=randomUUID(),entitlement=randomUUID(),clientName=`timed_${randomUUID().replaceAll('-','')}`;
 const env={APP_ENV:'demo',NODE_ENV:'development',INTERNAL_RADIUS_ENABLED:'true',PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',INTERNAL_NETWORK_SECRET:secret,PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:JSON.stringify([site]),PASOFI_PAID_RADIUS_RATE_LIMIT:'5M/15M'};
 const old=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 const dir=mkdtempSync(join(tmpdir(),'pamofi-radius-time-only-')),c=certs(dir),network=new pg.Pool({connectionString:networkUrl}),prepaid=new pg.Pool({connectionString:prepaidDb});
 const radius={cert:c['radius.crt'],key:c['radius.key']},deliveryKey={version:1,key:randomBytes(32)},ledgerApp=Fastify();
 let app;
 try{
  registerRadiusInternal(ledgerApp,prepaid,true);
  const ledgerUrl=await ledgerApp.listen({host:'127.0.0.1',port:0});
  app=buildRadiusApp({pool:network,tls:{ca:c['ca.crt'],cert:c['server.crt'],key:c['server.key']},clientFingerprint:new X509Certificate(c['radius.crt']).fingerprint256,prepaidUrl:ledgerUrl,networkSecret:secret});
  await prepaid.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,allowance_type)
   VALUES($1,$2,$3,'time-only-radius-fixture',50,'USD',NULL,1800,'payment_confirmed',now()+interval '15 minutes','time_only')`,[order,customer,randomUUID()]);
  await prepaid.query(`INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by,allowance_type)
   VALUES($1,$2,$3,'time-only-radius-fixture',NULL,1800,now()+interval '30 days','time_only')`,[entitlement,order,customer]);
  await network.query('INSERT INTO radius_nas(id,site_id,client_name,enabled) VALUES($1,$2,$3,true)',[nas,site,clientName]);
  const legacy=await issueRadiusCredential(network,{customerId:customer,nasId:nas,requestKey:randomUUID()},deliveryKey);
  const current=await issueRadiusCredential(network,{customerId:customer,nasId:nas,requestKey:randomUUID(),accessContractVersion:2},deliveryKey);
  const base=await app.listen({host:'127.0.0.1',port:0});
  const access=(credential,sessionId)=>({'User-Name':attr(credential.username),'User-Password':attr(credential.password),'Acct-Session-Id':attr(sessionId)});
  const rejected=await post(`${base}/radius/authorize`,c['ca.crt'],radius,{...access(legacy,'legacy-time-only'),'Access-Contract-Version':attr(2)},clientName);
  assert.equal(rejected.status,401,'a browser or NAS attribute cannot upgrade the stored legacy credential');
  assert.equal((await prepaid.query('SELECT count(*)::int AS n FROM access_grants WHERE customer_id=$1',[customer])).rows[0].n,0);
  const canonicalNas={'x-pasofi-nas':clientName};
  assert.equal((await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(current,'timed-current'),{...canonicalNas,'x-pamofi-nas':clientName})).status,401);
  const first=await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(current,'timed-current'),canonicalNas);
  assert.equal(first.status,200);
  assert.equal(Object.hasOwn(first.body,'reply:Mikrotik-Total-Limit'),false);
  assert.equal(Object.hasOwn(first.body,'reply:Mikrotik-Total-Limit-Gigawords'),false);
  assert.ok(first.body['reply:Session-Timeout']>1700&&first.body['reply:Session-Timeout']<=1770);
  assert.equal(first.body['reply:Acct-Interim-Interval'],60);assert.equal(first.body['reply:Mikrotik-Rate-Limit'],'5M/15M');
  const replay=await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(current,'timed-current'),clientName);
  assert.equal(replay.status,200);assert.deepEqual(replay.body['reply:Class'],first.body['reply:Class']);
  process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='false';
  assert.equal((await post(`${base}/radius/authorize`,c['ca.crt'],radius,access(current,'timed-current'),clientName)).status,401);
  const context={'Class':attr(first.body['reply:Class'].value[0]),'Acct-Session-Id':attr('timed-current')};
  assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,{...context,'Acct-Status-Type':attr('Start')},canonicalNas)).status,204);
  const counters={'Acct-Input-Octets':attr(0xffffffff),'Acct-Input-Gigawords':attr(0xffffffff),'Acct-Output-Octets':attr(0xffffffff),'Acct-Output-Gigawords':attr(0xffffffff)};
  const interim={...context,...counters,'Acct-Status-Type':attr('Interim-Update')};
  for(let i=0;i<2;i++)assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,interim,clientName)).status,204);
  const total=(((1n<<64n)-1n)*2n).toString();
  assert.equal((await prepaid.query('SELECT consumed_bytes::text FROM purchase_entitlements WHERE id=$1',[entitlement])).rows[0].consumed_bytes,total);
  const saved=(await prepaid.query('SELECT allowance_type,access_contract_version,reserved_bytes,charged_bytes::text,accounting_anomaly FROM access_grants WHERE customer_id=$1',[customer])).rows[0];
  assert.deepEqual(saved,{allowance_type:'time_only',access_contract_version:2,reserved_bytes:null,charged_bytes:total,accounting_anomaly:false});
  assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,{...context,...counters,'Acct-Status-Type':attr('Stop')},clientName)).status,204);
 }finally{
  if(app)await app.close();await ledgerApp.close();
  await network.query('DELETE FROM radius_credentials WHERE customer_id=$1',[customer]);await network.query('DELETE FROM radius_nas WHERE id=$1',[nas]);
  await prepaid.query('DELETE FROM access_grants WHERE customer_id=$1',[customer]);await prepaid.query('DELETE FROM purchase_entitlements WHERE id=$1',[entitlement]);await prepaid.query('DELETE FROM purchase_orders WHERE id=$1',[order]);
  await Promise.all([network.end(),prepaid.end()]);rmSync(dir,{recursive:true,force:true});
  for(const[key,value]of Object.entries(old)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
});

test('accounting reaches a ledger from before the direction fix with the counters it has always stored',{skip:!networkUrl,timeout:60000},async()=>{
 const env={APP_ENV:'demo',NODE_ENV:'development',INTERNAL_RADIUS_ENABLED:'true'};
 const old=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 const dir=mkdtempSync(join(tmpdir(),'pamofi-radius-legacy-ledger-')),c=certs(dir),network=new pg.Pool({connectionString:networkUrl});
 const radius={cert:c['radius.crt'],key:c['radius.key']},nas=randomUUID(),clientName=`legacy_${randomUUID().replaceAll('-','')}`,grantId=randomUUID(),generation=randomUUID();
 // The pre-fix ledger schema, verbatim: Fastify strips unknown fields, so the
 // fixed adapter's clientUpload/clientDownload body fails its required list.
 const id={type:'string',pattern:'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'},counter={type:'string',pattern:'^(0|[1-9][0-9]{0,19})$'};
 const ledger=Fastify(),attempts=[],stored=[];
 ledger.addHook('onRequest',async request=>{attempts.push(request.url);});
 ledger.post('/internal/v1/radius/accounting',{schema:{body:{type:'object',additionalProperties:false,required:['grantId','siteId','nasId','generation','sessionId','kind','upload','download'],properties:{grantId:id,siteId:id,nasId:id,generation:id,sessionId:{type:'string',pattern:'^[A-Za-z0-9._:-]{1,128}$'},kind:{type:'string',enum:['start','interim','stop']},upload:counter,download:counter}}}},async request=>{stored.push(request.body);return {state:'active',chargedBytes:'0'};});
 let app;
 try{
  const ledgerUrl=await ledger.listen({host:'127.0.0.1',port:0});
  app=buildRadiusApp({pool:network,tls:{ca:c['ca.crt'],cert:c['server.crt'],key:c['server.key']},clientFingerprint:new X509Certificate(c['radius.crt']).fingerprint256,prepaidUrl:ledgerUrl,networkSecret:secret});
  await network.query('INSERT INTO radius_nas(id,site_id,client_name,enabled) VALUES($1,$2,$3,true)',[nas,randomUUID(),clientName]);
  const base=await app.listen({host:'127.0.0.1',port:0});
  const interim={'Class':attr(`pasofi:${grantId}:${generation}`),'Acct-Session-Id':attr('LEGACY-LEDGER'),'Acct-Status-Type':attr('Interim-Update'),
   'Acct-Input-Octets':attr(588523),'Acct-Input-Gigawords':attr(0),'Acct-Output-Octets':attr(11708394),'Acct-Output-Gigawords':attr(0)};
  assert.equal((await post(`${base}/radius/accounting`,c['ca.crt'],radius,interim,clientName)).status,204);
  assert.equal(attempts.length,2,'one rejected body, then the legacy pair');
  assert.equal(stored.length,1);
  assert.equal(stored[0].upload,'11708394','that ledger keeps Acct-Output under upload');
  assert.equal(stored[0].download,'588523');
 }finally{
  if(app)await app.close();await ledger.close();
  await network.query('DELETE FROM radius_nas WHERE id=$1',[nas]);await network.end();rmSync(dir,{recursive:true,force:true});
  for(const[key,value]of Object.entries(old)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
});
