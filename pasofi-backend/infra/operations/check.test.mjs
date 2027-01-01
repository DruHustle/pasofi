import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseRecords,checkContainers,checkBackup,queueQueries,aggregateProgram,checkHttpsOrigins,checkOnesaSigningKeys,parseOptions,queueParameters,queueProblems,routerControlNasIds,informationalCounters,inspectRows} from './check.mjs';
const services=['postgres','identity','prepaid-access','network','notification','assistant','web','gateway','internal-gateway'];
const healthy=()=>services.map(Service=>({Service,State:'running',Health:'healthy',Publishers:Service==='gateway'?[{Protocol:'tcp',TargetPort:443,PublishedPort:443}]:null}));

test('monitor accepts current JSON Lines and older arrays, and fails missing, unhealthy or exposed private services',()=>{
 const rows=healthy();assert.deepEqual(parseRecords(JSON.stringify(rows)),rows);assert.deepEqual(parseRecords(rows.map(row=>JSON.stringify(row)).join('\n')),rows);assert.deepEqual(checkContainers(rows).problems,[]);
 assert.ok(checkContainers(rows.filter(row=>row.Service!=='prepaid-access')).problems.includes('prepaid-access:missing_or_duplicate'));
 const bad=healthy();bad.find(row=>row.Service==='identity').Health='unhealthy';bad.find(row=>row.Service==='postgres').Publishers=[{Protocol:'tcp',TargetPort:5432,PublishedPort:5432}];
 const problems=checkContainers(bad).problems;assert.ok(problems.includes('identity:not_ready'));assert.ok(problems.includes('postgres:unexpected_published_port'));
 assert.throws(()=>parseRecords('{malformed'));
});

test('backup diagnostic rejects missing, failed, stale and future evidence',()=>{
 const now=1800000000,stanza=stop=>[{name:'pamofi',status:{code:0},backup:[{timestamp:{stop}}]}];
 assert.equal(checkBackup(stanza(now-3600),{now}).ok,true);
 assert.equal(checkBackup(stanza(now-31*3600),{now}).ok,false);
 assert.equal(checkBackup(stanza(now+120),{now}).ok,false);
 assert.equal(checkBackup([],{now}).ok,false);
 assert.equal(checkBackup([{name:'pamofi',status:{code:2},backup:[{timestamp:{stop:now}}]}],{now}).ok,false);
 assert.equal(checkBackup([{name:'pamofi',status:{code:0},backup:[{error:true,timestamp:{stop:now}}]}],{now}).ok,false);
});

test('aggregate programs enforce read-only bounded queries and never select customer payloads',()=>{
 for(const query of Object.values(queueQueries)){
  assert.match(query,/^SELECT/);assert.doesNotMatch(query,/SELECT\s+\*|UPDATE |DELETE |INSERT |voucher_code|phone|secret/i);
  const program=aggregateProgram(query);assert.match(program,/BEGIN READ ONLY/);assert.match(program,/statement_timeout:3000/);assert.match(program,/DATABASE_URL_FILE/);
 }
});

test('queue thresholds are explicit bounded options with launch defaults',()=>{
 const defaults=parseOptions(['--queues']);
 assert.equal(defaults.queues,true);assert.equal(defaults.uncertainGrantMinutes,15);assert.equal(defaults.staleAccountingMinutes,5);assert.equal(defaults.routerControlFile,undefined);
 assert.deepEqual(queueParameters('prepaid-access',defaults),[15,5]);assert.deepEqual(queueParameters('notification',defaults),[]);
 const custom=parseOptions(['--queues','--uncertain-grant-minutes=30','--stale-accounting-minutes=10','--router-control-file=/etc/pasofi/routers.json']);
 assert.deepEqual(queueParameters('prepaid-access',custom),[30,10]);assert.equal(custom.routerControlFile,'/etc/pasofi/routers.json');
 for(const bad of ['--uncertain-grant-minutes=0','--uncertain-grant-minutes=1441','--uncertain-grant-minutes=1.5','--stale-accounting-minutes=','--stale-accounting-minutes=-1','--router-control-file=relative.json','--unknown'])
  assert.throws(()=>parseOptions([bad]),undefined,bad);
 assert.match(queueQueries['prepaid-access'],/state='uncertain'[\s\S]*make_interval\(mins=>\$1::int\)/);
 assert.match(queueQueries['prepaid-access'],/payment_reviews WHERE resolved_at IS NULL/);
 assert.match(queueQueries.network,/radius_nas WHERE enabled AND NOT \(id=ANY\(\$1::uuid\[\]\)\)/);
});

