import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {addressLimits,addressQuestion,addressTally,forgetOldPhones,knownPhonesMode,oneAtATime,phoneHasher,wifiAddress} from '../dist/known-phones.js';
import {issueRadiusCredential} from '../dist/credentials.js';
import {madeUpAddress,networkUrl,prepaidDb,site} from './known-phones-fixture.mjs';

const at=(name,work,{timeout=60000,...options}={})=>test(name,{skip:!networkUrl||!prepaidDb,timeout},async t=>{const s=await site(options);try{await work(s,t);}finally{await s.close();}});
const ends=/^PF:ends=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

test('only an address, alone or behind again- and start-, is a question',()=>{
 const address='02:00:00:00:01:B5';
 for(const [name,tap] of [[address,false],[address.toLowerCase(),false],['02-00-00-00-01-B5',false],[`again-${address}`,false],[`start-${address}`,true]])assert.deepEqual(addressQuestion(name),{address,tap});
 assert.deepEqual(addressQuestion(`take-${address}`),{address,tap:true,take:true});
 for(const name of ['',`T-${address}`,`again-again-${address}`,`START-${address}`,`take-start-${address}`,` ${address}`,`${address}0`,'02:00:00:00:01','020000000 1B5','a'.repeat(32),`start-${'a'.repeat(32)}`])assert.equal(addressQuestion(name),null);
 for(const raw of [null,undefined,7,[address],'0x0200'])assert.equal(wifiAddress(raw),null);
 for(const [value,mode] of [[undefined,'off'],['','off'],['off','off'],['learn','learn'],['on','on']])assert.equal(knownPhonesMode(value),mode);
 for(const wrong of ['true','ON','yes'])assert.throws(()=>knownPhonesMode(wrong),/invalid_known_phones_setting/);
 const one=phoneHasher('a'.repeat(32)),siteA=randomUUID(),siteB=randomUUID();
 assert.equal(one(siteA,address).length,32);assert.deepEqual(one(siteA,address),one(siteA.toUpperCase(),address));
 for(const other of [one(siteB,address),one(siteA,'02:00:00:00:01:B6'),phoneHasher('b'.repeat(32))(siteA,address)])assert.notDeepEqual(other,one(siteA,address));
});

at('a phone comes back by every form of question, and its address is kept nowhere',async s=>{
 const person=await s.customer(),phone=s.phone();
 assert.equal(await phone.back(),'PF:none','nobody knows this phone yet');
 const first=await phone.signIn(person);
 assert.match(first.reply.body['reply:Reply-Message'],ends,'an ordinary sign-in is told the end of the bundle too');
 assert.equal(await first.stop(100,200),204);
 let total=300;
 for(const word of ['','again-','start-']){
  const session=await phone.back(word);
  assert.match(session.reply.body['reply:Reply-Message'],ends);assert.equal(session.reply.body['reply:Mikrotik-Rate-Limit'],'5M/15M');
  assert.equal(session.reply.body['reply:Mikrotik-Total-Limit'],100000-total,'exactly the rest of the bundle');
  await session.packet('Interim-Update',10,20);assert.equal(await session.stop(15,25),204);total+=40;
 }
 assert.equal(await person.used(),total);assert.equal(await person.held(),null);assert.equal((await person.grants()).length,4);
 // The name must be the address that the router itself reports, and the word in front proves nothing.
 const other=madeUpAddress();
 for(const [address,user] of [[other,phone.address],[other,`start-${phone.address}`]]){
  const reply=await s.post('/radius/authorize',s.access(address,user,undefined,s.sessionNumber()));
  assert.deepEqual([reply.status,reply.body],[401,{error:'rejected'}]);
 }
 await s.flush();
 const stored=JSON.stringify([(await s.network.query('SELECT * FROM known_phones')).rows,(await s.network.query('SELECT * FROM radius_credentials')).rows.map(row=>({...row,phone_hash:row.phone_hash?.toString('hex')}))]);
 const ledger=JSON.stringify([await person.grants(),(await s.prepaid.query('SELECT * FROM grant_reconciliation_events')).rows]);
 for(const address of [phone.address,other])for(const form of [address,address.replaceAll(':',''),address.replaceAll(':','-')])for(const text of [stored,ledger,s.lines.join(),s.problems.join()]){
  assert.ok(!text.toUpperCase().includes(form));assert.ok(!text.includes(Buffer.from(form).toString('hex')));
 }
 assert.deepEqual(s.lines,[`network-radius: sign-ins by Wi-Fi address in the last minute, router ${s.nasId}: unknown phone 1, remembered 1, accepted 2, accepted after a tap 1, not from this address 2`]);
});

