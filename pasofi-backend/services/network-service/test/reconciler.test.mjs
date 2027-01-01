import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {LedgerRefused,reconciliationTick} from '../dist/reconciler.js';

// A fake network database: credentials by id, status rows by grant.
function fakePool(credentials){
 const statuses=new Map(),revoked=new Set();
 return {statuses,revoked,query:async(sql,params)=>{
  if(sql.startsWith('SELECT username,by_address,phone_hash,revoked_at FROM radius_credentials')){const c=credentials.get(params[0]);return c&&c.nasId===params[1]?{rowCount:1,rows:[{username:c.username,revoked_at:c.revokedAt??null}]}:{rowCount:0,rows:[]};}
  if(sql.startsWith('UPDATE radius_credentials')){const c=credentials.get(params[0]);if(!c||c.nasId!==params[1])return {rowCount:0,rows:[]};revoked.add(params[0]);c.revokedAt??=new Date();return {rowCount:1,rows:[{username:c.username,revoked_at:c.revokedAt}]};}
  if(sql.startsWith('INSERT INTO router_reconciliation_status')){statuses.set(params[0],params[4]);return {rowCount:1,rows:[]};}
  throw new Error('unexpected query');
 }};
}
const grant=(nasId,credentialId,staleOnly=false)=>({grantId:randomUUID(),siteId:randomUUID(),nasId,generation:randomUUID(),sessionId:'s-'+randomUUID(),credentialId,staleOnly});

test('quiet accounting leaves a session the router still reports and fences only a vanished one',async()=>{
 const nas=randomUUID(),live=randomUUID(),gone=randomUUID();
 const pool=fakePool(new Map([[live,{nasId:nas,username:'u'.repeat(20)}],[gone,{nasId:nas,username:'v'.repeat(20)}]]));
 const calls=[],evidence=[];
 const router={sessions:async user=>{calls.push(['active',user]);return user==='u'.repeat(20)?[{id:'*1'}]:[];},disconnect:async user=>{calls.push(['disconnect',user]);return {absent:true,observedAt:new Date().toISOString()};}};
 const a=grant(nas,live,true),b=grant(nas,gone,true);
 const tick=reconciliationTick({pool,routers:new Map([[nas,router]]),signal:new AbortController().signal,stopping:()=>false,report:()=>{},
  ledger:async(path,body)=>{if(path.endsWith('/pending'))return {grants:[a,b]};evidence.push(body);return {};}});
 await tick();
 assert.equal(pool.revoked.has(live),false,'a live session keeps its credential');
 assert.equal(pool.statuses.get(a.grantId),'present');
 assert.ok(!calls.some(([kind,user])=>kind==='disconnect'&&user==='u'.repeat(20)),'a live session is never disconnected for quiet accounting');
 assert.equal(pool.revoked.has(gone),true);
 assert.equal(evidence.length,1);assert.equal(evidence[0].grantId,b.grantId);assert.equal(evidence[0].absent,true);
 assert.equal(pool.statuses.get(b.grantId),'absent');
});

test('a slow router is asked once about a vanished session whose sign-in details had ended before',async()=>{
 const nas=randomUUID(),ended=randomUUID(),open=randomUUID(),revokedAt=new Date(Date.now()-60000);
 const pool=fakePool(new Map([[ended,{nasId:nas,username:'e'.repeat(20),revokedAt}],[open,{nasId:nas,username:'o'.repeat(20)}]]));
 const questions=[],evidence=[],ask=user=>{questions.push(user[0]);return new Date().toISOString();};
 const router={sessions:async user=>{ask(user);return [];},disconnect:async user=>({absent:true,observedAt:ask(user)})};
 const a=grant(nas,ended,true),b=grant(nas,open,true);
 await reconciliationTick({pool,routers:new Map([[nas,router]]),signal:new AbortController().signal,stopping:()=>false,report:()=>{},
  ledger:async(path,body)=>{if(path.endsWith('/pending'))return {grants:[a,b]};evidence.push(body);return {};}})();
 // Details that were still good when the router was asked could have opened a session since.
 assert.deepEqual(questions,['e','o','o']);
 assert.deepEqual(evidence.map(one=>[one.grantId,one.absent]),[[a.grantId,true],[b.grantId,true]]);
 assert.equal(evidence[0].credentialRevokedAt,revokedAt.toISOString());assert.ok(Date.parse(evidence[0].observedAt)>=Date.now()-5000);
 assert.deepEqual([a,b].map(one=>pool.statuses.get(one.grantId)),['absent','absent']);
});

test('requested disconnects are fenced without a presence probe',async()=>{
 const nas=randomUUID(),credential=randomUUID();
 const pool=fakePool(new Map([[credential,{nasId:nas,username:'w'.repeat(20)}]]));
 let probes=0;const router={sessions:async()=>{probes++;return [{id:'*1'}];},disconnect:async()=>({absent:true,observedAt:new Date().toISOString()})};
 const g=grant(nas,credential,false);
 await reconciliationTick({pool,routers:new Map([[nas,router]]),signal:new AbortController().signal,stopping:()=>false,report:()=>{},
  ledger:async path=>path.endsWith('/pending')?{grants:[g]}:{}})();
 assert.equal(probes,0);assert.equal(pool.revoked.has(credential),true);assert.equal(pool.statuses.get(g.grantId),'absent');
});

