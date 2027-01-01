import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {issueGrant,markNasRestart,reconcileGrant} from '../dist/grants.js';
import {rejoin} from '../dist/rejoin.js';
import {GB,answerOf,family,key,withSwitch} from './fixtures/family.mjs';

// Several phones on one bundle. These tests always run with the switch on, whatever the whole run uses.
process.env.PASOFI_PHONES_PER_BUNDLE='on';
const url=process.env.PAMOFI_TEST_DATABASE_URL;
const withFamily=(name,work,options)=>test(name,{skip:!url},async()=>{const f=await family(url,options);try{await work(f);}finally{await f.close();}});
const cut=row=>!!row.disconnect_requested_at;

for(let places=1;places<=5;places++)for(const sites of [1,2])withFamily(`${places+3} phones at the same moment at ${sites===1?'one site':'two sites'}: exactly ${places} get in`,async f=>{
 await f.buy(places);
 const answers=await Promise.all(Array.from({length:places+3},(_,index)=>answerOf(f.join(`p${index}`,{at:index%sites}))));
 assert.equal(answers.filter(answer=>answer==='in').length,places,answers.join(' '));
 assert.deepEqual(new Set(answers.filter(answer=>answer!=='in')),new Set([`phones_in_use=${places}`]));
 assert.equal(await f.open(),places);
});

for(let places=2;places<=5;places++)withFamily(`the same by Wi-Fi address, and mixed with sign-ins from the pages: ${places}`,async f=>{
 const names=Array.from({length:places+3},(_,index)=>`p${index}`);
 await f.buy(places);for(const name of names)f.phone(name).keys.push(randomUUID());
 // The time has started, so phones may come back without a tap.
 const [first]=await f.online(['p0']);
 const answers=await Promise.all(names.slice(1).map((name,index)=>index%2?answerOf(f.join(name)):f.ask(name).then(answer=>typeof answer==='object'?'in':answer)));
 assert.equal(answers.filter(answer=>answer==='in').length,places-1,answers.join(' '));
 assert.ok(answers.every(answer=>['in',`phones=${places}`,`phones_in_use=${places}`].includes(answer)),answers.join(' '));
 assert.equal(await f.open(),places);assert.equal((await f.row(first)).state,'active');
});

withFamily('two phones use one amount: both are cut when the sum is reached, and nothing is charged twice or carried over',async f=>{
 const bundle=await f.buy(2),[a,b]=await f.online(['a','b']);
 await f.packet(a,'interim',3n*GB);await f.packet(b,'interim',1900000000n);
 assert.deepEqual([cut(await f.row(a)),cut(await f.row(b))],[false,false]);assert.equal(await f.used(bundle),4900000000n);
 await f.packet(a,'interim',3200000000n);
 assert.deepEqual([cut(await f.row(a)),cut(await f.row(b))],[true,true]);assert.equal(await f.used(bundle),5n*GB);
 // What both used until they were offline is stored, and is nobody's debt.
 await f.packet(b,'interim',2050000000n);await f.packet(b,'stop',2080000000n);await f.packet(a,'stop',3350000000n);
 const rows=[await f.row(a),await f.row(b)];
 for(const row of rows){assert.equal(row.accounting_anomaly,false);assert.ok(row.stop_received_at);}
 assert.equal(await f.held(),null);assert.equal(await f.used(bundle),5n*GB);
 assert.equal(rows.reduce((sum,row)=>sum+BigInt(row.charged_bytes),0n),5n*GB,'the charges add up to the bundle exactly');
 assert.equal(await f.ask('b'),'used-up');
 const next=await f.buy(2);
 assert.equal(await f.ask('b'),'next','nobody starts the next bundle without a tap');
 const again=await f.ask('b',{tap:true});assert.equal(typeof again,'object');await f.packet(again,'start');
 const other=await f.ask('a');assert.equal(typeof other,'object','the other phone follows by itself');assert.notEqual(other.grant.id,a.grant.id);
 assert.equal(await f.used(next),0n);
});