at('off and learn refuse without a reason; only on lets a phone back in',async s=>{
 const person=await s.customer(),phone=s.phone(),known=async()=>(await s.network.query('SELECT count(*)::int AS n FROM known_phones WHERE site_id=$1',[s.siteId])).rows[0].n;
 const first=await phone.signIn(person);assert.equal(await first.stop(1,1),204);await s.round();
 assert.equal(await known(),0);assert.equal((await s.network.query('SELECT count(*)::int AS n FROM radius_credentials WHERE phone_hash IS NOT NULL AND nas_id=$1',[s.nasId])).rows[0].n,0);
 assert.deepEqual((await phone.ask()).reply,{status:401,body:{error:'rejected'}});
 process.env.PASOFI_KNOWN_PHONES='learn';await s.listen();
 const second=await phone.signIn(person);assert.equal(await known(),1);assert.equal(await second.stop(1,1),204);
 for(const word of ['','again-','start-'])assert.deepEqual((await phone.ask(word)).reply,{status:401,body:{error:'rejected'}});
 process.env.PASOFI_KNOWN_PHONES='on';await s.listen();
 const third=await phone.back();assert.ok(third.reply);
 // The way back: the switch ends new sign-ins at once, and leaves the open one alone.
 process.env.PASOFI_KNOWN_PHONES='off';await s.listen();
 assert.equal(await third.packet('Interim-Update',5,5),204);
 assert.deepEqual((await phone.ask()).reply,{status:401,body:{error:'rejected'}});
 assert.equal(await third.stop(6,6),204);await s.round();
 assert.equal(await person.open(),0);assert.equal(await person.held(),null);assert.equal(await person.used(),16);
 process.env.PASOFI_KNOWN_PHONES='yes';await assert.rejects(s.listen(),/invalid_known_phones_setting/);
},{switchedTo:'off'});

at('the same packet again gets the same connection, also when the first answer was lost',async s=>{
 const person=await s.customer(),phone=s.phone();await (await phone.signIn(person)).stop(1,1);
 const first=await phone.ask();assert.equal(first.reply.status,200);
 for(let i=0;i<2;i++){const again=await phone.ask('',first.sessionId);assert.equal(again.reply.status,200);assert.deepEqual(again.reply.body['reply:Class'],first.reply.body['reply:Class']);}
 assert.equal((await person.grants()).length,2);assert.equal(await person.open(),1);
 const rows=()=>s.network.query('SELECT count(*)::int AS n FROM radius_credentials WHERE by_address AND nas_id=$1',[s.nasId]).then(result=>result.rows[0].n);
 assert.equal(await rows(),1);
 const session=await s.online(first.reply,first);
 // Behind the Start the full allowance must not be handed out a second time.
 assert.equal((await phone.ask('',first.sessionId)).reply.body['reply:Reply-Message'],'PF:wait');
 assert.equal(await session.packet('Interim-Update',50,50),204);
 // That refusal did not cost the open connection its record: clean-up still knows it.
 await s.wait(200);session.leave();await s.round();assert.equal((await person.grants())[1].credential_fenced_at!==null,true);
 assert.equal(await person.held(),null);assert.equal(await person.used(),102);
});

at('two questions of one phone at the same moment open one connection',async s=>{
 const person=await s.customer(),phone=s.phone();await (await phone.signIn(person)).stop(1,1);
 // As many as the listener has database connections, and more.
 const asked=await Promise.all(Array.from({length:8},()=>phone.ask())),accepted=asked.filter(one=>one.reply.status===200);
 assert.equal(accepted.length,1);
 assert.deepEqual([...new Set(asked.filter(one=>one.reply.status!==200).map(one=>one.reply.body['reply:Reply-Message']))],['PF:wait']);
 assert.equal(await person.open(),1);
 const session=await s.online(accepted[0].reply,accepted[0]);assert.equal(await session.packet('Interim-Update',5,5),204);
 assert.equal(await person.held(),null);assert.equal(await person.used(),12);
});

