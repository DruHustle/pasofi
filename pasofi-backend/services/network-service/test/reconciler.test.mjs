import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {LedgerRefused,reconciliationTick} from '../dist/reconciler.js';
import {phoneHasher} from '../dist/known-phones.js';

// A fake network database: credentials by id, status rows by grant.
function fakePool(credentials){
 const statuses=new Map(),revoked=new Set(),row=c=>({username:c.username,revoked_at:c.revokedAt??null,by_address:c.byAddress??false,phone_hash:c.phoneHash??null});
 return {statuses,revoked,query:async(sql,params)=>{
  if(sql.startsWith('SELECT username,by_address,phone_hash,revoked_at FROM radius_credentials')){const c=credentials.get(params[0]);return c&&c.nasId===params[1]?{rowCount:1,rows:[row(c)]}:{rowCount:0,rows:[]};}
  if(sql.startsWith('UPDATE radius_credentials')){const c=credentials.get(params[0]);if(!c||c.nasId!==params[1])return {rowCount:0,rows:[]};revoked.add(params[0]);c.revokedAt??=new Date();return {rowCount:1,rows:[row(c)]};}
  if(sql.startsWith('SELECT 1 FROM radius_credentials')){const newer=credentials.get(params[0])?.superseded;return {rowCount:newer?1:0,rows:[]};}
  if(sql.startsWith('INSERT INTO router_reconciliation_status')){statuses.set(params[0],params[4]);return {rowCount:1,rows:[]};}
  throw new Error('unexpected query');
 }};
}
const grant=(nasId,credentialId,staleOnly=false)=>({grantId:randomUUID(),siteId:randomUUID(),nasId,generation:randomUUID(),sessionId:'s-'+randomUUID(),credentialId,staleOnly});
const name=letter=>letter.repeat(20);
/** A router that lists these names and really ends a session, and what it was asked. */
function fakeRouter(...users){
 let id=0;const calls=[],online=users.map(user=>typeof user==='string'?{id:`*${++id}`,user,address:null}:{id:`*${++id}`,...user});
 const router={calls,online,active:async()=>{calls.push('list');return online.map(session=>({...session}));},
  end:async session=>{calls.push(`end ${session.user}`);const at=online.findIndex(other=>other.id===session.id);if(at>=0)online.splice(at,1);}};
 return router;
}
function cleanUp(pool,routers,grants,options={}){
 const evidence=[],reports=[];
 const tick=reconciliationTick({pool,routers:new Map(routers),signal:new AbortController().signal,stopping:()=>false,phoneHash:phoneHasher('p'.repeat(32)),report:message=>reports.push(message),
  ledger:async(path,body)=>{if(path.endsWith('/pending')){options.pending?.(body);return {grants};}evidence.push(body);options.settled?.(body);return {};},...options});
 return {tick,evidence,reports,told:one=>evidence.filter(body=>body.grantId===one.grantId).map(body=>body.absent)};
}

test('quiet accounting leaves a session the router still reports and fences only a vanished one',async()=>{
 const nas=randomUUID(),live=randomUUID(),gone=randomUUID();
 const pool=fakePool(new Map([[live,{nasId:nas,username:name('u')}],[gone,{nasId:nas,username:name('v')}]]));
 const router=fakeRouter(name('u')),a=grant(nas,live,true),b=grant(nas,gone,true);
 const {tick,evidence}=cleanUp(pool,[[nas,router]],[a,b]);
 await tick();
 assert.equal(pool.revoked.has(live),false,'a live session keeps its credential');
 assert.equal(pool.statuses.get(a.grantId),'present');
 assert.deepEqual(router.calls,['list','list'],'a live session is never disconnected for quiet accounting');
 assert.equal(pool.revoked.has(gone),true);
 assert.equal(evidence.length,1);assert.equal(evidence[0].grantId,b.grantId);assert.equal(evidence[0].absent,true);
 assert.equal(pool.statuses.get(b.grantId),'absent');
});