withFamily('five phones report at the same moment: the amount is charged exactly once',async f=>{
 const bundle=await f.buy(5),phones=await f.online(['a','b','c','d','e']);
 for(let round=1n;round<=8n;round++)await Promise.all(phones.map((phone,index)=>f.packet(phone,'interim',round*(100000000n+BigInt(index)*7n))));
 const expected=phones.reduce((sum,_,index)=>sum+8n*(100000000n+BigInt(index)*7n),0n);
 assert.equal(await f.used(bundle),expected);assert.equal(phones.length,await f.open());
 // Far over the amount together, each on its own far below it.
 await Promise.all(phones.map(phone=>f.packet(phone,'interim',1500000000n)));
 assert.equal(await f.used(bundle),5n*GB);
 await Promise.all(phones.map((phone,index)=>f.packet(phone,'stop',1500000000n+BigInt(index)*1000n)));
 const rows=await Promise.all(phones.map(f.row));
 assert.ok(rows.every(row=>cut(row)&&row.stop_received_at&&!row.accounting_anomaly));
 assert.equal(rows.reduce((sum,row)=>sum+BigInt(row.charged_bytes),0n),5n*GB);assert.equal(await f.held(),null);
});

test('a bundle without a data limit ends for all phones at the same moment',{skip:!url},async()=>{
 const f=await family(url),saved=[process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED,process.env.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON];
 process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='true';process.env.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON=JSON.stringify(f.sites.map(([site])=>site));
 try{
  const bundle=await f.buy(3,{bytes:null,seconds:3600}),a=await f.join('a',{timeOnly:true}),b=await f.join('b',{timeOnly:true});
  // Phone b came before anybody had reported: the time then starts with the first sign-in.
  await pause(30);await f.packet(b,'start');await f.packet(a,'start');
  const c=await f.ask('c',{timeOnly:true,at:1});assert.equal(typeof c,'object');
  const {ends}=(await f.pool.query('SELECT activated_at+make_interval(secs=>validity_seconds) AS ends FROM purchase_entitlements WHERE id=$1',[bundle])).rows[0];
  for(const phone of [b,c])assert.ok((await f.row(phone)).deadline.getTime()<=ends.getTime(),'nobody stays online longer than the bundle');
  assert.equal((await f.row(c)).deadline.getTime(),ends.getTime());
  await f.packet(a,'interim',90n*GB);assert.deepEqual([cut(await f.row(a)),await f.used(bundle)],[false,90n*GB]);
 }finally{
  await f.close();
  for(const [index,name] of ['PAMOFI_TIME_ONLY_NETWORK_ENABLED','PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON'].entries())if(saved[index]===undefined)delete process.env[name];else process.env[name]=saved[index];
 }
});

for(const before of ['on','off'])withFamily(`a sign-in whose answer got lost is answered again after another phone used data (joined with the switch ${before})`,async f=>{
 const again=randomUUID(),sign=phoneKey=>issueGrant(f.pool,f.id,...f.sites[0],again,'x-1',1,[],{phoneKey});
 await f.buy(2);const first=await withSwitch(before,()=>sign(before==='on'?key('q'):undefined)),[b]=await f.online(['b']);await f.packet(b,'interim',1500n);
 assert.equal((await sign(key('q'))).id,first.id);assert.equal(await f.open(),2);
});

withFamily('Disconnect on one phone pauses that phone only',async f=>{
 await f.buy(2);const [a,b]=await f.online(['a','b']);
 await f.packet(a,'stop',1000n,{customerEnded:true});assert.equal(await f.ask('a'),'paused');
 await f.packet(b,'stop',10n);assert.equal(typeof await f.ask('b'),'object','the other one comes back by itself');
 assert.equal(typeof await f.ask('a',{tap:true}),'object','and the first after a tap');
});

withFamily('a phone whose Stop got lost waits for its own clean-up; the others go on',async f=>{
 await f.buy(2);const [a,b]=await f.online(['a','b']);
 assert.equal(await f.ask('a'),'wait');assert.ok((await f.row(a)).rejoin_asked_at);assert.equal(await f.ask('c'),'phones=2');
 await f.packet(b,'stop',5n);assert.equal(typeof await f.ask('b'),'object');
 await f.pool.query("UPDATE access_grants SET issued_at=now()-interval '5 minutes',accounting_started_at=now()-interval '5 minutes',last_accounting_at=now()-interval '4 minutes' WHERE id=$1",[a.grant.id]);
 assert.equal((await f.router(a)).state,'closed');assert.equal(typeof await f.ask('a'),'object');assert.equal(await f.open(),2);
});