test('router-control parsing returns NAS identifiers only and rejects ambiguous files',()=>{
 const a='f21a346c-f639-4a84-8511-a7d26ef080f7',b='792e6c6d-8b01-41f2-8892-40fd83932d34';
 assert.deepEqual(routerControlNasIds(JSON.stringify([{nasId:a,url:'https://10.77.254.2/rest/',username:'u',password:'p',caFile:'/run/x.pem'},{nasId:b}])),[a,b]);
 assert.deepEqual(routerControlNasIds('[]'),[]);
 for(const bad of ['{','{}','[{"nasId":"NOT-UUID"}]',JSON.stringify([{nasId:a},{nasId:a}]),'[null]'])assert.throws(()=>routerControlNasIds(bad),undefined,bad);
});

test('fresh uncertain grants and inventory counts are context, stale work is a problem',()=>{
 for(const name of ['grants_uncertain','nas_enabled','router_control_entries','router_reconciler_enabled'])assert.ok(informationalCounters.has(name));
 assert.deepEqual(queueProblems('prepaid-access',{grants_uncertain:3,grants_uncertain_stale:0,payment_reviews_unresolved:2,paid_unfulfilled:1}),
  ['prepaid-access:payment_reviews_unresolved:2','prepaid-access:critical_paid_unfulfilled:1']);
 // One of several connections waits for a review: reported at once, without the customer having a hold.
 assert.deepEqual(queueProblems('prepaid-access',{grants_uncertain:3,grants_uncertain_stale:0,grants_contradictory:1}),['prepaid-access:grants_contradictory:1']);
 assert.deepEqual(queueProblems('network',{nas_enabled:2,router_control_entries:1,router_reconciler_enabled:1,nas_enabled_without_router_control:1}),['network:nas_enabled_without_router_control:1']);
});

// Runs each generated program against a stand-in pg module to prove the exact
// parameters reach the read-only query and router credentials never leave it.
async function runProgram(program,env){
 const dir=await mkdtemp(join(tmpdir(),'pasofi-check-program-'));
 try{
  await mkdir(join(dir,'node_modules','pg'),{recursive:true});
  await writeFile(join(dir,'node_modules','pg','package.json'),JSON.stringify({name:'pg',type:'module',main:'index.js'}));
  await writeFile(join(dir,'node_modules','pg','index.js'),`import fs from 'node:fs';
export default {Client:class{constructor(options){this.options=options;}on(){}async connect(){}async end(){}
 async query(text,params){if(text==='BEGIN READ ONLY'||text==='ROLLBACK'){fs.appendFileSync(process.env.TRACE,text+'\\n');return {rows:[]};}
  fs.appendFileSync(process.env.TRACE,JSON.stringify({params,timeout:this.options.statement_timeout})+'\\n');return {rows:[{counted:1}]};}}};`);
  await writeFile(join(dir,'db-url'),'postgresql://example.invalid/db\n');
  const trace=join(dir,'trace');
  const files={};for(const [name,content]of Object.entries(env.files||{})){files[name]=join(dir,name);await writeFile(files[name],content);}
  const result=spawnSync(process.execPath,['--input-type=module','-e',program],{cwd:dir,encoding:'utf8',
   env:{PATH:process.env.PATH,TRACE:trace,DATABASE_URL_FILE:join(dir,'db-url'),...(env.reconciler?{NETWORK_RECONCILER_ENABLED:env.reconciler}:{}),...(files.routers?{ROUTEROS_ROUTERS_FILE:files.routers}:{})}});
  return {status:result.status,stdout:result.stdout,stderr:result.stderr,trace:(await readFile(trace,'utf8')).trim().split('\n')};
 }finally{await rm(dir,{recursive:true,force:true});}
}