at('a phone has one customer and a customer one phone: the latest',async s=>{
 const anna=await s.customer(),ben=await s.customer(),phone=s.phone(),second=s.phone();
 await (await phone.signIn(anna)).stop(1,1);await s.round();
 await (await phone.signIn(ben)).stop(2,2);
 const back=await phone.back();assert.ok(back.reply);assert.equal(await ben.open(),1);assert.equal(await anna.open(),0);
 await back.stop(3,3);await s.round();
 await (await second.signIn(ben)).stop(4,4);
 assert.equal(await phone.back(),'PF:none','the bundle went to the other phone');
 assert.ok((await second.back()).reply);
 assert.equal(await ben.used(),18);assert.equal(await anna.used(),2);
});

// Site by site is how this is switched on, so one site may know a phone while the other remembers none.
at('a site that is off remembers nobody, but ends what another site knew about the old phone',async s=>{
 const two=await site({switchedTo:'off'}),held=await s.network.connect();
 try{
  const there=person=>({...person,credential:()=>issueRadiusCredential(two.network,{customerId:person.id,nasId:two.nasId,requestKey:randomUUID()},{version:1,key:randomBytes(32)})});
  const phones=async person=>(await s.network.query('SELECT site_id FROM known_phones WHERE customer_id=$1',[person.id])).rows.map(row=>row.site_id);
  const until=async(done,what)=>{for(const end=Date.now()+5000;!await done();){assert.ok(Date.now()<end,what);await new Promise(resolve=>setTimeout(resolve,20));}};
  // Signed in here and gone again, with the phone remembered and the connection settled.
  const was=async(phone,who)=>{await (await phone.signIn(who)).stop(1,1);await until(async()=>(await phones(who)).includes(s.siteId),'not remembered');await s.round();};
  const person=await s.customer(),old=s.phone(),other=await s.customer(),bystander=s.phone();
  await was(old,person);await was(bystander,other);
  const session=await two.phone().signIn(there(person));
  await until(async()=>!(await phones(person)).length,'the old phone is still known');
  assert.equal(await session.stop(2,2),204);await two.round();
  assert.equal(await old.back(),'PF:none');assert.deepEqual(await phones(other),[s.siteId]);assert.ok((await bystander.back()).reply);
  assert.equal((await s.network.query('SELECT 1 FROM radius_credentials WHERE nas_id=$1 AND phone_hash IS NOT NULL',[two.nasId])).rowCount,0);
  // The same phone here again, and it is known again.
  await was(old,person);assert.ok((await old.back()).reply);

  // A table that answers late delays nobody. There are more sign-ins than the listener has connections.
  const waiting=[];for(let i=0;i<5;i++){const one=await s.customer();await was(s.phone(),one);waiting.push(one);}
  await held.query('BEGIN');await held.query('SELECT 1 FROM known_phones WHERE customer_id=ANY($1::uuid[]) FOR UPDATE',[waiting.map(one=>one.id)]);
  for(const one of waiting){
   let timer;const late=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('the sign-in waited')),5000);});
   assert.ok((await Promise.race([two.phone().signIn(there(one)),late]).finally(()=>clearTimeout(timer))).reply);
  }
  for(const one of waiting)assert.deepEqual(await phones(one),[s.siteId]);
  await held.query('COMMIT');
  await until(async()=>!(await Promise.all(waiting.map(phones))).flat().length,'the old phones are still known');
  await two.flush();assert.deepEqual(two.lines,[],'nothing to report');

  // Nor does a failure fail one. It shows in the log, without a name.
  await two.listen({pool:new Proxy(two.network,{get:(pool,key)=>key==='query'?(text,values)=>/known_phones/.test(text)?Promise.reject(Error('no such table')):pool.query(text,values):Reflect.get(pool,key,pool)})});
  const last=await s.customer();assert.ok((await two.phone().signIn(there(last))).reply);
  await two.flush();assert.deepEqual(two.lines,[`network-radius: sign-ins by Wi-Fi address in the last minute, router ${two.nasId}: not forgotten 1`]);
 }finally{await held.query('ROLLBACK').catch(()=>{});held.release();await two.close();}
});