withFamily('a phone that changes the site keeps its one place',async f=>{
 await f.buy(2);const [a]=await f.online(['a']);f.phone('a',1).keys.push(...f.phone('a').keys);
 // With its Stop it is in at once, without it only its own clean-up is waited for.
 await f.packet(a,'stop',5n);const there=await f.ask('a',{at:1});assert.equal(typeof there,'object');await f.packet(there,'start');
 assert.equal(await f.open(),1);f.phone('a').keys.push(there.requestKey);assert.equal(await f.ask('a'),'wait');
 const [b]=await f.online(['b']);assert.equal((await f.row(b)).state,'active');assert.equal(await f.open(),2);
});

withFamily('late reports: a first Stop is charged, a contradiction stays with its own phone',async f=>{
 const bundle=await f.buy(3),[a,b]=await f.online(['a','b']);await f.packet(a,'interim',1000n);await f.closedEarly(a);
 await f.packet(a,'stop',4000n);
 let row=await f.row(a);assert.deepEqual([row.state,row.charged_bytes,await f.used(bundle),await f.held()],['closed','4000',4000n,null]);
 assert.equal((await f.row(b)).state,'active');
 await f.packet(a,'interim',9000n);row=await f.row(a);
 assert.deepEqual([row.accounting_anomaly,row.state,cut(row),await f.held()],[true,'uncertain',true,null]);
 const other=await f.row(b);assert.deepEqual([other.state,other.accounting_anomaly,cut(other)],['active',false,false]);
 assert.equal(await f.ask('a'),'review','its counters need a person at PasoFi');
 await f.packet(b,'stop',5n);assert.equal(typeof await f.ask('b'),'object');
});

withFamily('the router still shows a phone after its close: only this phone is cut off again',async f=>{
 await f.buy(3);const [a,b]=await f.online(['a','b']);await f.packet(a,'stop',10n);assert.equal((await f.router(a,true,{fenced:0})).state,'closed');
 await pause(5);assert.equal((await f.router(a,false,{fenced:0})).reviewRequired,true);
 assert.deepEqual([(await f.row(a)).state,(await f.row(b)).state,await f.held()],['uncertain','active',null]);
});

withFamily('a waiting bundle for more phones does not start while one for a single phone runs',async f=>{
 const [mini]=[await f.buy(1),await f.buy(5)];await f.online(['a']);
 assert.equal(await answerOf(f.join('b')),'phones_in_use=1');
 assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM access_grants WHERE customer_id=$1 AND entitlement_id<>$2',[f.id,mini])).rows[0].n,0);
});

withFamily('after a power cut all five come back, one clean-up after the other',async f=>{
 const names=['a','b','c','d','e'];await f.buy(5);await f.online(names);
 assert.deepEqual(await Promise.all(names.map(name=>f.ask(name))),names.map(()=>'wait'),'each waits for its own end');
 for(const name of names){
  const before=f.phone(name).last;
  await f.pool.query("UPDATE access_grants SET issued_at=now()-interval '5 minutes',accounting_started_at=now()-interval '5 minutes',last_accounting_at=now()-interval '4 minutes' WHERE id=$1",[before.grant.id]);
  assert.equal((await f.router(before)).state,'closed');assert.equal(typeof await f.ask(name),'object',name);
 }
 assert.equal(await f.open(),5);
});

withFamily('every place taken: the page learns the number, and a person can move the bundle',async f=>{
 await f.buy(3);const places=[];for(const name of ['a','b','c']){places.push(...await f.online([name]));await pause(5);}
 const [a,b,c]=places;
 assert.equal(await answerOf(f.join('d')),'phones_in_use=3');assert.equal(await f.why('d'),'phones=3');
 assert.deepEqual((await Promise.all(places.map(f.row))).map(cut),[false,false,false],'asking cuts nobody off');
 // The phone that came last goes, and only one goes however often and by whom the place is asked for.
 assert.equal(await f.ask('d',{take:true}),'wait');assert.deepEqual((await Promise.all(places.map(f.row))).map(cut),[false,false,true]);
 assert.equal(await f.ask('d',{take:true}),'wait');assert.equal(await f.why('d'),'wait');assert.equal(await f.ask('e',{take:true}),'wait');
 assert.deepEqual((await Promise.all(places.map(f.row))).map(cut),[false,false,true]);
 assert.equal(await f.ask('d',{tap:true}),'wait','nobody is in before the other one is out');
 await f.packet(c,'stop',100n);assert.equal(await f.ask('c'),'wait','the phone that lost its place lets the new one go first');
 const d=await f.ask('d',{tap:true});assert.equal(typeof d,'object');assert.equal(await f.open(),3);await f.packet(d,'start');
 assert.equal(await f.ask('c'),'phones=3');
 // Taken back: again only the last one goes.
 assert.equal(await f.ask('c',{take:true}),'wait');
 assert.deepEqual((await Promise.all([a,b,d].map(f.row))).map(row=>[row.state,cut(row)]),[['active',false],['active',false],['uncertain',true]]);
});

