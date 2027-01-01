import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {GB,key,withSwitch} from './fixtures/family.mjs';
import {phonesService} from './fixtures/phones-service.mjs';

// What a window sees and may do when several phones share a bundle. Always with the switch on,
// except where a test says otherwise.
process.env.PASOFI_PHONES_PER_BUNDLE='on';
const url=process.env.PAMOFI_TEST_DATABASE_URL;
const withService=(name,work,options)=>test(name,{skip:!url},async()=>{const s=await phonesService(url,options);try{await work(s);}finally{await s.close();}});
/** A phone that signed in from a window of the website and is online. */
async function online(s,name,{at=0,who=s.window(),used=0n}={}){
 const connection=await s.join(name,{at,windowKey:who.windowKey});await s.packet(connection,'start');
 if(used)await s.packet(connection,'interim',used);else await s.packet(connection,'interim',0n);
 return {who,connection};
}

withService('usage, session and activity show a window its own phone, and only how many others there are',async s=>{
 await s.buy(3,{bytes:20n*GB});
 const a=await online(s,'a',{used:3n*GB}),b=await online(s,'b',{used:1n*GB}),visitor=s.window();
 for(const [{who,connection},bytes] of [[a,3n*GB],[b,1n*GB]]){
  const usage=await s.usage(who),session=await s.session(who),activity=await s.activity(who);
  assert.deepEqual(usage.phones,{allowed:3,inUse:2,thisPhone:true});assert.deepEqual(session.phones,usage.phones);
  assert.deepEqual([usage.session.grantId,usage.session.chargedBytes,usage.sessions.length,usage.connectivity],[connection.grant.id,String(bytes),1,'recent_accounting']);
  assert.deepEqual([usage.totals.usedBytes,usage.session.reservationOutstandingBytes],[String(4n*GB),String(16n*GB)],'the amount counts for both, and nobody is promised more than is left');
  assert.deepEqual([session.session.id,session.session.connected],[connection.grant.id,true]);
  assert.deepEqual([activity.availability,activity.session.grantId],['current',connection.grant.id]);
 }
 const usage=await s.usage(visitor),session=await s.session(visitor),activity=await s.activity(visitor);
 assert.deepEqual(usage.phones,{allowed:3,inUse:2,thisPhone:false});
 assert.deepEqual([usage.session,usage.sessions,usage.connectivity,session.session,activity.session,activity.availability],[null,[],'none',null,null,'none']);
 assert.equal(usage.totals.usedBytes,String(4n*GB));
});

withService('no answer names another phone: neither its connection nor its site, address or window',async s=>{
 await s.buy(3);const a=await online(s,'a'),b=await online(s,'b',{at:1}),account=s.window({guest:false});
 // The other phone was online earlier too. That is not this account's page to show either.
 const earlier=await s.join('c',{at:1,windowKey:key('another window')});await s.packet(earlier,'start');await s.packet(earlier,'stop',77n);await s.router(earlier,true,{fenced:0});
 const secrets=connection=>[connection.grant.id,connection.grant.generation,connection.event.sessionId,connection.requestKey];
 for(const [who,hidden] of [[a.who,[b.connection,earlier]],[b.who,[a.connection,earlier]],[s.window(),[a.connection,b.connection,earlier]],[account,[a.connection,b.connection,earlier]]]){
  for(const path of ['/v1/usage','/v2/usage','/v2/usage?view=activity','/v1/network/session','/v2/access','/v1/access']){
   const {body,statusCode}=await s.get(who,path);assert.equal(statusCode,200,path+body);
   for(const secret of [...hidden.flatMap(secrets),s.phone('a').phoneKey,s.phone('b',1).phoneKey,a.who.windowKey,b.who.windowKey])assert.ok(!body.includes(secret),`${path} gives away ${secret}`);
   assert.ok(!/phone_?key|window_?key/i.test(body),path);
   if(who!==b.who)assert.ok(!body.replace(/"purchaseContext":.*$/,'').includes(s.sites[1][0]),`${path} names the other site`);
  }
 }
});