test('generated programs pass thresholds and in-container router-control identifiers as query parameters',async()=>{
 const prepaid=await runProgram(aggregateProgram(queueQueries['prepaid-access'],{params:[15,5]}),{});
 assert.equal(prepaid.status,0,prepaid.stderr);assert.deepEqual(JSON.parse(prepaid.stdout),{counted:1});
 assert.deepEqual(prepaid.trace,['BEGIN READ ONLY',JSON.stringify({params:[15,5],timeout:3000}),'ROLLBACK']);
 const a='f21a346c-f639-4a84-8511-a7d26ef080f7';
 const routers=JSON.stringify([{nasId:a,url:'https://10.77.254.2/rest/',username:'example-account',password:'not-a-real-password',caFile:'/run/ca.pem'}]);
 const live=await runProgram(aggregateProgram(queueQueries.network,{routerControl:null}),{reconciler:'true',files:{routers}});
 assert.equal(live.status,0,live.stderr);assert.deepEqual(JSON.parse(live.stdout),{counted:1,router_control_entries:1,router_reconciler_enabled:1});
 assert.equal(live.trace[1],JSON.stringify({params:[[a]],timeout:3000}));assert.doesNotMatch(live.stdout+live.stderr,/not-a-real-password|example-account|10\.77/);
 const off=await runProgram(aggregateProgram(queueQueries.network,{routerControl:null}),{reconciler:'false',files:{routers}});
 assert.deepEqual(JSON.parse(off.stdout),{counted:1,router_control_entries:0,router_reconciler_enabled:0});assert.equal(off.trace[1],JSON.stringify({params:[[]],timeout:3000}));
 const host=await runProgram(aggregateProgram(queueQueries.network,{routerControl:[a]}),{reconciler:'true'});
 assert.equal(host.trace[1],JSON.stringify({params:[[a]],timeout:3000}));
});

test('direct container mode reads labelled containers like Compose status rows',()=>{
 const inspect=services.map((service,index)=>({Id:`id${index}`,Config:{Labels:{'com.docker.compose.project':'pamofi-production','com.docker.compose.service':service}},
  State:{Status:'running',...(service==='gateway'||service==='internal-gateway'?{}:{Health:{Status:'healthy'}})},
  NetworkSettings:{Ports:service==='gateway'?{'443/tcp':[{HostIp:'0.0.0.0',HostPort:'443'},{HostIp:'::',HostPort:'443'}],'8080/tcp':null}:{'3000/tcp':null}}}));
 inspect.push({Id:'r1',Config:{Labels:{'com.docker.compose.service':'radius'}},State:{Status:'running'},NetworkSettings:{Ports:{'1812/udp':[{HostIp:'10.78.0.1',HostPort:'1812'}],'1813/udp':[{HostIp:'10.78.0.1',HostPort:'1813'}]}}},
  {Id:'r2',Config:{Labels:{'com.docker.compose.service':'radius-api'}},State:{Status:'running',Health:{Status:'healthy'}},NetworkSettings:{Ports:{}}});
 const rows=inspectRows(inspect);
 assert.deepEqual(checkContainers(rows,{radiusBind:'10.78.0.1'}).problems,[]);
 assert.ok(checkContainers(rows).problems.includes('radius:unexpected_published_port'));
 assert.equal(rows.find(row=>row.Service==='postgres').ID,'id0');
 inspect[0].State={Status:'exited'};assert.ok(checkContainers(inspectRows(inspect),{radiusBind:'10.78.0.1'}).problems.includes('postgres:not_ready'));
 assert.throws(()=>inspectRows([{Config:{Labels:{}}}]));assert.throws(()=>inspectRows({}));
});

