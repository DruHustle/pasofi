import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile,execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes,randomUUID} from 'node:crypto';
import {renderClients} from '../../../infra/radius-production/prepare.mjs';
import {networkUrl,prepaidDb,site} from './known-phones-fixture.mjs';
import {standInLedger} from './stand-in-ledger.mjs';

// The pinned FreeRADIUS with the production rules in front of this service and
// the real ledger. Not part of the normal tests: it needs Docker Desktop, where a
// container can call a loopback listener. Run it with `node --test
// test/freeradius-lab.mjs`, the two database variables of the integration tests
// and PASOFI_TEST_FREERADIUS_PORT, a free port for that listener.
const port=Number(process.env.PASOFI_TEST_FREERADIUS_PORT),production=fileURLToPath(new URL('../../../infra/radius-production/',import.meta.url));
const image=readFileSync(production+'compose.yaml','utf8').match(/freeradius\/freeradius-server:\S+/)[0];

const at=(name,work,ledger)=>test(name,{timeout:120000},async()=>{
 assert.ok(port&&networkUrl&&prepaidDb,'The port and both databases are required');
 const s=await site({ledger}),name=`pasofi-known-phones-radius-${port}`,dir=mkdtempSync(join(tmpdir(),'pasofi-known-phones-radius-')),secret=randomBytes(32).toString('hex'),seen=[];
 let started=false;
 try{
  const service=await s.listen({port,seen});
  const nas={nasId:s.nasId,siteId:s.siteId,clientName:s.clientName,siteName:'Made-up site',routerTunnelIp:'10.77.254.2',loginUrl:'https://login.example.com/login'};
  const files={'clients.conf':renderClients({serverTunnelIp:'10.77.254.1',nases:[nas]},{[s.clientName]:secret}).replace('10.77.254.2/32','127.0.0.1/32'),
   'rest.conf':readFileSync(production+'rest.conf','utf8').replaceAll('radius-api:3443',`radius-api:${port}`),radius_bind_ip:'10.77.254.1\n',
   radius_ca:s.certificates['ca.crt'],radius_client_cert:s.certificates['radius.crt'],radius_client_key:s.certificates['radius.key']};
  mkdirSync(join(dir,'m'));mkdirSync(join(dir,'packets'));for(const [file,content]of Object.entries(files))writeFileSync(join(dir,'m',file),content,{mode:0o644});
  const mount=(from,to)=>['--mount',`type=bind,source=${from},target=${to},readonly`];
  execFileSync('docker',['run','--rm','--detach','--pull','never','--name',name,'--add-host','radius-api:host-gateway','--env','PAMOFI_RADIUS_QUALIFIED=true','--env','PAMOFI_RADIUS_TUNNEL_IP=10.77.254.1',
   ...mount(join(dir,'packets'),'/packets'),...mount(production+'entrypoint.sh','/opt/pamofi-radius/entrypoint.sh'),...mount(production+'default.conf','/opt/etc/raddb/sites-enabled/default'),
   ...mount(join(dir,'m/rest.conf'),'/opt/etc/raddb/mods-enabled/rest'),...mount(join(dir,'m/clients.conf'),'/opt/etc/raddb/clients.conf'),
   ...['radius_bind_ip','radius_ca','radius_client_cert','radius_client_key'].flatMap(file=>mount(join(dir,'m',file),`/run/secrets/${file}`)),
   '--entrypoint','/bin/sh',image,'/opt/pamofi-radius/entrypoint.sh'],{stdio:'ignore'});started=true;
  for(let i=0;i<60&&!execFileSync('docker',['logs',name],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).includes('Ready to process requests');i++)await new Promise(resolve=>setTimeout(resolve,500));
  // From a file: docker exec can cut off the output once its input has ended.
  let sent=0;
  const radclient=(kind,packets,...options)=>new Promise(resolve=>{
   const file=`${++sent}.txt`;writeFileSync(join(dir,'packets',file),packets.map(lines=>lines.join('\n')).join('\n\n')+'\n');
   execFile('docker',['exec',name,'/opt/bin/radclient','-r','1','-t','5','-f',`/packets/${file}`,...options,`127.0.0.1:${kind==='auth'?1812:1813}`,kind,secret],{encoding:'utf8'},(_error,out,error)=>resolve(out+error));
  });
  const radius=async(kind,lines)=>{const answer=await radclient(kind,[lines],'-x');return answer.slice(Math.max(0,answer.indexOf('Received')));};
  const unsigned='Message-Authenticator = 0x00000000000000000000000000000000';// radclient computes it
  // What RouterOS sends for a phone: its address as the name, a CHAP pair of raw octets, no password.
  const octets=(n,first)=>'0x'+Buffer.concat([Buffer.from(first),randomBytes(n-first.length)]).toString('hex');
  const question=(phone,word='',session=s.sessionNumber())=>[`User-Name = "${word}${phone.address}"`,`CHAP-Challenge = ${octets(16,[0xff,0x22,0x5c,0x00,0x80])}`,`CHAP-Password = ${octets(17,[0x01,0x0a,0x22,0x5c,0xc3,0x28])}`,
   `Calling-Station-Id = "${phone.address}"`,`Acct-Session-Id = "${session}"`,'NAS-Port-Type = Wireless-802.11',unsigned];
  const ask=(...one)=>radius('auth',question(...one));
  await work({s,service,name,seen,radclient,radius,unsigned,octets,question,ask,log:()=>execFileSync('docker',['logs',name],{encoding:'utf8',stdio:['ignore','pipe','pipe']})});
 }finally{
  if(started)execFileSync('docker',['stop','--time','3',name],{stdio:'ignore'});
  rmSync(dir,{recursive:true,force:true});await s.close();
 }
});
const signed=answer=>assert.match(answer,/Message-Authenticator = 0x[0-9a-f]{32}/,'the router requires a signed answer');