withService('the history of an account holds no connection of another phone, also from before the switch was on and after its keys are deleted',async s=>{
 await s.buy(3);const mine=s.window({guest:false}),other=s.window({guest:false}),visitor=s.window({guest:false});
 const earlier=async(mode,name,who)=>withSwitch(mode,async()=>{const connection=await s.join(name,{windowKey:who?.windowKey});await s.packet(connection,'start');await s.packet(connection,'stop',4444n);await s.router(connection,true,{fenced:0});return connection.grant.id;});
 const before=await earlier('off','a'),learnt=await earlier('learn','a',mine),others=await earlier('learn','b',other),shared=await earlier('on','b',other);
 // c came back by its address and had been joined before the windows were known.
 const byAddress=await earlier('learn','c'),sharedByAddress=await earlier('on','c');
 const shown=async who=>(await s.activity(who)).sessions.map(session=>session.grantId).sort(),are=(...ids)=>ids.sort();
 assert.deepEqual(await shown(mine),are(before,learnt));assert.deepEqual(await shown(other),are(before,others,shared));
 assert.deepEqual(await shown(visitor),[before],'from before any key was stored nobody can tell, so it stays as it was');
 // Until the switch is on, everything reads as before.
 await withSwitch('learn',async()=>assert.deepEqual(await shown(visitor),are(before,learnt,others,byAddress)));
 // 30 days later the keys are gone, and with them the way to tell whose connection it was.
 await s.pool.query('UPDATE access_grants SET phone_key=NULL,window_key=NULL WHERE id=ANY($1::uuid[])',[[shared,sharedByAddress]]);
 for(const who of [mine,other,visitor])assert.ok(!(await shown(who)).some(id=>id===shared||id===sharedByAddress),'not shown to everybody then');
});

withService('without the switch, and for a bundle for one phone, everything reads as before',async s=>{
 const old=await withSwitch('off',async()=>{
  await s.buy(1);const a=await online(s,'a'),answers=[];
  for(const who of [a.who,s.window()]){
   const usage=await s.usage(who),session=await s.session(who);
   assert.ok(!('phones' in usage)&&!('phones' in session)&&!('phones' in (await s.access(who)).entitlements[0]));
   assert.equal(usage.session.grantId,a.connection.grant.id,'every window sees the one connection');answers.push(Object.keys(usage),Object.keys(usage.session),Object.keys(session));
  }
  return {answers,a};
 });
 // The same bundle with the switch on: the same fields, the same connection for every window.
 const usage=await s.usage(old.a.who),other=await s.usage(s.window()),session=await s.session(old.a.who);
 assert.deepEqual([Object.keys(usage),Object.keys(usage.session),Object.keys(session)],old.answers.slice(0,3));
 assert.equal(other.session.grantId,old.a.connection.grant.id);assert.equal((await s.access(old.a.who)).entitlements[0].phones,1);
 // A further phone beside an open connection of a one-phone bundle is refused as today.
 const refused=await s.credentials(s.window());assert.deepEqual([refused.statusCode,refused.json()],[409,{error:'session_pending_or_active'}]);
 assert.equal(s.asked.length,0);
});

withService('the next bundle is announced when it allows more phones',async s=>{
 await s.buy(1,{ago:60});await s.buy(5);const a=await online(s,'a');
 assert.deepEqual((await s.usage(a.who)).phones,{allowed:1,inUse:1,thisPhone:true,next:5});
 // Nothing runs yet: the first one counts, and there is nothing to announce.
 const fresh=await phonesService(url);
 try{
  await fresh.buy(3,{ago:60});await fresh.buy(5);assert.deepEqual((await fresh.usage(fresh.window())).phones,{allowed:3,inUse:0,thisPhone:false});
 }finally{await fresh.close();}
});

withService('sign-in details are given while others are online, while every place is taken and while the own end is still open',async s=>{
 await s.buy(2);const a=await online(s,'a'),b=s.window();
 let answer=await s.credentials(b);assert.equal(answer.statusCode,200,answer.body);
 assert.deepEqual([s.asked.at(-1).windowKey,s.asked.at(-1).customerId,'replayCredentialId' in s.asked.at(-1)],[b.windowKey,s.id,false]);
 await online(s,'b',{who:b});
 // Full: the router's page tells this phone so and offers the move.
 answer=await s.credentials(s.window());assert.equal(answer.statusCode,200,answer.body);
 // This window's own connection is still open, because its Stop got lost.
 answer=await s.credentials(a.who);assert.equal(answer.statusCode,200,answer.body);assert.equal('replayCredentialId' in s.asked.at(-1),false);
 assert.equal(await s.open(),2,'asking for details takes nobody offline and opens nothing');
});

