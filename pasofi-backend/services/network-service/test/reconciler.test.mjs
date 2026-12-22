import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {reconciliationTick} from '../dist/reconciler.js';

// A fake network database: credentials by id, status rows by grant.
function fakePool(credentials){
 const statuses=new Map(),revoked=new Set();
 return {statuses,revoked,query:async(sql,params)=>{
  if(sql.startsWith('SELECT username FROM radius_credentials')){const c=credentials.get(params[0]);return c&&c.nasId===params[1]?{rowCount:1,rows:[{username:c.username}]}:{rowCount:0,rows:[]};}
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
 const router={active:async user=>{calls.push(['active',user]);return user==='u'.repeat(20)?[{id:'*1'}]:[];},disconnect:async user=>{calls.push(['disconnect',user]);return {absent:true,observedAt:new Date().toISOString()};}};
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

test('requested disconnects are fenced without a presence probe',async()=>{
 const nas=randomUUID(),credential=randomUUID();
 const pool=fakePool(new Map([[credential,{nasId:nas,username:'w'.repeat(20)}]]));
 let probes=0;const router={active:async()=>{probes++;return [{id:'*1'}];},disconnect:async()=>({absent:true,observedAt:new Date().toISOString()})};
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
  [slow,{active:async()=>[],disconnect:async()=>{slowCalls++;await new Promise(resolve=>setTimeout(resolve,50));throw new Error('router_unavailable');}}],
  [fast,{active:async()=>[],disconnect:async user=>{order.push(user);return {absent:true,observedAt:new Date().toISOString()};}}],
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