withFamily('two take-overs at the same moment free one place, and the phone that leaves by itself meanwhile is enough',async f=>{
 await f.buy(2);const [a,b]=await f.online(['a','b']);
 assert.deepEqual(await Promise.all([f.ask('c',{take:true}),f.ask('d',{take:true})]),['wait','wait']);
 const rows=await Promise.all([a,b].map(f.row));assert.equal(rows.filter(cut).length,1);
 // The other one ends by itself: both newcomers find a place.
 for(const connection of [a,b])await f.packet(connection,'stop',10n);
 const answers=await Promise.all(['c','d'].map(name=>f.ask(name,{tap:true})));
 assert.deepEqual(answers.map(answer=>typeof answer),['object','object']);
 // Clean-up still has to close the two that stopped. They take no place.
 for(const connection of [a,b])assert.equal((await f.router(connection,true,{fenced:0})).state,'closed');
 assert.equal(await f.open(),2);
});

withFamily('a silent phone: the router is asked first, and nobody is cut off by asking',async f=>{
 await f.buy(2);const [a,b]=await f.online(['a','b']);await f.silentFor(a,100);await f.silentFor(b,10);
 assert.equal(await f.why('c'),'wait');
 const silent=await f.row(a);assert.ok(silent.rejoin_asked_at);assert.deepEqual([cut(silent),silent.state,(await f.row(b)).rejoin_asked_at],[false,'active',null]);
 assert.equal(await f.ask('c'),'wait');
 await f.pool.query("UPDATE access_grants SET rejoin_asked_at=now()-interval '46 seconds' WHERE id=$1",[a.grant.id]);
 assert.equal(await f.ask('c'),'phones=2','after 45 seconds the page says the number instead of waiting for ever');
 assert.ok((await f.row(a)).rejoin_asked_at<new Date(Date.now()-40000),'asking again does not begin a new check');
 // Gone for good: one report of the router and the place is free.
 await f.pool.query("UPDATE access_grants SET last_accounting_at=now()-interval '4 minutes' WHERE id=$1",[a.grant.id]);
 await f.ask('c',{take:true});assert.deepEqual([cut(await f.row(a)),cut(await f.row(b))],[true,false],'when a person asks for the place, the silent one goes');
 assert.equal((await f.router(a)).state,'closed');assert.equal(typeof await f.ask('c',{tap:true}),'object');
});

withFamily('the same browser under a new Wi-Fi address is the same phone',async f=>{
 const windowKey=key(`w${f.id}`);await f.buy(2);
 const a=await f.join('a',{windowKey}),[b]=await f.online(['b']);await f.packet(a,'start');
 assert.equal(await f.ask('a2',{windowKey}),'phones=2');assert.equal(cut(await f.row(a)),false,'by itself it cuts nobody off');
 assert.equal(await f.why('a2',{windowKey}),'wait');
 const row=await f.row(a);assert.deepEqual([cut(row),row.taken_over_at,cut(await f.row(b))],[true,null,false],'a person sent it, so its own old connection goes');
});
withFamily('with a free place the same browser gets in under a new address, and its old connection ends by itself',async f=>{
 const windowKey=key(`w${f.id}`);await f.buy(3);const a=await f.join('a',{windowKey});await f.packet(a,'start');
 const again=await f.ask('a2',{windowKey});assert.equal(typeof again,'object');assert.equal(await f.open(),2);assert.equal((await f.row(a)).state,'active');
});

withFamily('a bundle for one phone names its number too and can be moved',async f=>{
 await f.buy(1);const [a]=await f.online(['a']);
 assert.deepEqual([await f.why('b'),await f.ask('b')],['phones=1','phones=1']);
 assert.equal(await f.ask('b',{take:true}),'wait');assert.equal(cut(await f.row(a)),true);
});