test('a slow router is asked once about a vanished session whose sign-in details had ended before',async()=>{
 const nas=randomUUID(),ended=randomUUID(),open=randomUUID(),revokedAt=new Date(Date.now()-60000);
 const pool=fakePool(new Map([[ended,{nasId:nas,username:name('e'),revokedAt}],[open,{nasId:nas,username:name('o')}]]));
 const a=grant(nas,ended,true),b=grant(nas,open,true),router=fakeRouter();
 const settledAfter=[],{tick,evidence}=cleanUp(pool,[[nas,router]],[a,b],{settled:()=>settledAfter.push(router.calls.length)});
 await tick();
 // Details that were still good when the router was asked could have opened a session since.
 assert.deepEqual(settledAfter,[1,2]);assert.deepEqual(router.calls,['list','list']);
 assert.deepEqual(evidence.map(one=>[one.grantId,one.absent]),[[a.grantId,true],[b.grantId,true]]);
 assert.equal(evidence[0].credentialRevokedAt,revokedAt.toISOString());assert.ok(Date.parse(evidence[0].observedAt)>=Date.now()-5000);
 assert.deepEqual([a,b].map(one=>pool.statuses.get(one.grantId)),['absent','absent']);
});

test('details that end a moment before the router lists their session leave it alone',async()=>{
 const nas=randomUUID(),credential=randomUUID(),pool=fakePool(new Map([[credential,{nasId:nas,username:name('q')}]]));
 const router=fakeRouter(),g=grant(nas,credential,true),{tick,evidence}=cleanUp(pool,[[nas,router]],[g]);
 const list=router.active;router.active=async()=>{const rows=await list();router.active=list;router.online.push({id:'*9',user:name('q'),address:null});return rows;};
 await tick();
 assert.deepEqual(router.calls,['list','list']);assert.deepEqual(evidence,[]);assert.equal(router.online.length,1);
 await tick();assert.equal(pool.statuses.get(g.grantId),'present');assert.deepEqual(evidence,[]);
});

test('all sessions of a site are found in one list, and the second list is the evidence for all that were ended',async()=>{
 const nas=randomUUID(),credentials=new Map(),grants=[];
 const add=(letter,stale)=>{const id=randomUUID();credentials.set(id,{nasId:nas,username:name(letter)});grants.push(grant(nas,id,stale));return grants.at(-1);};
 const ended=['a','b','c','d','e'].map(letter=>add(letter,false)),quiet=add('f',true),vanished=add('g',false);
 const pool=fakePool(credentials),router=fakeRouter(...['a','b','c','d','e','f'].map(name),name('z'));
 const order=[],{tick,evidence,told}=cleanUp(pool,[[nas,router]],grants,{settled:body=>order.push([grants.findIndex(one=>one.grantId===body.grantId),router.calls.length])});
 const before=Date.now();await tick();
 assert.deepEqual(router.calls,['list',...['a','b','c','d','e'].map(letter=>`end ${name(letter)}`),'list']);
 assert.deepEqual(router.online.map(one=>one.user),[name('f'),name('z')]);
 for(const one of [...ended,vanished])assert.deepEqual(told(one),[true]);
 assert.deepEqual(told(quiet),[]);assert.equal(pool.statuses.get(quiet.grantId),'present');
 // Who is gone already does not wait for the removals of the others.
 assert.deepEqual(order,[[6,1],[0,7],[1,7],[2,7],[3,7],[4,7]]);
 for(const one of evidence)assert.ok(Date.parse(one.observedAt)>=before&&Date.parse(one.credentialRevokedAt)<=Date.parse(one.observedAt));
});

test('a session that is still listed after its removal is reported as seen when the router was asked',async()=>{
 const nas=randomUUID(),credential=randomUUID(),pool=fakePool(new Map([[credential,{nasId:nas,username:name('k')}]]));
 const router=fakeRouter(name('k')),g=grant(nas,credential),{tick,evidence}=cleanUp(pool,[[nas,router]],[g]);
 const list=router.active;let asked;router.end=async()=>{};router.active=async()=>{asked=Date.now();await new Promise(resolve=>setTimeout(resolve,30));return list();};
 await tick();
 assert.equal(evidence.length,1);assert.equal(evidence[0].absent,false);assert.ok(Date.parse(evidence[0].observedAt)<=asked);
 assert.equal(pool.statuses.get(g.grantId),'present');
});

