import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {jwtVerify} from 'jose';
import {registerCustomerNetwork} from '../dist/network-lifecycle.js';
import {phonesOn} from './fixtures/phones.mjs';

async function fixture(t,work){
 const env={PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',INTERNAL_RADIUS_ENABLED:'true',INTERNAL_NETWORK_SECRET:'test_network_secret_at_least_32_bytes',NETWORK_URL:'http://network.example.test',PAMOFI_TIME_ONLY_NETWORK_ENABLED:'false',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:'[]'};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
 Object.assign(process.env,env);
 const customerId=randomUUID(),siteId=randomUUID(),nasId=randomUUID(),requestKey=randomUUID(),entitlementId=randomUUID(),origin='https://pasofi.example.test';
 const pendingGrant={id:randomUUID(),site_id:siteId,nas_id:nasId,request_key:randomUUID(),entitlement_id:entitlementId,state:'pending',allowance_type:'metered',access_contract_version:1};
 const credential={siteId,nasId,loginUrl:'https://selected.example.test/login',username:'synthetic_saved_username',password:'synthetic_saved_password',expiresAt:new Date(Date.now()+120000).toISOString()};
 const state={hold:false,grant:false,eligible:true,entitlement:true,allowanceType:'metered',requestedVersion:1,upstreamCalls:0,status:409,body:JSON.stringify({error:'credential_expired'}),nasId:undefined,authCustomerId:customerId,log:[],eligibilityChecks:[],privateCalls:[],onUpstream:null};
 const grant=()=>state.grant===true?{...pendingGrant,state:'active'}:state.grant||null;
 const pool={connect:async()=>{
  state.log.push('connect');
  return {release:()=>state.log.push('release'),query:async(sql,values=[])=>{
   if(['BEGIN','COMMIT','ROLLBACK'].includes(sql)){state.log.push(sql);return {rowCount:0,rows:[]};}
   if(sql.startsWith('SELECT pg_advisory_xact_lock')){assert.deepEqual(values,[customerId]);state.log.push('customer-lock');return {rowCount:1,rows:[{}]};}
   // Match the dedicated eligibility query before its nested hold/grant reads.
   if(sql.startsWith('SELECT 1 FROM purchase_entitlements e')){
    assert.ok(sql.includes('clock_timestamp()'));assert.deepEqual(values.slice(0,3),[entitlementId,customerId,grant()?.id??null]);
    assert.equal(values[4],grant()?.access_contract_version??state.requestedVersion);
    state.log.push('eligibility');state.eligibilityChecks.push(values[3]);
    return {rowCount:state.eligible?1:0,rows:state.eligible?[{}]:[]};
   }
   if(sql==='SELECT 1 FROM network_account_holds WHERE customer_id=$1'){
    assert.deepEqual(values,[customerId]);state.log.push('hold');return {rowCount:state.hold?1:0,rows:state.hold?[{}]:[]};
   }
   if(sql.startsWith('SELECT id,site_id,nas_id,request_key,entitlement_id,state,allowance_type,access_contract_version FROM access_grants')){
    assert.ok(sql.endsWith('FOR UPDATE'));assert.deepEqual(values,[customerId]);state.log.push('grant-lock');
    const row=grant();return {rowCount:row?1:0,rows:row?[row]:[]};
   }
   if(/^SELECT id,allowance_type(,phones,added_at,activated_at)? FROM purchase_entitlements/.test(sql)){
    assert.ok(sql.endsWith('FOR SHARE'));
    const bound=!!grant()&&!sql.includes(',phones,');
    // With several phones per bundle an open connection is first compared with the bundle that would be used.
    if(grant()&&!bound)assert.equal(phonesOn,true);else assert.deepEqual(values,bound?[grant().entitlement_id,customerId]:[customerId,siteId]);
    state.log.push(bound?'bound-entitlement-lock':'entitlement-lock');
    return {rowCount:state.entitlement?1:0,rows:state.entitlement?[{id:entitlementId,allowance_type:state.allowanceType,phones:1}]:[]};
   }
   if(phonesOn&&sql.startsWith('SELECT g.id,g.window_key IS NULL AS unknown')){
    assert.equal(values[0],customerId);return {rowCount:1,rows:[{id:grant().id,unknown:true,mine:true}]};
   }
   throw Error('unexpected query');
  }};
 }};
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  state.upstreamCalls++;
  state.log.push('upstream');
  const version=grant()?.access_contract_version??state.requestedVersion;
  assert.equal(new URL(url).pathname,`/internal/v${version}/network/credentials`);
  const body=JSON.parse(init.body);state.privateCalls.push(body);
  const {payload}=await jwtVerify(init.headers.authorization.slice(7),new TextEncoder().encode(env.INTERNAL_NETWORK_SECRET),{algorithms:['HS256'],issuer:'prepaid-access',subject:'prepaid-access',audience:'network'});
  assert.equal(payload.scope,(grant()?'network:credentials:replay':'network:credentials')+(version===2?':v2':''));
  assert.deepEqual(body,{customerId,siteId,...(state.nasId?{nasId:state.nasId}:{}),requestKey,...(grant()?{nasId:grant().nas_id,replayCredentialId:grant().request_key}:{})});
  if(state.onUpstream)await state.onUpstream();
  return new Response(state.body,{status:state.status,headers:{'content-type':'application/json'}});
 });
 const app=Fastify();
 registerCustomerNetwork(app,pool,true,async request=>request.headers.authorization==='owner'?state.authCustomerId:null,request=>request.headers.origin===origin);
 const send=(headers={},selection={},version=1)=>{state.requestedVersion=version;return app.inject({method:'POST',url:`/v${version}/network/credentials`,headers:{authorization:'owner',origin,...headers},payload:{siteId,requestKey,...selection}});};
 const pending=()=>{state.grant={...pendingGrant};state.nasId=nasId;state.status=200;state.body=JSON.stringify(credential);};
 try{await work({send,state,pending,credential,customerId,siteId,nasId,requestKey,pendingGrant});}
 finally{
  await app.close();
  for(const[key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
}

test('an authoritative expired-credential response permits safe customer recovery without bypassing account guards',async t=>fixture(t,async({send,state})=>{
 assert.equal((await send({authorization:'other'})).statusCode,401);
 assert.equal((await send({origin:'https://untrusted.example.test'})).statusCode,403);
 state.hold=true;assert.equal((await send()).json().error,'accounting_review_required');
 state.hold=false;state.grant=true;assert.equal((await send()).json().error,'session_pending_or_active');
 assert.equal(state.upstreamCalls,0);
 state.grant=false;
 const expired=await send();
 assert.equal(expired.statusCode,409);
 assert.deepEqual(expired.json(),{error:'credential_expired'});
 assert.equal(state.upstreamCalls,1);
}));

test('explicit router selection preserves authenticated account, origin, hold and reservation checks',async t=>fixture(t,async({send,state,nasId})=>{
 state.nasId=nasId;
 const selection={nasId};
 assert.equal((await send({authorization:'other'},selection)).statusCode,401);
 assert.equal((await send({origin:'https://untrusted.example.test'},selection)).statusCode,403);
 state.hold=true;assert.equal((await send({},selection)).json().error,'accounting_review_required');
 state.hold=false;state.grant=true;assert.equal((await send({},selection)).json().error,'session_pending_or_active');
 assert.equal(state.upstreamCalls,0);
 state.grant=false;state.status=200;state.body=JSON.stringify({nasId,username:'synthetic_selected_credential'});
 assert.equal((await send({},selection)).statusCode,200);assert.equal(state.upstreamCalls,1);
 assert.deepEqual(state.privateCalls[0].nasId,nasId);
 assert.equal((await send({},{nasId:'not-a-router-uuid'})).statusCode,400);assert.equal(state.upstreamCalls,1);
}));

test('a definite ambiguous-site rejection is preserved without treating other failures as a fresh selection',async t=>fixture(t,async({send,state})=>{
 state.body=JSON.stringify({error:'nas_selection_required',detail:'not returned'});
 const ambiguous=await send();assert.equal(ambiguous.statusCode,409);assert.deepEqual(ambiguous.json(),{error:'nas_selection_required'});
 state.body=JSON.stringify({error:'nas_control_unavailable',detail:'not returned'});
 const notReady=await send();assert.equal(notReady.statusCode,409);assert.deepEqual(notReady.json(),{error:'nas_control_unavailable'});
 for(const [status,body]of [[503,{error:'nas_selection_required'}],[409,{error:{code:'nas_selection_required'}}],[409,{error:'nas_unavailable',detail:'not returned'}]]){
  state.status=status;state.body=JSON.stringify(body);
  const result=await send();assert.equal(result.statusCode,503);assert.deepEqual(result.json(),{error:'network_unavailable'});
 }
}));

test('unknown, malformed and non-conflict upstream failures stay ambiguous and do not expose internal errors',async t=>fixture(t,async({send,state})=>{
 for(const [status,body]of [[409,{error:'credential_key_unavailable',detail:'private detail'}],[503,{error:'credential_expired'}],[409,{error:{code:'credential_expired'}}],[409,null],[409,'not json']]){
  state.status=status;state.body=typeof body==='string'?body:JSON.stringify(body);
  const response=await send();
  assert.equal(response.statusCode,503);
  assert.deepEqual(response.json(),{error:'network_unavailable'});
 }
}));

test('pending replay derives private authority from the locked grant and preserves its exact credential context',async t=>fixture(t,async({send,state,pending,credential,customerId,nasId,requestKey,pendingGrant})=>{
 pending();state.authCustomerId=customerId.toUpperCase();
 for(const extra of [{replayCredentialId:randomUUID()},{customerId:randomUUID()}]){
  const rejected=await send({},{nasId,...extra});
  assert.equal(rejected.statusCode,400);assert.deepEqual(rejected.json(),{error:'invalid_request'});
 }
 assert.equal(state.upstreamCalls,0);assert.deepEqual(state.log,[]);
 const response=await send({},{nasId});
 assert.equal(response.statusCode,200);assert.deepEqual(response.json(),credential);
 assert.notEqual(pendingGrant.request_key,requestKey);
 assert.equal(state.privateCalls[0].requestKey,requestKey);
 assert.equal(state.privateCalls[0].replayCredentialId,pendingGrant.request_key);
 assert.deepEqual(state.eligibilityChecks,[null,credential.expiresAt]);
 assert.deepEqual(state.log,['connect','BEGIN','customer-lock','hold','grant-lock',...(phonesOn?['entitlement-lock']:[]),'bound-entitlement-lock','eligibility','upstream','eligibility','COMMIT','release']);
 // An older caller can omit nasId only because the locked grant supplies it.
 const legacy=await send();assert.equal(legacy.statusCode,200);assert.deepEqual(legacy.json(),credential);
 assert.equal(state.privateCalls[1].nasId,nasId);assert.equal(state.privateCalls[1].replayCredentialId,pendingGrant.request_key);
}));

test('wrong or unknown pending context and eligibility loss withhold credentials without permitting a new retry key',async t=>fixture(t,async({send,state,pending,credential,nasId,pendingGrant})=>{
 pending();
 for(const selection of [{nasId:randomUUID()},{siteId:randomUUID(),nasId}]){
  const response=await send({},selection);assert.equal(response.statusCode,409);assert.equal(response.json().error,'session_pending_or_active');
 }
 for(const change of [{nas_id:null},{request_key:null},{state:'active'},{state:'uncertain'}]){
  state.grant={...pendingGrant,...change};
  const response=await send({},{nasId});assert.equal(response.statusCode,409);assert.equal(response.json().error,'session_pending_or_active');
 }
 state.grant={...pendingGrant};state.eligible=false;
 assert.equal((await send({},{nasId})).json().error,'session_pending_or_active');
 assert.equal(state.upstreamCalls,0);
 state.eligible=true;state.log.length=0;
 state.onUpstream=()=>{state.eligible=false;};
 const stale=await send({},{nasId});
 assert.equal(stale.statusCode,409);assert.deepEqual(stale.json(),{error:'session_pending_or_active'});
 assert.equal(stale.body.includes(credential.password),false);assert.equal(stale.body.includes(credential.username),false);
 assert.deepEqual(state.log.slice(-4),['upstream','eligibility','ROLLBACK','release']);
 state.onUpstream=null;state.eligible=true;
 for(const changed of [{...credential,nasId:randomUUID()},{...credential,siteId:randomUUID()}]){
  state.body=JSON.stringify(changed);
  const response=await send({},{nasId});assert.equal(response.statusCode,503);assert.deepEqual(response.json(),{error:'network_unavailable'});
 }
 state.status=409;state.body=JSON.stringify({error:'credential_expired'});
 const expired=await send({},{nasId});
 assert.equal(expired.statusCode,409);assert.deepEqual(expired.json(),{error:'session_pending_or_active'});
 state.body=JSON.stringify({error:'credential_not_replayable',detail:'not returned'});
 const unknown=await send({},{nasId});assert.equal(unknown.statusCode,503);assert.deepEqual(unknown.json(),{error:'network_unavailable'});
}));

test('v2 credentials preserve a pending v1 grant and reject client-supplied contract or replay authority',async t=>fixture(t,async({send,state,pending,credential,nasId})=>{
 pending();
 const recovered=await send({},{nasId},2);
 assert.equal(recovered.statusCode,200);
 assert.deepEqual(recovered.json(),{...credential,accessContractVersion:1});
 assert.equal(state.upstreamCalls,1);
 for(const extra of [{accessContractVersion:2},{replayCredentialId:randomUUID()},{customerId:randomUUID()}]){
  assert.equal((await send({},{nasId,...extra},2)).statusCode,400);
 }
 assert.equal(state.upstreamCalls,1);
 state.grant.access_contract_version=2;
 const legacy=await send({},{nasId},1);
 assert.equal(legacy.statusCode,426);assert.deepEqual(legacy.json(),{error:'upgrade_required'});
 assert.equal(state.upstreamCalls,1,'legacy requests cannot deliver a version2 credential');
}));

test('time-only issuance requires v2 plus exact site qualification before contacting the credential service',async t=>fixture(t,async({send,state,credential,siteId,nasId})=>{
 state.allowanceType='time_only';state.nasId=nasId;state.status=200;state.body=JSON.stringify({...credential,accessContractVersion:2});
 const legacy=await send({},{nasId});assert.equal(legacy.statusCode,426);assert.equal(legacy.json().error,'upgrade_required');
 const paused=await send({},{nasId},2);assert.equal(paused.statusCode,409);assert.equal(paused.json().error,'time_only_unavailable');
 process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='true';process.env.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON=JSON.stringify([randomUUID()]);
 assert.equal((await send({},{nasId},2)).json().error,'time_only_unavailable');
 assert.equal(state.upstreamCalls,0);
 process.env.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON=JSON.stringify([siteId]);
 const allowed=await send({},{nasId},2);assert.equal(allowed.statusCode,200);assert.deepEqual(allowed.json(),{...credential,accessContractVersion:2});
 assert.equal(state.upstreamCalls,1);
 state.body=JSON.stringify(credential);
 assert.equal((await send({},{nasId},2)).statusCode,503,'an older or malformed upstream cannot masquerade as a v2 credential');
 state.status=409;state.body=JSON.stringify({error:'credential_contract_conflict',detail:'not returned'});
 const conflict=await send({},{nasId},2);assert.equal(conflict.statusCode,409);assert.deepEqual(conflict.json(),{error:'credential_contract_conflict'});
}));
