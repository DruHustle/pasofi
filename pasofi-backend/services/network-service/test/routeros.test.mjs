import {test} from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {RouterOS,configuredRouters} from '../dist/routeros.js';

test('RouterOS uses direct validated HTTPS and independently confirms removal',{timeout:30000},async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'pamofi-router-rest-'));let server;
 try {
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(dir,'key'),'-out',join(dir,'cert'),'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:router.invalid,IP:127.0.0.1'],{stdio:'ignore'});
  chmodSync(join(dir,'cert'),0o444);
  let mode='valid',active=true,deletes=0,requests=0,trickled=false;const username='customer_'+ 'a'.repeat(24),session={id:'*A',user:username,address:null};
  server=https.createServer({key:readFileSync(join(dir,'key')),cert:readFileSync(join(dir,'cert'))},(request,response)=>{
   requests++;assert.equal(request.headers.authorization,'Basic '+Buffer.from('operator:test-only-secret').toString('base64'));
   response.setHeader('content-type','application/json');
   if(mode==='redirect'){response.writeHead(302,{location:'https://example.invalid/'});response.end();return;}
   const url=new URL(request.url,'https://router.invalid');
   if(request.method==='DELETE') {deletes++;assert.equal(decodeURIComponent(url.pathname),'/rest/ip/hotspot/active/*A');if(mode==='gone'||mode==='error'){response.writeHead(mode==='gone'?404:500);response.end(JSON.stringify({error:mode==='gone'?404:500,message:'Not Found'}));return;}if(mode==='valid')active=false;response.end();return;}
   assert.equal(request.url,'/rest/ip/hotspot/active?.proplist=.id,user,mac-address');
   if(mode==='missing'){response.writeHead(404);response.end('{}');return;}
   if(mode==='trickle'){
    trickled=true;response.write('[');
    const interval=setInterval(()=>response.write(' '),100),end=setTimeout(()=>response.end(']'),7000);
    response.on('close',()=>{clearInterval(interval);clearTimeout(end);});return;
   }
   response.end(JSON.stringify(active?[{'.id':mode==='foreign'?'A':'*A',user:username}]:[]));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const config={nasId:'test',url:`https://router.invalid:${server.address().port}/rest/`,username:'operator',password:'test-only-secret',caFile:join(dir,'cert')};
  const testResolution={resolveHost:async()=>[{address:'127.0.0.1',family:4}],isPrivateAddress:address=>address==='127.0.0.1',allowNonstandardPort:true,timeoutMs:5000};
  const router=new RouterOS(config,testResolution);
  const publicRouter=new RouterOS(config,{resolveHost:async()=>[{address:'8.8.8.8',family:4}],allowNonstandardPort:true});
  const requestsBeforePublic=requests;
  await assert.rejects(publicRouter.active(),{message:'router_unavailable'});
  assert.equal(requests,requestsBeforePublic,'public DNS answers must be rejected before credentials are sent');
  const mixedRouter=new RouterOS(config,{resolveHost:async()=>[{address:'127.0.0.1',family:4},{address:'8.8.8.8',family:4}],isPrivateAddress:address=>address==='127.0.0.1',allowNonstandardPort:true});
  await assert.rejects(mixedRouter.active(),{message:'router_unavailable'});
  assert.equal(requests,requestsBeforePublic,'ambiguous DNS answers must be rejected before credentials are sent');
  assert.throws(()=>new RouterOS({...config,url:'https://8.8.8.8/rest/'}),{message:'router_unavailable'});
  const caLink=join(dir,'ca-link');symlinkSync(join(dir,'cert'),caLink);
  assert.throws(()=>new RouterOS({...config,caFile:caLink},testResolution),{message:'router_unavailable'});
  chmodSync(join(dir,'cert'),0o666);
  assert.throws(()=>new RouterOS(config,testResolution),{message:'router_unavailable'});
  chmodSync(join(dir,'cert'),0o444);
  const oversizedCA=join(dir,'oversized-ca');writeFileSync(oversizedCA,Buffer.alloc(65537,0x41),{mode:0o444});
  assert.throws(()=>new RouterOS({...config,caFile:oversizedCA},testResolution),{message:'router_unavailable'});
  const privateCA=join(dir,'private-ca');writeFileSync(privateCA,'-----BEGIN CERTIFICATE-----\\n-----BEGIN PRIVATE KEY-----',{mode:0o444});
  assert.throws(()=>new RouterOS({...config,caFile:privateCA},testResolution),{message:'router_unavailable'});
  t.mock.method(https.globalAgent,'addRequest',()=>assert.fail('Private RouterOS traffic must bypass the shared HTTPS agent'));
  assert.deepEqual(await router.active(),[session]);await router.end(session);assert.equal(deletes,1);assert.deepEqual(await router.active(),[]);assert.equal(requests,3);
  // Somebody who has left by himself since is no failure, any other refusal is one.
  mode='gone';await router.end(session);assert.equal(deletes,2);
  mode='error';await assert.rejects(router.end(session),{message:'router_unavailable'});assert.equal(deletes,3);
  mode='missing';await assert.rejects(router.active(),{message:'router_unavailable'},'a list that is not there is no empty list');
  active=true;mode='foreign';await assert.rejects(router.active(),{message:'router_unavailable'});
  for(const id of ['A','*A/../..','*',''])await assert.rejects(router.end({id}),{message:'router_unavailable'});assert.equal(deletes,3);
  mode='redirect';await assert.rejects(router.active(),{message:'router_unavailable'});await assert.rejects(router.end(session),{message:'router_unavailable'});
  assert.throws(()=>new RouterOS({...config,caFile:undefined},testResolution),{message:'router_unavailable'});
  assert.throws(()=>new RouterOS({...config,url:'http://127.0.0.1/rest/'}),{message:'router_unavailable'});
  assert.throws(()=>new RouterOS({...config,url:'https://user:password@router.example/rest/'}),{message:'router_unavailable'});
  mode='trickle';await assert.rejects(router.active(),{message:'router_unavailable'});assert.equal(trickled,true);
 } finally {if(server)await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});}
});
test('the whole list is read in one request, with every name and address as the router gives it',{timeout:30000},async()=>{
 const dir=mkdtempSync(join(tmpdir(),'pasofi-router-phones-'));let server;
 try {
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(dir,'key'),'-out',join(dir,'cert'),'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:router.invalid,IP:127.0.0.1'],{stdio:'ignore'});
  chmodSync(join(dir,'cert'),0o444);
  let rows=[];const requests=[],phone='02:00:00:00:01:B5',other=i=>`02:00:00:01:${(i>>8).toString(16).padStart(2,'0')}:${(i&255).toString(16).padStart(2,'0')}`.toUpperCase();
  server=https.createServer({key:readFileSync(join(dir,'key')),cert:readFileSync(join(dir,'cert'))},(request,response)=>{
   requests.push(`${request.method} ${request.url}`);response.setHeader('content-type','application/json');response.end(JSON.stringify(rows));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const router=new RouterOS({nasId:'test',url:`https://router.invalid:${server.address().port}/rest/`,username:'operator',password:'test-only-secret',caFile:join(dir,'cert')},
   {resolveHost:async()=>[{address:'127.0.0.1',family:4}],isPrivateAddress:address=>address==='127.0.0.1',allowNonstandardPort:true,timeoutMs:5000});
  assert.deepEqual(await router.active(),[]);
  assert.deepEqual(requests,['GET /rest/ip/hotspot/active?.proplist=.id,user,mac-address']);
  rows=[{'.id':'*1',user:phone,'mac-address':phone},{'.id':'*2',user:`again-${phone.toLowerCase()}`,'mac-address':phone.toLowerCase()},{'.id':'*3',user:`T-${phone}`,'mac-address':phone},{'.id':'*4',user:'x'.repeat(32)},{'.id':'*5','mac-address':'none'}];
  assert.deepEqual(await router.active(),[{id:'*1',user:phone,address:phone},{id:'*2',user:`again-${phone.toLowerCase()}`,address:phone},{id:'*3',user:`T-${phone}`,address:phone},{id:'*4',user:'x'.repeat(32),address:null},{id:'*5',user:'',address:null}]);
  // A full site. Free sessions are in the list too.
  rows=Array.from({length:5000},(_,i)=>({'.id':`*${i.toString(16)}`,user:`start-${other(i)}`,'mac-address':other(i)}));assert.equal((await router.active()).length,5000);
  rows.push({...rows[0]});await assert.rejects(router.active(),{message:'router_unavailable'});
  for(rows of [[{user:phone,'mac-address':phone}],[null],{}])await assert.rejects(router.active(),{message:'router_unavailable'});
 } finally {if(server)await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});}
});
test('router registry requires an absolute read-only file and validates entries',()=>{
 const dir=mkdtempSync(join(tmpdir(),'pamofi-router-registry-')),path=join(dir,'routers.json'),link=join(dir,'routers-link.json'),caDirectory=join(dir,'ca'),saved=process.env.ROUTEROS_ROUTERS_FILE;
 mkdirSync(caDirectory,{mode:0o755});
 process.env.ROUTEROS_ROUTERS_FILE=path;
 const nasId='abcdefab-cdef-4abc-8abc-abcdefabcdef',caFile=join(caDirectory,nasId+'.pem');
 writeFileSync(caFile,'-----BEGIN CERTIFICATE-----\\nZm9v\\n-----END CERTIFICATE-----',{mode:0o444});
 const config={nasId,url:'https://router.invalid/rest/',username:'test',password:'test-only-password',caFile};
 const save=(rows,mode=0o444)=>{try{chmodSync(path,0o600);}catch{}writeFileSync(path,JSON.stringify(rows));chmodSync(path,mode);};
 try {
  save([config]);assert.ok(configuredRouters({caDirectory}).has(nasId.toLowerCase()));
  save([config,{...config,nasId}]);assert.throws(()=>configuredRouters({caDirectory}),{message:'router_unavailable'});
  save([{...config,nasId:nasId.toUpperCase()}]);assert.throws(()=>configuredRouters({caDirectory}),{message:'router_unavailable'});
  for(const invalid of ['-'.repeat(36),'1'.repeat(36)]){save([{...config,nasId:invalid}]);assert.throws(()=>configuredRouters({caDirectory}),{message:'router_unavailable'});}
  save([{...config,caFile:join(caDirectory,'other.pem')}]);assert.throws(()=>configuredRouters({caDirectory}),{message:'router_unavailable'});
  save([{...config,caFile:undefined}]);assert.throws(()=>configuredRouters({caDirectory}),{message:'router_unavailable'});
  save([config],0o644);assert.throws(()=>configuredRouters({caDirectory}),{message:'router_unavailable'});
  chmodSync(path,0o600);writeFileSync(path,Buffer.alloc(512*1024+1,0x20));chmodSync(path,0o444);assert.throws(()=>configuredRouters({caDirectory}),{message:'router_unavailable'});
  save([config]);symlinkSync(path,link);process.env.ROUTEROS_ROUTERS_FILE=link;assert.throws(()=>configuredRouters({caDirectory}),{message:'router_unavailable'});
  process.env.ROUTEROS_ROUTERS_FILE='routers.json';assert.throws(()=>configuredRouters({caDirectory}),{message:'router_unavailable'});
 }finally{if(saved===undefined)delete process.env.ROUTEROS_ROUTERS_FILE;else process.env.ROUTEROS_ROUTERS_FILE=saved;rmSync(dir,{recursive:true,force:true});}
});