at('Disconnect on the router page stays, and a tap ends it',async s=>{
 const person=await s.customer(),phone=s.phone();
 await (await phone.signIn(person)).stop(1,1,'User-Request');
 assert.equal(await phone.back(),'PF:paused');assert.equal(await phone.back('again-'),'PF:paused');
 const again=await phone.back('start-');assert.ok(again.reply);
 // The router ended this one for another reason.
 await again.stop(1,1,'Admin-Reset');assert.ok((await phone.back()).reply);
});

at('every reason of the ledger reaches the router, and nothing else does',async s=>{
 const person=await s.customer(1000),phone=s.phone();
 const first=await phone.signIn(person);
 assert.equal(await phone.back(),'PF:wait');
 assert.equal(await first.stop(500,500),204);assert.equal(await phone.back(),'PF:used-up');
 await person.buy();assert.equal(await phone.back(),'PF:next');
 s.identity.open=false;assert.equal(await phone.back('start-'),'PF:none');
 s.identity.up=false;assert.equal(await phone.back('start-'),'PF:wait');assert.equal(await person.open(),0);
 s.identity.up=s.identity.open=true;
 await s.prepaid.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'counter_review')",[person.id,(await person.grants())[0].id]);
 assert.equal(await phone.back('start-'),'PF:review');
 await s.prepaid.query('DELETE FROM network_account_holds WHERE customer_id=$1',[person.id]);
 process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED='false';assert.deepEqual((await phone.ask('start-')).reply,{status:401,body:{error:'rejected'}});
 process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED='true';
 // No refusal leaves a record behind that counts as an earlier sign-in of the phone.
 assert.equal((await s.network.query('SELECT count(*)::int AS n FROM radius_credentials WHERE by_address AND nas_id=$1 AND (phone_hash IS NOT NULL OR revoked_at IS NULL)',[s.nasId])).rows[0].n,0);
 // Its many questions must not use up the sign-ins of the person holding it.
 for(let i=0;i<12;i++)await phone.ask();
 await person.credential();
 // An unreachable ledger, one that answers nonsense, and one from before this question.
 let status=503,body='{"error":"unavailable"}';const ledger=createServer((_request,reply)=>{reply.writeHead(status,{'content-type':'application/json'}).end(body);});
 await new Promise(resolve=>ledger.listen(0,'127.0.0.1',resolve));
 try{
  await s.listen({prepaidUrl:`http://127.0.0.1:${ledger.address().port}`});
  assert.equal(await phone.back(),'PF:wait');
  status=404;body='{"error":"not_found"}';assert.deepEqual((await phone.ask()).reply,{status:401,body:{error:'rejected'}});
  status=409;for(body of ['{"error":"refused","reason":"PF:ends"}','{"error":"refused"}','{"error":"other","reason":"next"}','nonsense'])assert.deepEqual((await phone.ask()).reply,{status:401,body:{error:'rejected'}});
  status=200;body='{}';assert.equal(await phone.back(),'PF:wait');
 }finally{ledger.closeAllConnections();await new Promise(resolve=>ledger.close(resolve));}
 await s.flush();assert.match(s.lines.at(-1),/unavailable 2, not supported by the ledger 1, refused 4$/);
});

at('a router has 1,500 questions a minute, and beyond that a known phone asks again; one phone is let in ten times',async(s,t)=>{
 const person=await s.customer(),phone=s.phone();await (await phone.signIn(person)).stop(1,1);
 for(let i=0;i<70;i++)assert.equal(await s.phone().back(),'PF:none');
 // An ordinary sign-in is not limited, and other phones have the rest of the minute.
 const others=Array.from({length:20},()=>s.phone()),next=others[0];for(const other of others)await other.signIn(await s.customer());
 // Sixteen hundred real questions can take a busy computer more than a minute, so the minute waits for them.
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 for(let i=0;i<10;i++)await (await phone.back()).stop(1,1);
 for(let i=0;i<10;i++)assert.equal(await phone.back(),'PF:wait');
 for(let i=0;i<296;i++)for(const answer of await Promise.all(others.slice(i%4*5,i%4*5+5).map(other=>other.back())))assert.equal(answer,'PF:wait');
 // The 1,501st question. The ledger would now say "none", so it was not asked.
 s.identity.open=false;
 for(const word of ['','again-','start-'])assert.equal(await next.back(word),'PF:wait');
 assert.equal(await s.phone().back(),'PF:none','a phone nobody knows is still told so');
 s.identity.open=true;t.mock.timers.reset();
 await s.round();assert.ok(await phone.signIn(person),'an ordinary sign-in is not limited either');
 await s.flush();
 // There is one line for every minute that this took.
 const counted=what=>s.lines.reduce((sum,line)=>sum+Number(new RegExp(`[:,] ${what} (\\d+)`).exec(line)?.[1]??0),0);
 assert.deepEqual(['unknown phone','accepted','too many','wait'].map(counted),[71,10,13,1480]);
},{timeout:240000});