test('phones by address are told apart by their hash, and a newer sign-in of one is left alone',async()=>{
 const nas=randomUUID(),hash=phoneHasher('p'.repeat(32)),address=i=>`02:00:00:00:00:0${i}`,siteId=randomUUID(),credentials=new Map(),grants=[];
 for(let i=0;i<4;i++){const id=randomUUID();credentials.set(id,{nasId:nas,username:name('r'),byAddress:true,phoneHash:hash(siteId,address(i)),superseded:i===2});grants.push({...grant(nas,id),siteId});}
 const words=['','start-','again-','take-'],pool=fakePool(credentials),router=fakeRouter(...words.map((word,i)=>({user:word+address(i),address:address(i)})),
  {user:`T-${address(0)}`,address:address(0)},{user:name('x'),address:address(1)},{user:address(1),address:address(7)},{user:`start-${address(8)}`,address:address(8)});
 const {tick,told}=cleanUp(pool,[[nas,router]],grants);await tick();
 // No session is ever named take-, but if one were, clean-up would know whose it is.
 assert.deepEqual(router.calls,['list',...[0,1,3].map(i=>`end ${words[i]}${address(i)}`),'list']);
 assert.deepEqual(grants.map(told),[[true],[true],[],[true]]);
 assert.equal(pool.statuses.has(grants[2].grantId),false);assert.equal(router.online.length,5);
});

test('removals stop after a while and the rest follows in the next pass',async()=>{
 const nas=randomUUID(),credentials=new Map(),grants=[];
 for(const letter of ['a','b','c']){const id=randomUUID();credentials.set(id,{nasId:nas,username:name(letter)});grants.push(grant(nas,id));}
 const router=fakeRouter(...['a','b','c'].map(name)),end=router.end;router.end=async session=>{await new Promise(resolve=>setTimeout(resolve,40));return end(session);};
 const closed=new Set(),{tick,told}=cleanUp(fakePool(credentials),[[nas,router]],grants,{removalMs:20,settled:body=>closed.add(body.grantId)});
 await tick();assert.deepEqual(grants.map(told),[[true],[],[]]);
 await tick();assert.deepEqual(grants.map(told),[[true,true],[true],[]]);
 await tick();assert.equal(closed.size,3);assert.deepEqual(router.online,[]);
});

test('a removal without an answer stops the others, and the next list decides about all so far',async()=>{
 const nas=randomUUID(),credentials=new Map(),grants=[];
 for(const letter of ['a','b','c','d']){const id=randomUUID();credentials.set(id,{nasId:nas,username:name(letter)});grants.push(grant(nas,id));}
 const pool=fakePool(credentials),router=fakeRouter(...['a','b','c','d'].map(name)),end=router.end;let works=false;
 router.end=async session=>{if(session.user!==name('b'))return end(session);router.calls.push('no answer');if(works)await end(session);throw new Error('router_unavailable');};
 const {tick,told}=cleanUp(pool,[[nas,router]],grants);
 await tick();assert.deepEqual(router.calls,['list',`end ${name('a')}`,'no answer','list']);
 assert.deepEqual(grants.map(told),[[true],[],[],[]]);assert.equal(pool.statuses.get(grants[1].grantId),'unavailable');
 works=true;await tick();assert.deepEqual(told(grants[1]),[true],'the answer was lost, not the removal');assert.equal(pool.statuses.get(grants[1].grantId),'absent');
});

test('requested disconnects are fenced before the router is asked',async()=>{
 const nas=randomUUID(),credential=randomUUID();
 const pool=fakePool(new Map([[credential,{nasId:nas,username:name('w')}]])),router=fakeRouter(name('w')),list=router.active;
 router.active=async()=>{assert.equal(pool.revoked.has(credential),true);return list();};
 const g=grant(nas,credential,false);await cleanUp(pool,[[nas,router]],[g]).tick();
 assert.deepEqual(router.online,[]);assert.equal(pool.statuses.get(g.grantId),'absent');
});

test('the ledger is asked for 200, and 200 of a longer list are worked on',async()=>{
 const nas=randomUUID(),credentials=new Map(),grants=[],bodies=[];
 for(let i=0;i<230;i++){const id=randomUUID();credentials.set(id,{nasId:nas,username:String(i).padStart(20,'x')});grants.push(grant(nas,id));}
 const pool=fakePool(credentials),router=fakeRouter(),{tick,evidence,reports}=cleanUp(pool,[[nas,router]],grants,{pending:body=>bodies.push(body)});
 await tick();
 assert.deepEqual(bodies,[{limit:200}]);assert.deepEqual(evidence.map(one=>one.grantId),grants.slice(0,200).map(one=>one.grantId));
 assert.deepEqual(router.calls,['list']);assert.deepEqual(reports,[]);
});