withService('an own sign-in that has not started yet gets the same details again, of another phone it does not',async s=>{
 await s.buy(3);const a=s.window(),pending=await s.join('a',{windowKey:a.windowKey});
 assert.equal((await s.credentials(a)).statusCode,200);assert.equal(s.asked.at(-1).replayCredentialId,pending.requestKey);
 assert.equal((await s.credentials(s.window())).statusCode,200);assert.equal('replayCredentialId' in s.asked.at(-1),false);
 // At the other site it is a new sign-in.
 assert.equal((await s.credentials(a,{at:1})).statusCode,200);assert.equal('replayCredentialId' in s.asked.at(-1),false);
 // The details ran out meanwhile: a phone of a shared bundle gets new ones at once.
 s.network.answer=(reply,body)=>body.replayCredentialId?reply(409,{error:'credential_expired'}):reply(200,{siteId:body.siteId,nasId:body.nasId,username:'new',expiresAt:new Date(Date.now()+300000).toISOString(),accessContractVersion:2});
 const answer=await s.credentials(a);assert.equal(answer.statusCode,200,answer.body);assert.equal(answer.json().username,'new');
});

withService('the window key goes to the network service unless the switch is off, and never comes from the request',async s=>{
 await s.buy(1);const who=s.window();
 for(const [mode,expected] of [['off',undefined],['learn',who.windowKey],['on',who.windowKey]])await withSwitch(mode,async()=>{
  const answer=await s.credentials(who);assert.equal(answer.statusCode,200,answer.body);assert.equal(s.asked.at(-1).windowKey,expected,mode);
 });
 const forged=await s.post(who,'/v2/network/credentials',{siteId:s.sites[0][0],requestKey:randomUUID(),windowKey:'0'.repeat(64)});
 assert.deepEqual([forged.statusCode,forged.json()],[400,{error:'invalid_request'}]);
});

withService('a slow network service holds the family up for at most a second and a half',async s=>{
 await s.buy(3);const began=Date.now();s.network.answer=()=>{};
 const answer=await s.credentials(s.window());assert.equal(answer.statusCode,503);
 assert.ok(Date.now()-began<3500,`${Date.now()-began} ms`);
});

withService('Disconnect ends this phone only, and nobody can end a phone that is not shown',async s=>{
 await s.buy(3);const a=await online(s,'a'),b=await online(s,'b');
 for(const extra of [{},{move:true},{others:true}]){const answer=await s.disconnect(a.who,b.connection,extra);assert.deepEqual([answer.statusCode,answer.json()],[404,{error:'not_found'}],JSON.stringify(extra));}
 assert.equal((await s.row(b.connection)).disconnect_requested_at,null);
 const answer=await s.disconnect(a.who,a.connection);assert.deepEqual([answer.statusCode,answer.json()],[202,{state:'disconnect_pending'}]);
 assert.ok((await s.row(a.connection)).customer_ended_at);assert.equal((await s.row(b.connection)).state,'active');
 await s.packet(a.connection,'stop',5n);assert.equal(await s.ask('a'),'paused');
 // The other way round: the older phone goes on while the newer one is ended.
 const back=await s.ask('a',{tap:true});await s.packet(back,'start');assert.equal((await s.disconnect(b.who,b.connection)).statusCode,202);
 await s.packet(b.connection,'stop',5n);assert.equal(await s.ask('b'),'paused');await s.packet(back,'stop',9n);assert.equal(typeof await s.ask('a'),'object');
});

withService('"Take my other phones offline" pauses those that are online, away or unknown, and not this one',async s=>{
 await s.buy(5);const a=await online(s,'a'),b=await online(s,'b'),c=await online(s,'c',{at:1}),away=await online(s,'d');
 const unknown=await s.join('e');await s.packet(unknown,'start');await s.pool.query('UPDATE access_grants SET phone_key=NULL,window_key=NULL WHERE id=$1',[unknown.grant.id]);
 await s.packet(away.connection,'stop',5n);await s.router(away.connection,true,{fenced:0});
 // An earlier connection of this phone stays as it is.
 const both=await s.disconnect(a.who,a.connection,{others:true,move:true});assert.deepEqual([both.statusCode,both.json()],[400,{error:'invalid_request'}]);
 const answer=await s.disconnect(a.who,a.connection,{others:true});assert.deepEqual([answer.statusCode,answer.json()],[202,{state:'disconnect_pending'}]);
 const own=await s.row(a.connection);assert.deepEqual([own.state,own.customer_ended_at,own.disconnect_requested_at],['active',null,null]);
 for(const {grant} of [b.connection,c.connection,unknown]){const row=await s.row({grant});assert.ok(row.customer_ended_at&&row.disconnect_requested_at&&row.state==='uncertain');}
 assert.equal((await s.row(away.connection)).state,'closed');
 for(const phone of [b,c])await s.packet(phone.connection,'stop',5n);
 assert.deepEqual([await s.ask('b'),await s.ask('c',{at:1}),await s.ask('d')],['paused','paused','paused']);
 assert.equal(typeof await s.ask('b',{tap:true}),'object','a tap on that phone brings it back');
 await s.packet(a.connection,'stop',5n);assert.equal(typeof await s.ask('a'),'object','this phone comes back by itself');
});