at('a phone that was let in ten times is told to wait, never that it has no bundle',async s=>{
 const person=await s.customer(),phone=s.phone();await (await phone.signIn(person)).stop(1,1);
 for(let i=0;i<10;i++)await (await phone.back()).stop(1,1);
 // A refusal without a reason would read as "no bundle", and the page would say: wait for
 // tomorrow or buy. The ledger would now say "none", so it was not asked either.
 s.identity.open=false;
 for(const word of ['','again-','start-'])assert.equal(await phone.back(word),'PF:wait',`after "${word}"`);
 s.identity.open=true;
 assert.equal((await person.grants()).length,11,'nothing was opened for them');
 assert.ok(await phone.signIn(person),'an ordinary sign-in is not limited');
 await s.flush();assert.match(s.lines.at(-1),/accepted 10, too many 3$/);
});

at('while the ledger is away a known phone is told to wait, and it is back as soon as the ledger is',async s=>{
 const person=await s.customer(),phone=s.phone();await (await phone.signIn(person)).stop(1,1);
 const kept=()=>s.network.query('SELECT count(*)::int AS n FROM radius_credentials WHERE by_address AND nas_id=$1 AND phone_hash IS NOT NULL AND revoked_at IS NULL',[s.nasId]).then(result=>result.rows[0].n);
 // Nobody listens there, as while prepaid-access is being replaced.
 await s.listen({prepaidUrl:'http://127.0.0.1:1'});
 for(const [asked,word] of ['','again-','start-'].entries()){
  assert.deepEqual((await phone.ask(word)).reply,{status:401,body:{error:'rejected','reply:Reply-Message':'PF:wait'}});
  assert.equal(await kept(),asked+1,'an answer may have been lost, so the record stays');
 }
 // Nobody waits for a bundle that does not exist, and a sign-in with a password is no question by address.
 assert.equal(await s.phone().back(),'PF:none');
 const details=await person.credential();
 assert.deepEqual(await s.post('/radius/authorize',s.access(phone.address,details.username,details.password,s.sessionNumber())),{status:503,body:{error:'unavailable'}});
 await s.flush();assert.match(s.lines.at(-1),/unavailable 3, unknown phone 1$/);
 await s.listen();assert.ok((await phone.back()).reply);
 assert.equal((await person.grants()).length,2);assert.equal(await person.open(),1);assert.equal(await person.held(),null);
});

at('after a power cut twenty waiting phones are all back within a minute',async s=>{
 const people=[];
 for(let i=0;i<20;i++){const person=await s.customer(),phone=s.phone(),session=await phone.signIn(person);await session.packet('Interim-Update',100,100);people.push({person,phone,session});}
 await s.wait(90);for(const one of people){one.session.leave();one.session=null;}assert.equal(await s.restart(),204);
 // The router asks about each phone when it joins. Its page then asks every eight seconds,
 // and gives up after nine questions or any answer but "wait".
 for(const {phone} of people)assert.equal(await phone.back(),'PF:wait');
 let asked=0;
 for(;asked<9&&people.some(one=>!one.session);asked++){
  for(const one of people)if(!one.session){const answer=await one.phone.back('again-');if(answer.reply)one.session=answer;else assert.equal(answer,'PF:wait');}
  await s.round();await s.wait(8);
 }
 assert.ok(asked<=6&&people.every(one=>one.session),`all back after ${asked} questions`);
 for(const {person,session} of people){assert.equal(await session.stop(1,1),204);assert.equal(await person.used(),202);assert.equal(await person.held(),null);}
});

