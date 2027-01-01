import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,hkdfSync,randomBytes,randomUUID} from 'node:crypto';
import {issueRadiusCredential} from '../dist/credentials.js';
import {forgetOldPhones} from '../dist/known-phones.js';
import {networkUrl,prepaidDb,site} from './known-phones-fixture.mjs';
import {standInLedger} from './stand-in-ledger.mjs';

// Several phones on one bundle, as the router and the ledger see them. The ledger
// is a stand-in that answers as the contract says, also for an older release.
const at=(name,work,{mode,...options}={})=>test(name,{skip:!networkUrl||!prepaidDb,timeout:60000},async t=>{
 const ledger=standInLedger({mode}),s=await site({ledger:ledger.routes,...options});try{await work(s,ledger,t);}finally{await s.close();}});
const windowKey=()=>randomBytes(32).toString('hex'),ends='PF:ends=2027-01-05T10:00:00Z';
async function family(s,ledger,phones){const person=await s.customer();ledger.bundles.set(person.id,phones);return person;}
/** The same customer at another site. */
const there=(where,person)=>({...person,credential:windowKey=>issueRadiusCredential(where.network,{customerId:person.id,nasId:where.nasId,requestKey:randomUUID(),windowKey},{version:1,key:randomBytes(32)})});
const known=async(s,person)=>(await s.network.query("SELECT site_id,encode(window_key,'hex') AS window_key FROM known_phones WHERE customer_id=$1 ORDER BY connected_at",[person.id])).rows;
const until=async(done,what)=>{for(const end=Date.now()+5000;!await done();){assert.ok(Date.now()<end,what);await new Promise(resolve=>setTimeout(resolve,10));}};
const message=session=>session.reply.body['reply:Reply-Message'];
const last=(ledger,path)=>ledger.asked.filter(([url])=>url.endsWith(path)).at(-1)[1];

at('three phones are online together, the fourth reads how many, and can take a place',async(s,ledger)=>{
 const person=await family(s,ledger,3),phones=Array.from({length:4},()=>s.phone()),windows=phones.map(windowKey),sessions=[];
 for(let i=0;i<3;i++){
  sessions.push(await phones[i].signIn(person,{windowKey:windows[i],version:i===1?2:1}));
  assert.equal(message(sessions[i]),`${ends};phones=3`);
  const asked=last(ledger,'/radius/grants');
  assert.equal(asked.windowKey,windows[i]);
  // The same phone at every site, and nobody can read the address or the customer from it.
  assert.equal(asked.phoneKey,createHmac('sha256',Buffer.from(hkdfSync('sha256','test_known_phones_network_secret_32_bytes','','pasofi-ledger-phones',32))).update(`${person.id}|${phones[i].address}`).digest('hex'));
 }
 await until(async()=>(await known(s,person)).length===3,'not all known');
 assert.equal(await phones[3].tryIn(person,windows[3]),'PF:phones=3');
 await until(async()=>(await known(s,person)).length===4,'a refused phone is known too');
 assert.deepEqual((await known(s,person)).map(row=>row.window_key),windows,'and no other is forgotten');
 // By itself and after a tap it reads the same, and nobody goes offline for it.
 for(const word of ['','again-','start-'])assert.equal(await phones[3].back(word),'PF:phones=3');
 await s.round();assert.equal(s.router.active.length,3);
 // The router's page: ask for the place, wait, sign in.
 assert.equal(await phones[3].back('take-'),'PF:wait');
 const taken=last(ledger,'/rejoin');assert.deepEqual([taken.take,taken.tap,taken.windowKey],[true,true,windows[3]]);
 assert.equal(await phones[3].back('start-'),'PF:phones=3','not before the other one is off');
 await s.round();assert.deepEqual(s.router.active.map(row=>row.user),sessions.slice(0,2).map(one=>one.row.user),'the one that came online last');
 const fourth=await phones[3].back('start-');assert.equal(message(fourth),`${ends};phones=3`);
 assert.equal('take' in last(ledger,'/rejoin'),false);assert.equal(s.router.active.length,3);
 assert.ok(s.router.active.every(row=>!row.user.startsWith('take-')));
 // The phone that lost its place reads the same as any other that comes too late.
 assert.equal(await phones[2].back(),'PF:phones=3');
 // One leaves, the others stay.
 assert.equal(await sessions[0].stop(1,1),204);assert.ok((await phones[2].back()).reply);assert.equal(s.router.active.length,3);
 await s.round();assert.deepEqual(s.problems,[]);assert.ok(ledger.limits.every(body=>body.limit===200));
});