test('installed copy runs in direct container mode without Compose files and reports queue problems',async()=>{
 // Real path: the checker runs main() only when argv[1] is its own file.
 const dir=await realpath(await mkdtemp(join(tmpdir(),'pasofi-check-direct-')));
 try{
  // An installed copy has no ../production folder beside it.
  await mkdir(join(dir,'lib'));await mkdir(join(dir,'bin'));
  await writeFile(join(dir,'lib','check.mjs'),await readFile(new URL('./check.mjs',import.meta.url)));
  const names=[...services,'radius','radius-api'];
  await writeFile(join(dir,'bin','docker'),`#!${process.execPath}
const args=process.argv.slice(2),fs=require('node:fs');
fs.appendFileSync(${JSON.stringify(join(dir,'calls'))},JSON.stringify(args.slice(0,3))+'\\n');
const names=${JSON.stringify(names)};
if(args[0]==='ps'){
 if(!args.includes('label=com.docker.compose.project=pamofi-production')||!args.includes('label=com.docker.compose.oneoff=False'))process.exit(3);
 console.log(names.map(n=>'id-'+n).join('\\n'));
}else if(args[0]==='inspect'){
 console.log(JSON.stringify(args.slice(1).map(id=>{const n=id.slice(3);return {Id:id,Config:{Labels:{'com.docker.compose.service':n}},
  State:{Status:'running',...(['gateway','internal-gateway','radius'].includes(n)?{}:{Health:{Status:'healthy'}})},
  NetworkSettings:{Ports:n==='gateway'?{'443/tcp':[{HostIp:'0.0.0.0',HostPort:'443'}]}:n==='radius'?{'1812/udp':[{HostIp:'10.78.0.1',HostPort:'1812'}],'1813/udp':[{HostIp:'10.78.0.1',HostPort:'1813'}]}:{}}};})));
}else if(args[0]==='exec'){
 const id=args[1],program=args[args.length-1];
 if(id==='id-identity')console.log('{}');
 else if(id==='id-prepaid-access'){if(!program.includes('[15,5]'))process.exit(4);console.log(JSON.stringify({outbox_dead:0,grants_uncertain:1,grants_uncertain_stale:0,payment_reviews_unresolved:1}));}
 else if(id==='id-network')console.log(JSON.stringify({router_unavailable:0,nas_enabled:2,nas_enabled_without_router_control:1,router_control_entries:1,router_reconciler_enabled:1}));
 else if(id==='id-notification')console.log(JSON.stringify({sms_failed:0}));
 else process.exit(5);
}else process.exit(6);
`,{mode:0o755});
  const result=spawnSync(process.execPath,[join(dir,'lib','check.mjs'),'--queues'],{encoding:'utf8',timeout:30000,
   env:{PATH:`${join(dir,'bin')}:${process.env.PATH}`,PAMOFI_OPERATIONS_CONTAINER_PROJECT:'pamofi-production',PAMOFI_OPERATIONS_RADIUS_BIND:'10.78.0.1',PAMOFI_MONITOR_ORIGIN:'https://127.0.0.1:9'}});
  assert.ok(result.stdout,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(result.status,1);assert.equal(report.ok,false);
  assert.deepEqual(report.problems.filter(problem=>!problem.startsWith('public_https:')),['prepaid-access:payment_reviews_unresolved:1','network:nas_enabled_without_router_control:1']);
  assert.equal(report.queues.prepaid_access,undefined);assert.equal(report.queues['prepaid-access'].grants_uncertain,1);
  assert.deepEqual(report.queueThresholds,{uncertainGrantMinutes:15,staleAccountingMinutes:5,routerControlSource:'network_container'});
  const calls=(await readFile(join(dir,'calls'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(calls.every(call=>call[0]!=='compose'));
  assert.deepEqual(calls.filter(call=>call[0]==='exec').map(call=>call[1]).sort(),['id-identity','id-network','id-notification','id-prepaid-access']);
  const mixed=spawnSync(process.execPath,[join(dir,'lib','check.mjs')],{encoding:'utf8',env:{PATH:process.env.PATH,PAMOFI_OPERATIONS_CONTAINER_PROJECT:'pamofi-production',PAMOFI_OPERATIONS_PROJECT:'other'}});
  assert.equal(mixed.status,1);assert.match(mixed.stderr,/cannot be combined/);
 }finally{await rm(dir,{recursive:true,force:true});}
});

const radiusBind='10.78.0.1';
function withRadius(){return [...healthy(),{Service:'radius',State:'running',Publishers:[1812,1813].map(port=>({Protocol:'udp',TargetPort:port,PublishedPort:port,URL:radiusBind}))},{Service:'radius-api',State:'running',Health:'healthy',Publishers:null}];}

test('production RADIUS monitoring requires explicit private binding and both services',()=>{
 assert.deepEqual(checkContainers(withRadius(),{radiusBind}).problems,[]);
 assert.ok(checkContainers(withRadius()).problems.includes('radius:unexpected_published_port'));
 assert.ok(checkContainers(withRadius().filter(row=>row.Service!=='radius-api'),{radiusBind}).problems.includes('radius-api:missing_or_duplicate'));
 const unhealthy=withRadius();unhealthy.find(row=>row.Service==='radius-api').Health='unhealthy';
 assert.ok(checkContainers(unhealthy,{radiusBind}).problems.includes('radius-api:not_ready'));
 for(const invalid of ['0.0.0.0','127.0.0.1','203.0.113.2','100.64.0.1','::1','10.0.0.1/32','10.0.0.1,10.0.0.2'])assert.throws(()=>checkContainers(withRadius(),{radiusBind:invalid}));
});

test('RADIUS monitor rejects public or wrong binds, wrong protocols/ports and an exposed authority',()=>{
 for(const patch of [{URL:'0.0.0.0'},{URL:'::'},{URL:'198.51.100.1'},{URL:'10.78.0.2'},{URL:undefined},{Protocol:'tcp'},{PublishedPort:9999},{TargetPort:3799}]){
  const rows=withRadius();Object.assign(rows.find(row=>row.Service==='radius').Publishers[0],patch);
  assert.ok(checkContainers(rows,{radiusBind}).problems.includes('radius:unexpected_published_port'),JSON.stringify(patch));
 }
 const missing=withRadius();missing.find(row=>row.Service==='radius').Publishers.pop();
 assert.ok(checkContainers(missing,{radiusBind}).problems.includes('radius:private_binding_missing_or_invalid'));
 const exposed=withRadius();exposed.find(row=>row.Service==='radius-api').Publishers=[{Protocol:'tcp',TargetPort:3443,PublishedPort:3443,URL:radiusBind}];
 assert.ok(checkContainers(exposed,{radiusBind}).problems.includes('radius-api:unexpected_published_port'));
});

function httpsFixture({split=true,change}={}){
 const calls=[];
 return {calls,fetcher:async(url,options)=>{
  calls.push({url:String(url),options});
  assert.equal(options.redirect,'error');assert.ok(options.signal);assert.equal(options.headers,undefined);
  const status=url.pathname==='/health/live'?200:url.pathname==='/api/session'?(split&&url.hostname==='api.pamofi.test'?403:401):404;
  const headers={'content-type':'application/json; charset=utf-8'};
  const result={status,headers};change?.(url,result);
  return new Response(JSON.stringify({error:'fixture'}),result);
 }};
}

test('split HTTPS diagnostic separately proves Oracle rejection and frontend anonymous privacy',async()=>{
 const fixture=httpsFixture();
 assert.deepEqual(await checkHttpsOrigins({gatewayOrigin:'https://api.pamofi.test',frontendOrigin:'https://pamofi.test',fetcher:fixture.fetcher}),{ok:true,split:true});
 assert.equal(fixture.calls.length,6);
 assert.equal(fixture.calls.filter(call=>new URL(call.url).hostname==='api.pamofi.test').length,4);
 assert.equal(fixture.calls.filter(call=>new URL(call.url).hostname==='pamofi.test').length,2);
 const old=httpsFixture({split:false});
 assert.deepEqual(await checkHttpsOrigins({gatewayOrigin:'https://pamofi.test',fetcher:old.fetcher}),{ok:true,split:false});
 assert.equal(old.calls.length,4);
});

test('HTTPS diagnostic rejects accidental direct access, SPA fallback and manufactured cookies',async()=>{
 const mutations=[
  (url,result)=>{if(url.hostname==='api.pamofi.test'&&url.pathname==='/api/session')result.status=401;},
  (url,result)=>{if(url.hostname==='pamofi.test'&&url.pathname==='/api/session')result.status=200;},
  (url,result)=>{if(url.hostname==='pamofi.test')result.headers['content-type']='text/html';},
  (url,result)=>{if(url.pathname==='/api/session')result.headers['set-cookie']='__Host-pamofi_session=unexpected; Secure; Path=/';},
 ];
 for(const change of mutations){const fixture=httpsFixture({change});assert.equal((await checkHttpsOrigins({gatewayOrigin:'https://api.pamofi.test',frontendOrigin:'https://pamofi.test',fetcher:fixture.fetcher})).ok,false);}
 const failed=await checkHttpsOrigins({gatewayOrigin:'https://api.pamofi.test',frontendOrigin:'https://pamofi.test',fetcher:async()=>{throw Error('fixture_tls_failure');}});
 assert.equal(failed.problem,'public_https:contract_unavailable');
});

test('monitor refuses credentialed, insecure or non-origin URLs before network access',async()=>{
 let calls=0;const fetcher=async()=>{calls++;throw Error('unexpected');};
 for(const value of ['http://api.pamofi.test','https://user:secret@api.pamofi.test','https://api.pamofi.test/api','https://api.pamofi.test/?key=secret','https://api.pamofi.test/#secret']){
  await assert.rejects(checkHttpsOrigins({gatewayOrigin:value,fetcher}));
  await assert.rejects(checkHttpsOrigins({gatewayOrigin:'https://api.pamofi.test',frontendOrigin:value,fetcher}));
 }
 assert.equal(calls,0);
});

test('Onesa signing-key monitoring compares key material and membership without printing keys',async()=>{
 const first={kty:'RSA',alg:'RS256',kid:'old',n:'oldmodulus',e:'AQAB'};
 const next={kty:'RSA',kid:'next',n:'nextmodulus',e:'AQAB'};
 const configuration={mode:'managed',issuer:'https://auth.onesa.eu/',pinned:JSON.stringify({keys:[first,next]})};
 const probe=keys=>checkOnesaSigningKeys({configuration,fetcher:async(url,opts)=>{
  assert.equal(url.href,'https://auth.onesa.eu/.well-known/jwks.json');
  assert.equal(opts.redirect,'error');
  assert.equal(opts.headers,undefined);
  return Response.json({keys});
 }});
 assert.deepEqual(await probe([next,first]),{status:'current',pinnedCount:2,liveCount:2});
 assert.equal((await probe([first])).problem,'onesa:signing_key_drift');
 assert.equal((await probe([first,{...next,n:'rotatedmodulus'}])).problem,'onesa:signing_key_drift');
 assert.equal((await probe([first,{...next,d:'private'}])).problem,'onesa:signing_keys_unavailable');
 assert.deepEqual(await checkOnesaSigningKeys({configuration:{mode:'portal'}}),{status:'not_managed'});
});