// The phone stays online while it asks, for example with a second IP number, and is
// refused. Then the line is away for a while, so that its accounting looks quiet.
at('a refused question never lets clean-up settle a connection before its Stop has arrived',async s=>{
 for(const by of ['page','address'])for(const ending of ['the customer disconnects on the website','the phone leaves']){
  const person=await s.customer(50_000_000),phone=s.phone();let live=await phone.signIn(person),earlier=0;
  if(by==='address'){await live.stop(1,1);live=await phone.back();earlier=2;}
  await live.packet('Interim-Update',1000,1000);
  assert.equal(await phone.back(),'PF:wait');
  await s.wait(190);
  if(ending==='the phone leaves')live.leave();
  else await s.prepaid.query("UPDATE access_grants SET state='uncertain',disconnect_requested_at=now(),customer_ended_at=now() WHERE customer_id=$1 AND state<>'closed'",[person.id]);
  await s.round();assert.ok(!s.router.active.includes(live.row));
  // The router's own Stop, a moment after clean-up has asked.
  assert.equal(await live.packet('Stop',90000,90000),204);await s.round();
  const now=[await person.held(),await person.open(),await person.used()];
  assert.deepEqual(now,[null,0,180000+earlier],`${by}: ${ending}`);
  assert.ok((await phone.back('start-')).reply);
 }
 assert.deepEqual(s.problems,[]);
});

// Website and router wait for the same moment after a dropout. The website had fetched its
// details when the phone came back by address; the router ends that connection for them.
at('a website sign-in right after the phone came back by address goes on',async s=>{
 const person=await s.customer(),phone=s.phone();await (await phone.signIn(person)).stop(1,1);await s.round();
 const details=await person.credential(),back=await phone.back();assert.ok(back.reply);await back.packet('Interim-Update',50,50);
 const page=async(address=phone.address)=>{const asked={address,user:details.username,sessionId:s.sessionNumber()};return {...asked,reply:await s.post('/radius/authorize',s.access(address,details.username,details.password,asked.sessionId))};};
 assert.deepEqual((await page()).reply,{status:401,body:{error:'rejected'}},'nothing has ended yet');
 assert.equal(await back.stop(60,60,'User-Request'),204);
 assert.equal((await page(madeUpAddress())).reply.status,401,'on another phone clean-up decides, as before');
 const asked=await page();assert.equal(asked.reply.status,200);assert.equal(asked.reply.body['reply:Mikrotik-Total-Limit'],100000-122);
 const session=await s.online(asked.reply,asked);
 // Clean-up finds nothing left to do, and the pause of that Disconnect is over.
 await s.round();assert.ok(s.router.active.includes(session.row));assert.equal(await person.open(),1);
 assert.equal(await session.stop(5,5),204);assert.ok((await phone.back()).reply);
 assert.equal(await person.used(),132);assert.equal(await person.held(),null);assert.deepEqual(s.problems,[]);
});

at('after a power cut the phone is back by itself, and a late Accounting-On cuts nobody off',async s=>{
 const person=await s.customer(),phone=s.phone(),first=await phone.signIn(person);
 await first.packet('Interim-Update',100,100);
 // The router loses its power: no Stop, an empty list, and after the start one Accounting-On after the other.
 await s.wait(70);first.leave();
 assert.equal(await s.restart(),204);assert.equal(await phone.back(),'PF:wait');
 let rounds=0;while(await person.open()&&rounds<10){rounds++;await s.round();await s.wait(10);}
 assert.equal(rounds,3,'10 seconds apart');
 const second=await phone.back('again-',{start:false});assert.ok(second.reply);
 // The packet is repeated just before and just after the Start of the new session.
 assert.equal(await s.restart(),204);assert.equal(await second.packet('Start'),204);assert.equal(await s.restart(),204);
 for(let i=0;i<3;i++){await s.wait(20);await s.round();}
 assert.deepEqual(s.router.active,[second.row],'the new session was never ended');
 assert.equal((await person.grants())[1].state,'active');
 assert.equal(await second.packet('Interim-Update',50,50),204);assert.equal(await second.stop(60,60),204);
 assert.ok((await phone.back()).reply);
 assert.equal(await person.used(),320);assert.equal(await person.held(),null);assert.deepEqual(s.problems,[]);
});