at('a phone comes back with the window it was joined with',async(s,ledger)=>{
 const person=await family(s,ledger,2),phone=s.phone(),first=windowKey(),second=windowKey();
 await (await phone.signIn(person,{windowKey:first})).stop(1,1);
 await (await phone.back()).stop(1,1);assert.equal(last(ledger,'/rejoin').windowKey,first);
 await (await phone.back('again-')).stop(1,1);assert.equal(last(ledger,'/rejoin').windowKey,first,'the key stays with the phone');
 // Joined again in another window, then with details from before the keys.
 await (await phone.signIn(person,{windowKey:second})).stop(1,1);
 await (await phone.back()).stop(1,1);assert.equal(last(ledger,'/rejoin').windowKey,second);
 ledger.windows.set(second,'code');assert.equal(await phone.back(),'PF:code');
 ledger.windows.set(second,'none');assert.equal(await phone.back('start-'),'PF:none');
 await (await phone.signIn(person)).stop(1,1);
 await (await phone.back()).stop(1,1);assert.equal('windowKey' in last(ledger,'/rejoin'),false);assert.match(last(ledger,'/rejoin').phoneKey,/^[0-9a-f]{64}$/);
 // Both keys go with the phone after 30 days.
 await (await phone.signIn(person,{windowKey:first})).stop(1,1);
 const keys=()=>s.network.query('SELECT 1 FROM radius_credentials WHERE nas_id=$1 AND window_key IS NOT NULL',[s.nasId]).then(rows=>rows.rowCount);
 assert.equal(await keys(),3);await forgetOldPhones(s.network);assert.equal(await keys(),3);
 await s.network.query("UPDATE radius_credentials SET created_at=now()-interval '31 days' WHERE nas_id=$1",[s.nasId]);await s.network.query("UPDATE known_phones SET connected_at=now()-interval '31 days' WHERE site_id=$1",[s.siteId]);
 await forgetOldPhones(s.network);assert.equal(await keys(),0);assert.deepEqual(await known(s,person),[]);
});

at('a bundle for one phone forgets the others at every site, also where the number is named',async(s,ledger)=>{
 const two=await site({ledger:ledger.routes});
 try{
  const person=await family(s,ledger,1),old=s.phone(),next=two.phone();
  const session=await old.signIn(person);assert.equal(message(session),ends,'one phone: the answer of today');
  assert.equal(await next.tryIn(there(two,person)),'PF:phones=1');
  await until(async()=>(await known(s,person)).length===2,'a refusal forgets nobody');
  assert.equal(await session.stop(1,1),204);await next.signIn(there(two,person));
  await until(async()=>(await known(s,person)).length===1,'the other phone is still known');
  assert.equal((await known(s,person))[0].site_id,two.siteId);assert.equal(await old.back(),'PF:none');
 }finally{await two.close();}
});

at('ten phones are known per site, the latest ones',async(s,ledger)=>{
 const two=await site({ledger:ledger.routes});
 try{
  const person=await family(s,ledger,5),phones=Array.from({length:12},()=>s.phone()),elsewhere=two.phone();
  await (await elsewhere.signIn(there(two,person))).stop(1,1);
  for(const phone of phones){await (await phone.signIn(person)).stop(1,1);await s.network.query("UPDATE radius_credentials SET created_at=now()-interval '2 minutes' WHERE customer_id=$1",[person.id]);}
  await until(async()=>(await known(s,person)).length===11,'ten here and one there');
  for(const [i,phone] of phones.entries()){const back=await phone.back();if(i<2)assert.equal(back,'PF:none');else await back.stop(1,1);}
  await (await elsewhere.back()).stop(1,1);
 }finally{await two.close();}
});