test('an unreachable router delays only its own site and an unconfigured NAS is reported once',async()=>{
 const slow=randomUUID(),fast=randomUUID(),missing=randomUUID();
 const credentials=new Map(),grants=[];
 for(let i=0;i<3;i++){const id=randomUUID();credentials.set(id,{nasId:slow,username:`slow${i}`.padEnd(20,'x')});grants.push(grant(slow,id));}
 for(let i=0;i<3;i++){const id=randomUUID();credentials.set(id,{nasId:fast,username:`fast${i}`.padEnd(20,'x')});grants.push(grant(fast,id));}
 grants.push(grant(missing,randomUUID()));
 const pool=fakePool(credentials);let slowCalls=0;
 const {tick,evidence,reports}=cleanUp(pool,[
  [slow,{active:async()=>{slowCalls++;await new Promise(resolve=>setTimeout(resolve,50));throw new Error('router_unavailable');},end:async()=>{}}],
  [fast,fakeRouter()],
 ],grants);
 const started=Date.now();await tick();
 assert.ok(Date.now()-started<500);
 assert.equal(slowCalls,1,'after the first failure the rest of that router waits for the next pass');
 assert.equal(evidence.length,3,'the other site is reconciled in the same pass');
 assert.deepEqual([...pool.statuses.values()].filter(v=>v==='unavailable').length,1);
 await tick();
 assert.equal(reports.filter(message=>message.includes(missing)).length,1);
});

test('a refused record is reported once and never blocks later grants at the same site',async()=>{
 const nas=randomUUID(),bad=randomUUID(),good=randomUUID();
 const pool=fakePool(new Map([[bad,{nasId:nas,username:name('b')}],[good,{nasId:nas,username:name('g')}]]));
 const a=grant(nas,bad),b=grant(nas,good),settled=[];
 const {tick,reports}=cleanUp(pool,[[nas,fakeRouter()]],[a,b],{settled:body=>{if(body.grantId===a.grantId)throw new LedgerRefused();settled.push(body.grantId);}});
 await tick();await tick();
 assert.deepEqual(settled,[b.grantId,b.grantId]);
 assert.equal(pool.statuses.get(a.grantId),'absent','the router did answer');
 assert.equal(reports.filter(message=>message.includes(a.grantId)).length,1);
});

test('a slow router does not hold back the next pass at another site or start twice',async()=>{
 const slow=randomUUID(),fast=randomUUID(),s=randomUUID(),f=randomUUID();
 const pool=fakePool(new Map([[s,{nasId:slow,username:name('s')}],[f,{nasId:fast,username:name('f')}]]));
 let release,slowCalls=0;const quick=fakeRouter();
 const {tick}=cleanUp(pool,[
  [slow,{active:()=>{slowCalls++;return new Promise(resolve=>{release=()=>resolve([]);});},end:async()=>{}}],
  [fast,quick],
 ],[grant(slow,s),grant(fast,f)]);
 const first=tick();await new Promise(resolve=>setTimeout(resolve,20));
 await tick();
 assert.equal(quick.calls.length,2);assert.equal(slowCalls,1);
 release();await first;
 const third=tick();await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(slowCalls,2,'the slow site is served again once its pass ends');
 release();await third;
});

test('a credential revoked just before its grant was issued is stated from the issue time',async()=>{
 const nas=randomUUID(),credential=randomUUID(),issuedAt=new Date();
 const pool=fakePool(new Map([[credential,{nasId:nas,username:name('r'),revokedAt:new Date(issuedAt.getTime()-1500)}]]));
 const sent=[],run=g=>cleanUp(pool,[[nas,fakeRouter()]],[g],{settled:body=>sent.push(body.credentialRevokedAt)}).tick();
 await run({...grant(nas,credential),issuedAt:issuedAt.toISOString()});
 await run(grant(nas,credential));
 assert.deepEqual(sent,[issuedAt.toISOString(),new Date(issuedAt.getTime()-1500).toISOString()],'an older ledger that sends no issue time still works');
});