withFamily('after ten moves in an hour a person at PasoFi has to look',async f=>{
 await f.buy(2);const [a]=await f.online(['a','b']);
 await f.pool.query("UPDATE access_grants SET taken_over_at=now()-interval '5 minutes' WHERE id=$1",[a.grant.id]);
 const earlier=count=>f.pool.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,request_key,generation,state,reserved_bytes,issued_at,deadline,accounting_session_id,allowance_type,access_contract_version,taken_over_at,closed_at,absent_verified_at,credential_fenced_at)
  SELECT gen_random_uuid(),customer_id,entitlement_id,site_id,nas_id,gen_random_uuid(),gen_random_uuid(),'closed',reserved_bytes,issued_at,deadline,'z-'||gen_random_uuid(),allowance_type,access_contract_version,now()-interval '5 minutes',now(),now(),now()
  FROM access_grants,generate_series(1,$2) WHERE id=$1`,[a.grant.id,count]);
 await earlier(8);assert.equal(await f.ask('c',{take:true}),'wait','nine before, this is the tenth');
 await f.pool.query("UPDATE access_grants SET state='active',disconnect_requested_at=NULL WHERE customer_id=$1 AND state='uncertain'",[f.id]);
 assert.equal(await f.ask('c',{take:true}),'review');
});

withFamily('a window that ended comes back to what was there, and needs the code for a later bundle',async f=>{
 const guestKey=key(`k${f.id}`),ownKey=key(`m${f.id}`);await f.buy(2);
 const guest=await f.join('guest',{windowKey:guestKey}),own=await f.join('own',{windowKey:ownKey});await f.packet(guest,'start');await f.packet(own,'start');
 const ended={open:true,window:'ended',endedAt:new Date().toISOString()};await pause(20);
 // A voucher sold yesterday and entered now: what counts is when it became this guest's bundle.
 await f.buy(2,{ago:86400});
 await f.packet(guest,'stop',5n);const back=await f.ask('guest',{windowKey:guestKey,standing:async()=>ended});
 assert.equal(typeof back,'object');assert.equal((await f.row(back)).window_key.toString('hex'),guestKey,'the link to the window goes on');
 await f.packet(own,'interim',5n*GB-5n);await f.packet(own,'stop',5n*GB-5n);await f.packet(back,'stop',0n);
 assert.equal(await f.ask('guest',{windowKey:guestKey,standing:async()=>ended,tap:true}),'code');
 const started=await f.ask('own',{tap:true});assert.equal(typeof started,'object','the phone that bought it starts it');await f.packet(started,'start');
 assert.equal(await answerOf(f.join('guest',{windowKey:key(`n${f.id}`)})),'in','with the new code the other one joins');
 assert.equal(await f.ask('own',{standing:async()=>({open:true,window:'signed-out'})}),'none','signed out on this phone: not by itself');
});

withFamily('staff settle one phone while the others stay online',async f=>{
 await f.buy(3);const [a,b]=await f.online(['a','b','c']);
 await f.packet(b,'stop',10n);await f.packet(b,'stop',20n);
 assert.deepEqual([(await f.row(b)).accounting_anomaly,await f.held()],[true,null],'a second, higher Stop concerns this phone alone');
 await f.router(b,true,{fenced:0});assert.equal(await f.settle(b,20),'settled');
 assert.equal((await f.row(a)).state,'active');assert.equal(typeof await f.ask('b'),'object');
});

withFamily('staff settle one phone with the last of the data: the others go offline too',async f=>{
 const bundle=await f.buy(3),[a,b]=await f.online(['a','b']),c=await f.join('c');
 await f.packet(a,'interim',1n*GB);await f.packet(b,'interim',1n*GB);
 // Clean-up closed a without its Stop. Then a report of 4 GB arrives: a person has to look.
 await f.closedEarly(a);await f.packet(a,'interim',4n*GB);
 assert.deepEqual([(await f.row(a)).accounting_anomaly,cut(await f.row(b)),await f.used(bundle)],[true,false,2n*GB]);
 const settled=async bytes=>{await f.pool.query("UPDATE access_grants SET issued_at=issued_at-interval '10 minutes' WHERE id=$1",[a.grant.id]);await f.router(a);return f.settle(a,bytes);};
 assert.equal(await settled(4n*GB),'settled');assert.equal(await f.used(bundle),5n*GB);
 assert.deepEqual([cut(await f.row(b)),cut(await f.row(c))],[true,true],'online or just signing in');
 // What b uses until the router has ended it is stored and is nobody's debt.
 await f.packet(b,'stop',1200000000n);const row=await f.row(b);
 assert.deepEqual([row.accounting_anomaly,row.charged_bytes,await f.used(bundle),await f.held()],[false,String(GB),5n*GB,null]);
});
withFamily('staff settle one phone and data is left: nobody goes offline',async f=>{
 const bundle=await f.buy(3),[a,b]=await f.online(['a','b']);
 await f.packet(a,'interim',1n*GB);await f.closedEarly(a);await f.packet(a,'interim',4n*GB);
 await f.pool.query("UPDATE access_grants SET issued_at=issued_at-interval '10 minutes' WHERE id=$1",[a.grant.id]);await f.router(a);
 assert.equal(await f.settle(a,4n*GB),'settled');assert.equal(await f.used(bundle),4n*GB);assert.equal(cut(await f.row(b)),false);
});

for(const mode of ['on','off'])withFamily(`a report on a bundle that is empty already takes every phone offline, though nothing is charged (${mode})`,async f=>{
 const bundle=await f.buy(3),[a,b,c]=await f.online(['a','b','c']);
 // The release before charged them: it knows no shared sum, so each went on up to its own reservation.
 for(const phone of [a,b])await f.pool.query("UPDATE access_grants SET download_high=0,upload_high=$2,charged_bytes=$2,last_accounting_at=now() WHERE id=$1",[phone.grant.id,String(4n*GB)]);
 await f.pool.query('UPDATE purchase_entitlements SET consumed_bytes=consumed_bytes+$2 WHERE id=$1',[bundle,String(8n*GB)]);
 assert.equal(await f.used(bundle),5n*GB);assert.deepEqual((await Promise.all([a,b,c].map(f.row))).map(cut),[false,false,false]);
 await withSwitch(mode,()=>f.packet(b,'interim',4n*GB));
 const rows=await Promise.all([a,b,c].map(f.row));assert.deepEqual(rows.map(cut),[true,true,true]);
 assert.deepEqual([rows[1].charged_bytes,rows[1].accounting_anomaly,await f.used(bundle),await f.held()],[String(4n*GB),false,5n*GB,null]);
});

withFamily('a reversed payment: one hold, all phones offline, and the one with the hold is settled last',async f=>{
 const bundle=await f.buy(3),phones=await f.online(['a','b','c']),[first,...others]=phones;
 await f.pool.query('UPDATE purchase_entitlements SET revoked_at=now() WHERE id=$1',[bundle]);
 await f.pool.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'payment_reversal_active_access')",[f.id,first.grant.id]);
 await f.pool.query("UPDATE access_grants SET state='uncertain',disconnect_requested_at=now() WHERE entitlement_id=$1",[bundle]);
 for(const phone of phones)await f.packet(phone,'stop',20n);
 await f.router(first,true,{fenced:0});assert.equal(await f.settle(first,20),'another_session_unresolved');
 for(const phone of others)await f.router(phone,true,{fenced:0});
 assert.deepEqual((await Promise.all(others.map(f.row))).map(row=>row.state),['closed','closed'],'the others need nobody');
 await f.router(first,true,{fenced:0});assert.equal(await f.settle(first,20),'settled');assert.equal(await f.held(),null);
});

withFamily('an old one-phone bundle that contradicts itself does not take a family offline',async f=>{
 const mini=await f.buy(1),[before]=await f.online(['a']);await f.packet(before,'interim',5n*GB-2000n);await f.closedEarly(before);
 await f.pool.query("UPDATE purchase_entitlements SET activated_at=now()-interval '8 days' WHERE id=$1",[mini]);
 await f.buy(3);const phones=await f.online(['a','b','c']);
 await f.packet(before,'interim',5n*GB-1000n);
 assert.deepEqual([(await f.row(before)).accounting_anomaly,await f.held()],[true,null]);
 assert.deepEqual((await Promise.all(phones.map(f.row))).map(row=>row.state),['active','active','active']);
 await f.packet(phones[0],'stop',5n);assert.equal(typeof await f.ask('a'),'object');
});

withFamily('only a late Stop: it is charged, and the time began with the sign-in',async f=>{
 const bundle=await f.buy(3),a=await f.join('a');await f.closedEarly(a);await f.packet(a,'stop',700000000n);
 const row=(await f.pool.query('SELECT activated_at,consumed_bytes::text AS used FROM purchase_entitlements WHERE id=$1',[bundle])).rows[0];
 assert.equal(row.used,'700000000');assert.equal(row.activated_at.getTime(),a.grant.issued_at.getTime());
 assert.equal(typeof await f.ask('a'),'object','so the phone comes back by itself');
});

withFamily('after the switch went back, connections that were shared stay each on their own',async f=>{
 await f.buy(3);const [a]=await withSwitch('learn',()=>f.online(['a'])),[b]=await f.online(['b']);await f.closedEarly(a);
 await withSwitch('off',()=>f.packet(a,'stop',100n));
 assert.deepEqual([await f.held(),(await f.row(b)).state],[null,'active']);
 await withSwitch('off',async()=>{
  await f.packet(b,'stop',50n);assert.equal(typeof await f.ask('b'),'object','a single phone goes on as before');
  assert.equal(await answerOf(f.join('c')),'session_pending_or_active','and nobody else joins any more');
 });
});
withFamily('a take-over after the switch went back signs nobody in',async f=>{
 await f.buy(3);const [a]=await f.online(['a']);await f.packet(a,'stop',5n);
 await withSwitch('learn',async()=>assert.equal(await f.ask('a',{take:true}),'wait'));assert.equal(await f.open(),1);
});

withFamily('the same question again gets the same connection; no session and a hold keep everybody out',async f=>{
 await f.buy(2);const requestKey=randomUUID(),question={customerId:f.id,siteId:f.sites[0][0],nasId:f.sites[0][1],requestKey,sessionId:`s-${requestKey}`,tap:true,contractVersion:1,priorKeys:[],phoneKey:f.phone('a').phoneKey};
 const [one,two]=[await rejoin(f.pool,question,async()=>true),await rejoin(f.pool,question,async()=>true)];
 assert.ok(one.grant);assert.equal(one.grant.id,two.grant.id);assert.equal(await f.open(),1);
 assert.equal(await f.ask('b',{standing:async()=>({open:false})}),'none');
 await f.pool.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'payment_reversal_active_access')",[f.id,one.grant.id]);
 assert.equal(await f.ask('b',{tap:true}),'review');
});

test('a router restart beside reports and questions of a family never blocks anybody for ever',{skip:!url},async()=>{
 // PASOFI_TEST_ROUNDS=1000 repeats it as often as before a release.
 const rounds=Number(process.env.PASOFI_TEST_ROUNDS??30),sites=[[randomUUID(),randomUUID()],[randomUUID(),randomUUID()]],others=[],failures={};
 const note=(what,work)=>work.then(()=>{},error=>{const name=`${what}: ${error.code??error.message}`;failures[name]=(failures[name]??0)+1;});
 const one=await family(url,{sites,max:16});
 try{
  // Further customers at the same router, whom the notice concerns too.
  for(let index=0;index<12;index++){const other=await family(url,{sites,max:1});others.push(other);await other.buy(1);await other.join('x');}
  for(let round=0;round<rounds;round++){
   await one.buy(5);const phones=await one.online(['a','b','c','d','e'].map(name=>name+round));
   await Promise.all([note('notice',markNasRestart(one.pool,...sites[0])),note('notice',markNasRestart(one.pool,...sites[0])),
    ...[4,3,2,1].map(index=>note('report',one.packet(phones[index],'interim',index===4?5n*GB:1000n))),...['e','c','a'].map(name=>note('question',one.ask(name+round)))]);
   await one.pool.query("UPDATE access_grants SET state='closed',closed_at=now() WHERE customer_id=$1 AND state<>'closed'",[one.id]);
   await one.pool.query('UPDATE purchase_entitlements SET consumed_bytes=byte_limit WHERE customer_id=$1',[one.id]);
  }
  assert.deepEqual(failures,{});
 }finally{for(const f of [...others,one])await f.close();}
});

withFamily('the router\'s answer about one phone, also when repeated, does not change another',async f=>{
 await f.buy(2);const [a,b]=await f.online(['a','b']);await f.packet(a,'stop',10n);
 const now=new Date(),evidence={...a.event,observationId:randomUUID(),observedAt:now.toISOString(),credentialRevokedAt:now.toISOString(),absent:true};
 const first=await reconcileGrant(f.pool,evidence),again=await reconcileGrant(f.pool,evidence);
 assert.deepEqual([first.state,again.state,(await f.row(b)).state],['closed','closed','active']);
});