at('a phone that was sold no longer comes back with its former owner at the other site',async(s,ledger)=>{
 const two=await site({ledger:ledger.routes}),off=await site({ledger:ledger.routes,switchedTo:'off'});process.env.PASOFI_KNOWN_PHONES='on';
 try{
  const anna=await family(s,ledger,3),annasOther=s.phone(),phone=s.phone(),sameThere=two.phone(phone.address);
  await (await annasOther.signIn(anna)).stop(1,1);
  const sell=async(site,owner,mode)=>{
   ledger.mode='on';await (await sameThere.signIn(there(two,anna))).stop(1,1);await until(async()=>(await known(s,anna)).some(row=>row.site_id===two.siteId),'not known');
   ledger.mode=mode;await (await site.phone(phone.address).signIn(there(site,owner))).stop(1,1);
  };
  for(const [where,phones] of [[s,2],[s,1],[off,2],[off,1]]){
   const ben=await family(s,ledger,phones);await sell(where,ben,'on');
   await until(async()=>!(await known(s,anna)).some(row=>row.site_id===two.siteId),`still known to the former owner: ${where===off?'off':'on'}, ${phones}`);
   assert.equal(await sameThere.back(),'PF:none');assert.equal((await known(s,ben)).length,where===off?0:1);
   assert.deepEqual((await known(s,anna)).map(row=>row.site_id),[s.siteId],'her other phones stay');
  }
  // A ledger that names no number: as today.
  const carl=await family(s,ledger,2);await sell(s,carl,'older');assert.equal((await known(s,carl)).length,1);assert.equal((await known(s,anna)).length,2);
  // Several phones of one customer stay known where a site remembers none itself.
  const person=await family(s,ledger,2),first=s.phone(),second=off.phone();ledger.mode='on';
  await (await first.signIn(person)).stop(1,1);await until(async()=>(await known(s,person)).length===1,'not known');
  await (await second.signIn(there(off,person))).stop(1,1);await off.flush();assert.equal((await known(s,person)).length,1);
  // One at a time again after the change of the bundle.
  ledger.bundles.set(person.id,1);process.env.PASOFI_KNOWN_PHONES='off';await off.listen();await (await second.signIn(there(off,person))).stop(1,1);
  await until(async()=>!(await known(s,person)).length,'still known');
 }finally{await off.close();await two.close();}
});

at('with a ledger from before, everything is as it was, and asking for a place opens nothing',async(s,ledger)=>{
 const person=await family(s,ledger,3),phone=s.phone(),second=s.phone(),window=windowKey();
 const session=await phone.signIn(person,{windowKey:window});assert.equal(message(session),ends);
 assert.equal(await second.tryIn(person,windowKey()),401,'no word, because the ledger gave none');
 assert.equal(await second.back(),'PF:none');assert.equal((await known(s,person)).length,1,'nor is it known');
 assert.equal(await phone.back(),'PF:wait');assert.equal(await session.stop(1,1),204);
 // That ledger strips `take` and takes the question for an ordinary one.
 assert.equal(await phone.back('take-'),'PF:wait');assert.equal(s.router.active.length,0);
 assert.equal(ledger.grants.filter(one=>!one.closed).length,1,'it has opened a connection');
 assert.equal(await phone.back('start-'),'PF:wait');await s.round();
 assert.deepEqual(ledger.grants.map(one=>one.closed),['stop','clean-up'],'which clean-up ends, because nobody used it');
 const back=await phone.back('start-');assert.equal(message(back),ends);assert.equal(await back.stop(1,1),204);
 // The other phone: the last one is known, as before.
 await (await second.signIn(person)).stop(1,1);await until(async()=>(await known(s,person)).length===1,'two are known');
 assert.equal(await phone.back(),'PF:none');assert.deepEqual(s.problems,[]);
},{mode:'older'});