at('a late Accounting-On leaves fresh sign-in details alone and ends old ones',async s=>{
 const person=await s.customer(),phone=s.phone(),details=await person.credential();
 const live=()=>s.network.query('SELECT revoked_at FROM radius_credentials WHERE username=$1',[details.username]).then(result=>result.rows[0].revoked_at===null);
 assert.equal(await s.restart(),204);assert.equal(await live(),true);
 const sessionId=s.sessionNumber();assert.equal((await s.post('/radius/authorize',s.access(phone.address,details.username,details.password,sessionId))).status,200);
 await s.wait(125);assert.equal(await s.restart(),204);assert.equal(await live(),false);
});

at('clean-up during the change from the old to the new session of one phone never holds the account',async s=>{
 const person=await s.customer(),phone=s.phone();await (await phone.signIn(person)).stop(1,1);
 // Old session by address; its end is asked for, so that clean-up works on it.
 const change=async(moment,work)=>{
  const old=await phone.back();assert.ok(old.reply);await old.packet('Interim-Update',10,10);
  await s.prepaid.query("UPDATE access_grants SET disconnect_requested_at=now() WHERE customer_id=$1 AND state<>'closed'",[person.id]);
  let fresh,times=0;
  s.router[moment]=async()=>{if(++times===work.at){s.router[moment]=async()=>{};await old.stop(20,20);fresh=await phone.back('start-');assert.ok(fresh.reply);}};
  await s.round();s.router[moment]=async()=>{};
  assert.ok(fresh,'the change happened during the round');
  assert.ok(s.router.active.includes(fresh.row),'the new session is still there');
  const grants=await person.grants();
  assert.equal(grants.at(-2).state,'closed');assert.equal(grants.at(-1).state,'active');assert.equal(grants.at(-1).accounting_anomaly,false);
  assert.equal(await person.held(),null);
  await s.round();assert.equal(await person.held(),null);
  await fresh.packet('Interim-Update',5,5);await fresh.stop(6,6);
 };
 await change('before',{at:1});// The router already shows the new session when it reads its list.
 await change('after',{at:1});// It read the old one, and its answer is late.
 await change('before',{at:2});// Between the removal and the second look.
 assert.equal(await person.used(),2+3*(40+12));assert.deepEqual(s.problems,[]);
});

at('a slow answer about a session that was closed properly meanwhile is no contradiction',async s=>{
 // The same change for a page sign-in, whose session has a name of its own.
 const person=await s.customer(),phone=s.phone(),first=await phone.signIn(person);
 await s.prepaid.query('UPDATE access_grants SET disconnect_requested_at=now() WHERE customer_id=$1',[person.id]);
 let times=0,fresh;
 s.router.before=async()=>{if(++times===2)s.router.active.push(first.row);};// The removal did not work the first time.
 s.router.after=async()=>{if(times===2){s.router.after=async()=>{};await first.stop(7,7);fresh=await phone.back('start-');assert.ok(fresh.reply);}};
 await s.round();
 assert.ok(fresh);assert.equal(await person.held(),null);assert.equal((await person.grants())[1].state,'active');assert.deepEqual(s.problems,[]);
});

at('a phone that is online twice keeps its first connection; clean-up sees it by its address',async s=>{
 const person=await s.customer(),phone=s.phone();await (await phone.signIn(person)).stop(1,1);
 const first=await phone.back();await first.packet('Interim-Update',10,10);
 await s.wait(61);assert.equal(await phone.back(),'PF:wait','a second address of its own, or a copied one');
 // Other people, a free session of this phone, and somebody whose name only looks like it.
 for(let i=0;i<60;i++){const address=madeUpAddress();s.router.active.push({'.id':`*B${i}`,user:i%2?address:`T-${address}`,'mac-address':address});}
 s.router.active.push({'.id':'*C1',user:`T-${phone.address}`,'mac-address':phone.address},{'.id':'*C2',user:phone.address,'mac-address':madeUpAddress()},{'.id':'*C3',user:'x'.repeat(32),'mac-address':phone.address});
 const before=s.router.active.length;
 await s.round();
 assert.equal(s.router.active.length,before,'nobody is cut off');assert.equal((await person.grants())[1].state,'active');
 assert.equal((await s.network.query('SELECT result FROM router_reconciliation_status WHERE grant_id=$1',[(await person.grants())[1].id])).rows[0].result,'present');
 // A requested end removes this phone's session by address, and only that.
 await s.prepaid.query("UPDATE access_grants SET disconnect_requested_at=now() WHERE customer_id=$1 AND state='active'",[person.id]);
 await s.round();
 assert.equal(s.router.active.length,before-1);assert.ok(!s.router.active.includes(first.row));
 assert.equal(await first.packet('Stop',12,12),204);await s.round();
 assert.equal(await person.open(),0);assert.equal(await person.held(),null);assert.equal(await person.used(),26);
});