withService('"Move my Wi-Fi to this phone" works for a bundle for one phone as before, and asks the router sooner',async s=>{
 await s.buy(1);const a=await online(s,'a'),b=s.window();
 const answer=await s.disconnect(b,a.connection,{move:true});assert.deepEqual([answer.statusCode,answer.json()],[202,{state:'disconnect_pending'}]);
 const row=await s.row(a.connection);assert.ok(row.disconnect_requested_at&&row.rejoin_asked_at);assert.equal(row.customer_ended_at,null);
});

withService('a connection from before the windows were known belongs to the window while it is the only one',async s=>{
 await s.buy(3);const a=await withSwitch('off',()=>s.join('a'));await s.packet(a,'start');await s.packet(a,'interim',5n);const who=s.window();
 assert.equal((await s.usage(who)).session.grantId,a.grant.id);assert.equal((await s.disconnect(s.window(),{grant:{id:randomUUID()}})).statusCode,404);
 await online(s,'b');assert.equal((await s.usage(who)).session,null,'with a second one nobody can tell any more');assert.equal((await s.disconnect(who,a)).statusCode,404);
});

withService('the site of a purchase is where this phone is, or where all the others are',async s=>{
 await s.buy(5);const a=await online(s,'a'),b=await online(s,'b',{at:1}),visitor=s.window();
 const site=async who=>{const {purchaseContext}=await s.session(who);return purchaseContext.cash.status==='ready'?[purchaseContext.cash.site.id,purchaseContext.cash.source]:purchaseContext.cash.reason;};
 assert.deepEqual(await site(a.who),[s.sites[0][0],'network_session']);assert.deepEqual(await site(b.who),[s.sites[1][0],'network_session']);
 const unsure=await site(visitor);assert.notEqual(unsure,'ambiguous_session');assert.ok(!Array.isArray(unsure)||unsure[1]!=='network_session','two sites: recorded online, not guessed');
 await s.packet(b.connection,'stop',5n);await s.router(b.connection,true,{fenced:0});await online(s,'c');
 assert.deepEqual(await site(visitor),[s.sites[0][0],'network_session'],'all at one site');
});

withService('a used-up bundle is told to every phone, also while the counters of another one need a person',async s=>{
 const bundle=await s.buy(3,{bytes:1000n}),a=await online(s,'a'),b=await online(s,'b');
 await s.packet(a.connection,'interim',600n);await s.packet(b.connection,'interim',400n);
 await s.packet(a.connection,'stop',650n);await s.packet(b.connection,'stop',400n);await s.packet(b.connection,'stop',500n);
 assert.equal((await s.row(b.connection)).accounting_anomaly,true);
 const ended=async who=>{const answer=await s.get(who,'/v1/ended-bundle');assert.equal(answer.statusCode,200,answer.body);return answer.json().ended;};
 const seen=await ended(a.who);assert.deepEqual([seen.id,seen.reason,seen.nextReady],[bundle,'data',false]);
 assert.equal(await ended(b.who),null,'this phone first needs a person at PasoFi');
});

withService('five phones may keep their pages open: no request is refused for two minutes of refreshing',async s=>{
 await s.buy(5);const phones=[];for(const name of ['a','b','c','d','e'])phones.push(await online(s,name));
 // Two minutes with a question every five seconds and one after every tap come down to this many in each minute.
 const answers=[];for(let round=0;round<24;round++)answers.push(...await Promise.all(phones.map(phone=>s.get(phone.who,'/v2/usage'))));
 assert.deepEqual([...new Set(answers.map(answer=>answer.statusCode))],[200]);assert.equal(answers.length,120);
 // One window alone still has its limit.
 let refused=0;for(let index=0;index<45;index++)if((await s.get(phones[0].who,'/v2/usage')).statusCode===429)refused++;
 assert.equal(refused,9);assert.equal((await s.get(phones[1].who,'/v2/usage')).statusCode,200,'and does not use up the others\'');
});