at('production RADIUS rules: sign-ins by address, raw octets, reasons and the signed answer',async({s,service,seen,radclient,radius,unsigned,octets,question,ask,log:printed})=>{
 const person=await s.customer(1000),phone=s.phone();
 let answer=await ask(phone);assert.match(answer,/Received Access-Reject/);assert.match(answer,/Reply-Message = "PF:none"/);signed(answer);
 const first=await phone.signIn(person);assert.equal(await first.stop(100,100),204);

 const session=s.sessionNumber();answer=await ask(phone,'',session);
 assert.match(answer,/Received Access-Accept/);signed(answer);
 assert.match(answer,/Reply-Message = "PF:ends=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ"/);
 assert.match(answer,/Mikrotik-Total-Limit = 800\b/);assert.match(answer,/Mikrotik-Rate-Limit = "5M\/15M"/);assert.match(answer,/Session-Timeout = \d+/);
 const correlation=answer.match(/Class = (0x[0-9a-f]+)/)[1];
 assert.equal((await ask(phone,'',session)).match(/Class = (0x[0-9a-f]+)/)[1],correlation,'the repeated question');
 const accounting=(status,upload,download,...more)=>radius('acct',[`Acct-Status-Type = ${status}`,`Acct-Session-Id = "${session}"`,`Class = ${correlation}`,`Calling-Station-Id = "${phone.address}"`,`User-Name = "${phone.address}"`,`Acct-Input-Octets = ${upload}`,`Acct-Output-Octets = ${download}`,'Acct-Input-Gigawords = 0','Acct-Output-Gigawords = 0',unsigned,...more]);
 assert.match(await accounting('Start',0,0),/Received Accounting-Response/);
 assert.match(await ask(phone),/Received Access-Reject[\s\S]*Reply-Message = "PF:wait"/);
 assert.match(await accounting('Stop',200,200,'Acct-Terminate-Cause = User-Request'),/Received Accounting-Response/);
 assert.match(await ask(phone,'again-'),/Received Access-Reject[\s\S]*Reply-Message = "PF:paused"/);
 answer=await ask(phone,'start-');assert.match(answer,/Received Access-Accept/);assert.match(answer,/Mikrotik-Total-Limit = 400\b/);
 assert.equal(await person.used(),600);assert.equal(await person.held(),null);
 // A page sign-in with a password still passes, and a CHAP one is still refused.
 const other=await s.customer(),details=await other.credential(),page=s.phone();
 const signIn=password=>radius('auth',[`User-Name = "${details.username}"`,password,`Calling-Station-Id = "${page.address}"`,`Acct-Session-Id = "${s.sessionNumber()}"`,unsigned]);
 answer=await signIn(`CHAP-Password = ${octets(17,[0x01,0x00])}`);assert.match(answer,/Received Access-Reject/);assert.doesNotMatch(answer,/Reply-Message/);
 assert.match(await signIn(`User-Password = "${details.password}"`),/Received Access-Accept[\s\S]*Reply-Message = "PF:ends=/);
 assert.match(await radius('acct',['Acct-Status-Type = Accounting-On',unsigned]),/Received Accounting-Response/);

 // After a power cut the router asks about everybody at once, and repeats a question
 // without an answer like this: three times, three seconds apart.
 for(const many of [1,20,40]){
  const phones=[];for(let i=0;i<many;i++){const one=s.phone();assert.equal(await (await one.signIn(await s.customer())).stop(1,1),204);phones.push(one);}
  const started=Date.now(),summary=await radclient('auth',phones.map(one=>question(one)),'-s','-p',String(many),'-r','3','-t','3');
  const accepted=Number(summary.match(/Accepted\s*:\s*(\d+)/)?.[1]);
  console.log(`${many} phones at once: ${accepted} accepted in ${Date.now()-started} ms`);
  assert.equal(accepted,many,summary);
 }
 // While the service is being replaced, the question of the first page gets words that are no answer
 // of PasoFi (see login.js), nobody else gets any, and nobody gets in. Then everything goes on.
 const words=()=>Promise.all([phone,s.phone()].flatMap(one=>['again-','start-','take-'].map(word=>ask(one,word))));
 const silent=async()=>{
  for(const reply of await words()){assert.match(reply,/Received Access-Reject/);assert.match(reply,/Reply-Message = "PasoFi is not responding"/);signed(reply);}
  for(const reply of [await ask(phone),await ask({address:phone.address.replaceAll(':','-')},'again-'),await ask({address:`${phone.address}:00`},'again-'),await signIn(`User-Password = "${details.password}"`)]){
   assert.match(reply,/Received Access-Reject/);assert.doesNotMatch(reply,/Reply-Message/);}
 };
 await service.close();await silent();
 const without=await s.listen({port,pool:{connect:async()=>{throw Error('away');},query:async()=>{throw Error('away');}}});await silent();await without.close();
 await s.listen({port,seen});assert.match(await ask(s.phone(),'again-'),/Received Access-Reject[\s\S]*Reply-Message = "PF:none"/);

 const questions=seen.filter(body=>body['Calling-Station-Id']&&!body['Acct-Status-Type']);assert.ok(questions.length>=9);
 for(const body of questions)for(const raw of ['CHAP-Challenge','CHAP-Password','Message-Authenticator'])assert.ok(!(raw in body),`${raw} must not leave FreeRADIUS`);
 const log=printed();
 for(const address of [phone.address,page.address])assert.ok(!log.toUpperCase().includes(address),'no address in the log of FreeRADIUS');
});

// The words for several phones on one bundle, as the router gets them.
const ledger=standInLedger();
at('production RADIUS rules: how many phones, and a question for a place',async({s,radius,unsigned,ask})=>{
 const person=await s.customer(),phones=Array.from({length:3},()=>s.phone());ledger.bundles.set(person.id,2);
 const signIn=async phone=>{const details=await person.credential();return radius('auth',[`User-Name = "${details.username}"`,`User-Password = "${details.password}"`,`Calling-Station-Id = "${phone.address}"`,`Acct-Session-Id = "${s.sessionNumber()}"`,unsigned]);};
 for(const phone of phones.slice(0,2)){const answer=await signIn(phone);assert.match(answer,/Received Access-Accept[\s\S]*Reply-Message = "PF:ends=2027-01-05T10:00:00Z;phones=2"/);signed(answer);}
 let answer=await signIn(phones[2]);assert.match(answer,/Received Access-Reject[\s\S]*Reply-Message = "PF:phones=2"/);signed(answer);
 answer=await ask(phones[2]);assert.match(answer,/Received Access-Reject[\s\S]*Reply-Message = "PF:phones=2"/);signed(answer);
 assert.match(await ask(phones[2],'take-'),/Received Access-Reject[\s\S]*Reply-Message = "PF:wait"/);
 await s.round();answer=await ask(phones[2],'start-');
 assert.match(answer,/Received Access-Accept[\s\S]*Reply-Message = "PF:ends=2027-01-05T10:00:00Z;phones=2"/);signed(answer);
 ledger.answer=[409,{error:'refused',reason:'code'}];assert.match(await ask(phones[1]),/Received Access-Reject[\s\S]*Reply-Message = "PF:code"/);
},ledger.routes);