at('phones are forgotten after 30 days without a connection',async s=>{
 const person=await s.customer(),phone=s.phone();await (await phone.signIn(person)).stop(1,1);await s.round();
 const count=sql=>s.network.query(`SELECT count(*)::int AS n FROM ${sql}`,[s.nasId]).then(result=>result.rows[0].n);
 const phones='known_phones k JOIN radius_nas n ON n.site_id=k.site_id WHERE n.id=$1',hashes='radius_credentials WHERE nas_id=$1 AND phone_hash IS NOT NULL';
 await s.network.query("UPDATE known_phones SET connected_at=now()-interval '29 days' WHERE site_id=$1",[s.siteId]);
 await forgetOldPhones(s.network);assert.equal(await count(phones),1);
 const back=await phone.back();assert.ok(back.reply);await back.stop(1,1);
 assert.equal((await s.network.query("SELECT connected_at>now()-interval '1 minute' AS fresh FROM known_phones WHERE site_id=$1",[s.siteId])).rows[0].fresh,true,'coming back counts as a connection');
 await s.network.query("UPDATE known_phones SET connected_at=now()-interval '31 days' WHERE site_id=$1",[s.siteId]);
 await s.network.query("UPDATE radius_credentials SET created_at=now()-interval '31 days' WHERE nas_id=$1",[s.nasId]);
 assert.equal(await phone.back(),'PF:none','not even before the hourly deletion');
 await forgetOldPhones(s.network);assert.equal(await count(phones),0);assert.equal(await count(hashes),0);
});

test('the limits count per router and per phone and pass with time',t=>{
 t.mock.timers.enable({apis:['Date'],now:1000000});const limits=addressLimits();
 for(let i=0;i<1500;i++)assert.equal(limits.question('r1'),true);
 assert.equal(limits.question('r1'),false);assert.equal(limits.question('r2'),true);
 t.mock.timers.tick(60001);assert.equal(limits.question('r1'),true);
 for(let i=0;i<10;i++){assert.equal(limits.mayAccept('p1'),true);limits.accepted('p1');}
 assert.equal(limits.mayAccept('p1'),false);assert.equal(limits.mayAccept('p2'),true);
 t.mock.timers.tick(599999);assert.equal(limits.mayAccept('p1'),false);t.mock.timers.tick(2);assert.equal(limits.mayAccept('p1'),true);
});
test('one phone at a time, each phone by itself, and a failure does not block the next',async()=>{
 const run=oneAtATime(),order=[],step=(key,name,ms,fail)=>run(key,async()=>{order.push(`${name}+`);await new Promise(resolve=>setTimeout(resolve,ms));order.push(`${name}-`);if(fail)throw Error(name);return name;});
 const results=await Promise.allSettled([step('a','a1',30,true),step('a','a2',1),step('b','b1',1)]);
 assert.deepEqual(results.map(result=>result.status),['rejected','fulfilled','fulfilled']);
 assert.ok(order.indexOf('a1-')<order.indexOf('a2+'));assert.ok(order.indexOf('b1-')<order.indexOf('a1-'));
});
test('the log line counts outcomes per router once a minute and is silent otherwise',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const lines=[],tally=addressTally(line=>lines.push(line));
 t.mock.timers.tick(120000);assert.deepEqual(lines,[]);
 tally.add('r1','accepted');tally.add('r1','wait');tally.add('r1','accepted');tally.add('r2','unknown phone');
 t.mock.timers.tick(60000);
 assert.deepEqual(lines,['network-radius: sign-ins by Wi-Fi address in the last minute, router r1: accepted 2, wait 1','network-radius: sign-ins by Wi-Fi address in the last minute, router r2: unknown phone 1']);
 t.mock.timers.tick(600000);assert.equal(lines.length,2);
});