test('an unreachable router delays only its own site and an unconfigured NAS is reported once',async()=>{
 const slow=randomUUID(),fast=randomUUID(),missing=randomUUID();
 const credentials=new Map(),grants=[];
 for(let i=0;i<3;i++){const id=randomUUID();credentials.set(id,{nasId:slow,username:`slow${i}`.padEnd(20,'x')});grants.push(grant(slow,id));}
 for(let i=0;i<3;i++){const id=randomUUID();credentials.set(id,{nasId:fast,username:`fast${i}`.padEnd(20,'x')});grants.push(grant(fast,id));}
 grants.push(grant(missing,randomUUID()));
 const pool=fakePool(credentials),order=[],reports=[];
 let slowCalls=0;
 const routers=new Map([
  [slow,{sessions:async()=>[],disconnect:async()=>{slowCalls++;await new Promise(resolve=>setTimeout(resolve,50));throw new Error('router_unavailable');}}],
  [fast,{sessions:async()=>[],disconnect:async user=>{order.push(user);return {absent:true,observedAt:new Date().toISOString()};}}],
 ]);
 const tick=reconciliationTick({pool,routers,signal:new AbortController().signal,stopping:()=>false,report:message=>reports.push(message),
  ledger:async path=>path.endsWith('/pending')?{grants}:{}});
 const started=Date.now();await tick();
 assert.ok(Date.now()-started<500);
 assert.equal(slowCalls,1,'after the first failure the rest of that router waits for the next pass');
 assert.equal(order.length,3,'the other site is reconciled in the same pass');
 assert.deepEqual([...pool.statuses.values()].filter(v=>v==='unavailable').length,1);
 await tick();
 assert.equal(reports.filter(message=>message.includes(missing)).length,1);
});

test('a refused record is reported once and never blocks later grants at the same site',async()=>{
 const nas=randomUUID(),bad=randomUUID(),good=randomUUID();
 const pool=fakePool(new Map([[bad,{nasId:nas,username:'b'.repeat(20)}],[good,{nasId:nas,username:'g'.repeat(20)}]]));
 const a=grant(nas,bad),b=grant(nas,good),settled=[],reports=[];
 const router={sessions:async()=>[],disconnect:async()=>({absent:true,observedAt:new Date().toISOString()})};
 const tick=reconciliationTick({pool,routers:new Map([[nas,router]]),signal:new AbortController().signal,stopping:()=>false,report:message=>reports.push(message),
  ledger:async(path,body)=>{if(path.endsWith('/pending'))return {grants:[a,b]};if(body.grantId===a.grantId)throw new LedgerRefused();settled.push(body.grantId);return {};}});
 await tick();await tick();
 assert.deepEqual(settled,[b.grantId,b.grantId]);
 assert.equal(pool.statuses.get(a.grantId),'absent','the router did answer');
 assert.equal(reports.filter(message=>message.includes(a.grantId)).length,1);
});

test('a slow router does not hold back the next pass at another site or start twice',async()=>{
 const slow=randomUUID(),fast=randomUUID(),s=randomUUID(),f=randomUUID();
 const pool=fakePool(new Map([[s,{nasId:slow,username:'s'.repeat(20)}],[f,{nasId:fast,username:'f'.repeat(20)}]]));
 const g=grant(slow,s),h=grant(fast,f);let release,slowCalls=0,fastCalls=0;
 const answer=()=>({absent:true,observedAt:new Date().toISOString()});
 const routers=new Map([
  [slow,{sessions:async()=>[],disconnect:()=>{slowCalls++;return new Promise(resolve=>{release=()=>resolve(answer());});}}],
  [fast,{sessions:async()=>[],disconnect:async()=>{fastCalls++;return answer();}}],
 ]);
 const tick=reconciliationTick({pool,routers,signal:new AbortController().signal,stopping:()=>false,report:()=>{},ledger:async path=>path.endsWith('/pending')?{grants:[g,h]}:{}});
 const first=tick();await new Promise(resolve=>setTimeout(resolve,20));
 await tick();
 assert.equal(fastCalls,2);assert.equal(slowCalls,1);
 release();await first;
 const third=tick();await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(slowCalls,2,'the slow site is served again once its pass ends');
 release();await third;
});

test('a credential revoked just before its grant was issued is stated from the issue time',async()=>{
 const nas=randomUUID(),credential=randomUUID(),issuedAt=new Date();
 const pool=fakePool(new Map([[credential,{nasId:nas,username:'r'.repeat(20),revokedAt:new Date(issuedAt.getTime()-1500)}]]));
 const sent=[];const router={sessions:async()=>[],disconnect:async()=>({absent:true,observedAt:new Date().toISOString()})};
 const run=g=>reconciliationTick({pool,routers:new Map([[nas,router]]),signal:new AbortController().signal,stopping:()=>false,report:()=>{},
  ledger:async(path,body)=>{if(path.endsWith('/pending'))return {grants:[g]};sent.push(body.credentialRevokedAt);return {};}})();
 await run({...grant(nas,credential),issuedAt:issuedAt.toISOString()});
 await run(grant(nas,credential));
 assert.deepEqual(sent,[issuedAt.toISOString(),new Date(issuedAt.getTime()-1500).toISOString()],'an older ledger that sends no issue time still works');
});