at('every word of the ledger reaches the page after both ways to sign in, and an odd number is none',async(s,ledger)=>{
 const person=await family(s,ledger,2),phone=s.phone();await (await phone.signIn(person)).stop(1,1);
 const other=s.phone(),words=[['used-up'],['next'],['paused'],['wait'],['none'],['review'],['code'],...[1,2,3,4,5].map(phones=>['phones',phones])];
 for(const [reason,phones] of words){
  ledger.answer=[409,{error:'refused',reason,...(phones?{phones}:{})}];const text=`PF:${reason}${phones?`=${phones}`:''}`;
  for(const word of ['','again-','start-','take-'])assert.equal(await phone.back(word),text);
  assert.equal(await other.tryIn(person),text);
  // Only a phone that has to wait for a place goes on by its address.
  const remembered=reason==='phones'||reason==='wait';if(remembered)await until(async()=>(await known(s,person)).length===2,text);
  await s.flush();assert.equal((await known(s,person)).length,remembered?2:1,text);assert.equal(s.lines.at(-1).includes(`remembered, ${reason} 1`),remembered);
  await s.network.query('DELETE FROM known_phones WHERE customer_id=$1 AND phone_hash NOT IN (SELECT phone_hash FROM radius_credentials WHERE phone_hash IS NOT NULL)',[person.id]);
  await s.network.query("UPDATE radius_credentials SET created_at=created_at-interval '1 minute' WHERE customer_id=$1",[person.id]);await s.listen();
 }
 for(const phones of [undefined,null,0,6,-1,2.5,'3',[3]]){
  ledger.answer=[409,{error:'refused',reason:'phones',phones}];
  for(const reply of [(await phone.ask('start-')).reply,(await phone.ask('take-')).reply])assert.deepEqual(reply,{status:401,body:{error:'rejected'}});
  assert.equal(await other.tryIn(person),401);
  await s.network.query("UPDATE radius_credentials SET created_at=created_at-interval '1 minute' WHERE customer_id=$1",[person.id]);
 }
 assert.equal((await known(s,person)).length,1);
 // A number that makes no sense behind an accepted sign-in is left out, and the bundle counts as one for one phone.
 ledger.answer=null;ledger.bundles.set(person.id,7);
 const session=await other.signIn(person);assert.equal(message(session),ends);await until(async()=>(await known(s,person)).length===1,'two are known');
});

at('where phones are not remembered, the words still come and nobody is known',async(s,ledger)=>{
 const person=await family(s,ledger,2),phones=Array.from({length:3},()=>s.phone());
 for(const phone of phones.slice(0,2))assert.equal(message(await phone.signIn(person,{windowKey:windowKey()})),`${ends};phones=2`);
 assert.equal(await phones[2].tryIn(person,windowKey()),'PF:phones=2');
 assert.deepEqual((await phones[2].ask('take-')).reply,{status:401,body:{error:'rejected'}});
 await s.flush();assert.deepEqual(await known(s,person),[]);
},{switchedTo:'off'});

at('the keys, the address and the customer stay out of answers and logs',async(s,ledger)=>{
 const person=await family(s,ledger,1),phone=s.phone(),second=s.phone(),window=windowKey(),replies=[];
 replies.push((await phone.signIn(person,{windowKey:window})).reply);
 const details=await person.credential(window);assert.deepEqual(Object.keys(details).sort(),['expiresAt','password','username']);
 replies.push((await second.ask('take-')).reply,await second.tryIn(person,window));await until(async()=>(await known(s,person)).length===2,'not known');
 replies.push((await second.ask('take-')).reply);await s.flush();
 const keys=ledger.asked.flatMap(([,body])=>[body.phoneKey,body.windowKey]).filter(Boolean);assert.ok(keys.length>=5);
 const told=(JSON.stringify(replies)+s.lines.join()+s.problems.join()).toLowerCase();
 for(const secret of [...keys,person.id,phone.address,second.address])assert.ok(!told.includes(secret.toLowerCase()));
});

// A power cut with a slow router and many people: how often is the router asked?
at('two hundred connections after a restart are settled with one look at the router',async(s,ledger)=>{
 const family5=await family(s,ledger,5),hash=randomBytes(32);ledger.grants.length=0;
 for(let i=0;i<200;i++){
  const requestKey=randomUUID();
  await s.network.query(`INSERT INTO radius_credentials(id,username,secret_hash,customer_id,nas_id,created_at,expires_at) VALUES($1,$2,$3,$4,$5,now()-interval '10 minutes',now()-interval '8 minutes')`,[requestKey,randomBytes(24).toString('base64url'),hash,i%40?randomUUID():family5.id,s.nasId]);
  ledger.grants.push({id:randomUUID(),generation:randomUUID(),customerId:i%40?'other':family5.id,siteId:s.siteId,nasId:s.nasId,requestKey,sessionId:s.sessionNumber(),issuedAt:new Date(Date.now()-600000),askedFor:true});
 }
 s.router.before=()=>new Promise(resolve=>setTimeout(resolve,1500));
 assert.equal(await s.restart(),204);await s.round();
 assert.equal(s.router.requests.length,1);assert.equal(ledger.grants.filter(one=>one.closed==='clean-up').length,200);assert.deepEqual(s.problems,[]);
});
