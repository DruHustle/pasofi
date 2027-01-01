#!/usr/bin/env node
// Read-only operator diagnostic. Never restarts services, changes a ledger,
// replays a charge/message, exposes row identifiers, or sends an alert itself.
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve,dirname,isAbsolute} from 'node:path';
import {isIP} from 'node:net';

const expected=['postgres','identity','prepaid-access','network','notification','assistant','web','gateway','internal-gateway'];
const healthRequired=new Set(['postgres','identity','prepaid-access','network','notification','assistant','web']);
export function parseRecords(raw){
 const text=raw.trim();if(!text)return [];
 const result=text.startsWith('[')?JSON.parse(text):text.split('\n').filter(Boolean).map(line=>JSON.parse(line));
 if(!Array.isArray(result)||result.some(row=>!row||typeof row!=='object'))throw Error('invalid_diagnostic_data');return result;
}
export function checkContainers(rows,{radiusBind}={}){
 if(radiusBind!==undefined&&(isIP(radiusBind)!==4||!(/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(radiusBind))))throw Error('RADIUS monitoring requires the exact private IPv4 tunnel bind');
 const problems=[],services=[];
 for(const service of [...expected,...(radiusBind?['radius','radius-api']:[])]){
  const matches=rows.filter(row=>row.Service===service);
  if(matches.length!==1){problems.push(`${service}:missing_or_duplicate`);continue;}
  const row=matches[0];services.push({service,state:row.State,health:row.Health||null});
  if(row.State!=='running'||((healthRequired.has(service)||service==='radius-api')&&row.Health!=='healthy'))problems.push(`${service}:not_ready`);
 }
 for(const row of rows){
  const published=(row.Publishers||[]).filter(port=>Number(port.PublishedPort)>0);
  const allowed=port=>row.Service==='gateway'&&port.Protocol==='tcp'&&[80,443].includes(Number(port.TargetPort))||
   radiusBind&&row.Service==='radius'&&port.Protocol==='udp'&&[1812,1813].includes(Number(port.TargetPort))&&Number(port.PublishedPort)===Number(port.TargetPort)&&port.URL===radiusBind;
  if(published.some(port=>!allowed(port)))problems.push(`${row.Service}:unexpected_published_port`);
  if(radiusBind&&row.Service==='radius'&&(published.length!==2||new Set(published.map(port=>Number(port.TargetPort))).size!==2||published.some(port=>!allowed(port))))problems.push('radius:private_binding_missing_or_invalid');
 }
 return {services,problems};
}

function monitorOrigin(value){
 try{const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error();return url;}
 catch{throw Error('A credential-free HTTPS monitoring origin is required');}
}

// Read-only probes. Split deployments check Oracle's direct-access denial and
// the frontend's real same-origin API separately; no proxy credential is sent.
export async function checkHttpsOrigins({gatewayOrigin,frontendOrigin,fetcher=fetch}){
 const gateway=monitorOrigin(gatewayOrigin),frontend=frontendOrigin?monitorOrigin(frontendOrigin):gateway;
 const split=frontend.origin!==gateway.origin;
 const checks=split?[
  [gateway,'/health/live',[200]],
  [gateway,'/api/session',[403]],
  [gateway,'/internal/v1/session',[404]],
  [gateway,'/api/internal/v1/session',[403,404]],
  [frontend,'/api/session',[401]],
  [frontend,'/api/internal/v1/session',[404]],
 ]:[
  [gateway,'/health/live',[200]],
  [gateway,'/api/session',[401]],
  [gateway,'/internal/v1/session',[404]],
  [gateway,'/api/internal/v1/session',[404]],
 ];
 try{
  for(const [origin,path,statuses]of checks){
   const response=await fetcher(new URL(path,origin),{redirect:'error',signal:AbortSignal.timeout(5000)});
   try{
    // A static SPA/HTML fallback is not a successful API/privacy check.
    if(!statuses.includes(response.status)||response.headers.has('set-cookie')||!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')||''))throw Error();
   }finally{await response.body?.cancel();}
  }
  return {ok:true,split};
 }catch{return {ok:false,split,problem:'public_https:contract_unavailable'};}
}

function signingKeys(raw){
 const keys=raw?.keys;
 if(!Array.isArray(keys)||!keys.length||keys.length>16)throw Error('invalid_signing_keys');
 const identities=new Map();
 for(const key of keys){
  if(key?.kty!=='RSA'||key.alg&&key.alg!=='RS256'||key.use&&key.use!=='sig')continue;
  if(typeof key.kid!=='string'||!key.kid||identities.has(key.kid)||
     !/^[A-Za-z0-9_-]{1,16384}$/.test(key.n||'')||!/^[A-Za-z0-9_-]{1,64}$/.test(key.e||'')||'d'in key)throw Error('invalid_signing_key');
  identities.set(key.kid,JSON.stringify([key.n,key.e]));
 }
 if(!identities.size)throw Error('missing_signing_keys');
 return identities;
}

export async function checkOnesaSigningKeys({configuration,fetcher=fetch}){
 if(configuration?.mode!== 'managed')return {status:'not_managed'};
 try{
  const provider=monitorOrigin(configuration.issuer);
  const pinned=signingKeys(JSON.parse(configuration.pinned));
  const response=await fetcher(new URL('/.well-known/jwks.json',provider),{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!response.ok){await response.body?.cancel();throw Error();}
  const raw=await response.text();
  if(raw.length>131072)throw Error();
  const live=signingKeys(JSON.parse(raw));
  if(live.size!==pinned.size||[...live].some(([id,key])=>pinned.get(id)!==key))
   return {status:'drift',pinnedCount:pinned.size,liveCount:live.size,problem:'onesa:signing_key_drift'};
  return {status:'current',pinnedCount:pinned.size,liveCount:live.size};
 }catch{return {status:'unavailable',problem:'onesa:signing_keys_unavailable'};}
}
export function checkBackup(rows,{now=Date.now()/1000,maxAgeHours=30}={}){
 const stanza=rows.find(row=>row.name==='pamofi');
 if(!stanza||stanza.status?.code!==0||!Array.isArray(stanza.backup))return {ok:false,problem:'backup:repository_unavailable_or_empty'};
 const successful=stanza.backup.filter(item=>item.error!==true&&Number.isFinite(item.timestamp?.stop));
 const latest=Math.max(0,...successful.map(item=>item.timestamp.stop)),ageSeconds=now-latest;
 if(!latest||ageSeconds< -60||ageSeconds>maxAgeHours*3600)return {ok:false,problem:'backup:missing_stale_or_future_timestamp'};
 return {ok:true,latestCompletedAt:new Date(latest*1000).toISOString(),ageSeconds:Math.max(0,Math.floor(ageSeconds))};
}

// Each query runs as that service's existing runtime role, in its own database.
// No customer identity, phone number, voucher, key, provider payload or DSN leaves
// the container. Read-only transactions and a statement timeout are mandatory.
export const queueQueries={
 'prepaid-access':`SELECT
  (SELECT count(*)::int FROM event_outbox WHERE status='dead') AS outbox_dead,
  (SELECT count(*)::int FROM event_outbox WHERE status='pending' AND (next_at<now()-interval '5 minutes' OR attempts>=10)) AS outbox_delayed,
  (SELECT count(*)::int FROM payment_reconciliation_jobs WHERE state='dead') AS payment_verification_dead,
  (SELECT count(*)::int FROM provider_payment_attempts WHERE state IN ('unknown','review')) AS payment_review,
  (SELECT count(*)::int FROM verified_charges c
    JOIN provider_payment_attempts a ON a.id=c.attempt_id
    WHERE c.state='succeeded' AND a.provider NOT IN ('mock','stripe_test','ecocash_test','ecocash_manual_test')
      AND NOT EXISTS (SELECT 1 FROM purchase_entitlements e WHERE e.id=c.fulfilled_entitlement_id
        AND e.order_id=c.order_id AND e.order_id=a.order_id AND e.customer_id=a.customer_id)) AS paid_unfulfilled,
  (SELECT count(*)::int FROM network_account_holds) AS account_holds,
  (SELECT count(*)::int FROM access_grants g WHERE g.accounting_anomaly AND g.state<>'closed'
    AND NOT EXISTS (SELECT 1 FROM network_account_holds h WHERE h.customer_id=g.customer_id)) AS grants_contradictory,
  (SELECT count(*)::int FROM access_grants WHERE state='uncertain') AS grants_uncertain,
  (SELECT count(*)::int FROM access_grants WHERE state='uncertain'
    AND COALESCE(disconnect_requested_at,stop_received_at,issued_at)<now()-make_interval(mins=>$1::int)) AS grants_uncertain_stale,
  (SELECT count(*)::int FROM access_grants WHERE state IN ('pending','active')
    AND COALESCE(last_accounting_at,issued_at)<now()-make_interval(mins=>$2::int)) AS grants_accounting_stale,
  (SELECT count(*)::int FROM payment_reviews WHERE resolved_at IS NULL) AS payment_reviews_unresolved`,
 notification:`SELECT
  (SELECT count(*)::int FROM delivery_jobs WHERE state='unknown') AS sms_ambiguous,
  (SELECT count(*)::int FROM delivery_jobs WHERE state='failed') AS sms_failed,
  (SELECT count(*)::int FROM delivery_jobs WHERE state IN ('awaiting_delivery_details','ready','submitted') AND next_at<now()-interval '5 minutes') AS sms_delayed,
  (SELECT count(*)::int FROM invoice_jobs WHERE state='unknown') AS invoice_ambiguous,
  (SELECT count(*)::int FROM invoice_jobs WHERE state='failed') AS invoice_failed,
  (SELECT count(*)::int FROM invoice_jobs WHERE state IN ('queued','submitting','submitted') AND created_at<now()-interval '15 minutes') AS invoice_delayed`,
 // $1 is the list of NAS IDs that have a RouterOS reconciler entry. Without a
 // reconciler entry the disconnect/absence cycle cannot close that NAS's grants.
 // The reconciler refreshes a row on every pass while its grant is unsettled. An
 // older row describes a session that has since recovered or been resolved.
 network:`SELECT
  (SELECT count(*)::int FROM router_reconciliation_status WHERE result='unavailable' AND observed_at>now()-interval '10 minutes') AS router_unavailable,
  (SELECT count(*)::int FROM router_reconciliation_status WHERE result='present' AND observed_at>now()-interval '10 minutes') AS router_absence_unconfirmed,
  (SELECT count(*)::int FROM radius_nas WHERE enabled) AS nas_enabled,
  (SELECT count(*)::int FROM radius_nas WHERE enabled AND NOT (id=ANY($1::uuid[]))) AS nas_enabled_without_router_control`
};

// Reported for context only. Every other counter above zero is a problem.
// A fresh uncertain grant is a normal disconnect in progress; it becomes a
// problem only after the reviewed age threshold (grants_uncertain_stale).
export const informationalCounters=new Set(['grants_uncertain','nas_enabled','router_control_entries','router_reconciler_enabled']);
export const queueDefaults=Object.freeze({uncertainGrantMinutes:15,staleAccountingMinutes:5});
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Extract only the NAS identifiers from a RouterOS reconciler file. Router
// URLs, accounts and passwords are never returned or printed.
export function routerControlNasIds(raw){
 let rows;try{rows=JSON.parse(raw);}catch{throw Error('invalid_router_control_file');}
 if(!Array.isArray(rows)||rows.length>100)throw Error('invalid_router_control_file');
 const ids=rows.map(row=>row&&typeof row==='object'?row.nasId:undefined);
 if(ids.some(id=>typeof id!=='string'||!UUID.test(id))||new Set(ids).size!==ids.length)throw Error('invalid_router_control_file');
 return ids;
}

export function parseOptions(args){
 const options={backup:false,queues:false,...queueDefaults,routerControlFile:undefined};
 const minutes=(value,name)=>{const number=Number(value);if(!/^[0-9]{1,4}$/.test(value)||number<1||number>1440)throw Error(`${name} must be a whole number of minutes from 1 to 1440`);return number;};
 for(const arg of args){
  let match;
  if(arg==='--with-backups')options.backup=true;
  else if(arg==='--queues')options.queues=true;
  else if((match=/^--uncertain-grant-minutes=(.*)$/.exec(arg)))options.uncertainGrantMinutes=minutes(match[1],'--uncertain-grant-minutes');
  else if((match=/^--stale-accounting-minutes=(.*)$/.exec(arg)))options.staleAccountingMinutes=minutes(match[1],'--stale-accounting-minutes');
  else if((match=/^--router-control-file=(.*)$/.exec(arg))&&isAbsolute(match[1]))options.routerControlFile=match[1];
  else throw Error('Usage: node check.mjs [--with-backups] [--queues] [--uncertain-grant-minutes=15] [--stale-accounting-minutes=5] [--router-control-file=/absolute/routers.json]');
 }
 return options;
}

export function queueParameters(service,options=queueDefaults){
 if(service==='prepaid-access')return [options.uncertainGrantMinutes,options.staleAccountingMinutes];
 return [];
}

// routerControl: undefined for most services. For network, null resolves the
// NAS list inside the container from the network service's own mounted
// reconciler file; an array uses identifiers read on the host instead. With
// the reconciler switched off, no NAS has working router control.
export function aggregateProgram(query,{params=[],routerControl}={}){
 const resolveRouters=routerControl===undefined?'':`
 const supplied=${JSON.stringify(routerControl)},uuid=${UUID};
 let nasIds=[];const reconciler=process.env.NETWORK_RECONCILER_ENABLED==='true';
 if(reconciler){
  if(Array.isArray(supplied))nasIds=supplied;
  else try{const rows=JSON.parse(fs.readFileSync(process.env.ROUTEROS_ROUTERS_FILE||'','utf8'));
   if(Array.isArray(rows))nasIds=rows.map(row=>row&&row.nasId).filter(id=>typeof id==='string'&&uuid.test(id));}catch{}
 }
 params.push(nasIds);extra.router_control_entries=nasIds.length;extra.router_reconciler_enabled=reconciler?1:0;`;
 return `
 import fs from 'node:fs';import pg from 'pg';
 const params=${JSON.stringify(params)},extra={};${resolveRouters}
 const client=new pg.Client({connectionString:fs.readFileSync(process.env.DATABASE_URL_FILE,'utf8').trim(),connectionTimeoutMillis:3000,statement_timeout:3000});
 client.on('error',()=>{});
 try{await client.connect();await client.query('BEGIN READ ONLY');const result=await client.query(${JSON.stringify(query)},params);await client.query('ROLLBACK');process.stdout.write(JSON.stringify({...result.rows[0],...extra}));}
 catch{process.stderr.write('aggregate_check_unavailable');process.exitCode=1;}finally{await client.end().catch(()=>{});}
 `;}

// Converts `docker inspect` output into the subset of `docker compose ps`
// fields that checkContainers reads. Only labelled Compose containers count.
export function inspectRows(containers){
 if(!Array.isArray(containers))throw Error('invalid_diagnostic_data');
 return containers.map(container=>{
  const service=container?.Config?.Labels?.['com.docker.compose.service'];
  if(typeof service!=='string'||!service)throw Error('invalid_diagnostic_data');
  const ports=container.NetworkSettings?.Ports||{},publishers=[];
  for(const [key,bindings]of Object.entries(ports)){
   const [target,protocol]=key.split('/');
   for(const binding of bindings||[])publishers.push({URL:binding.HostIp,TargetPort:Number(target),PublishedPort:Number(binding.HostPort),Protocol:protocol});
  }
  return {ID:container.Id,Service:service,State:container.State?.Status,Health:container.State?.Health?.Status||'',Publishers:publishers.length?publishers:null};
 });
}

export function queueProblems(service,result){
 const problems=[];
 for(const [name,count]of Object.entries(result))if(count>0&&!informationalCounters.has(name)){
  const problem=name==='paid_unfulfilled'?'critical_paid_unfulfilled':name;
  problems.push(`${service}:${problem}:${count}`);
 }
 return problems;
}

async function main(){
 const options=parseOptions(process.argv.slice(2));
 const {backup,queues}=options;
 const file=process.env.PAMOFI_OPERATIONS_COMPOSE_FILE,project=process.env.PAMOFI_OPERATIONS_PROJECT,direct=process.env.PAMOFI_OPERATIONS_CONTAINER_PROJECT;
 // A rendered configuration is self-contained; run beside it so an installed
 // copy of this checker does not need the source tree's production folder.
 // Direct mode needs no Compose files at all.
 const here=dirname(fileURLToPath(import.meta.url));
 const cwd=direct?here:file&&isAbsolute(file)?dirname(file):resolve(here,'../production');
 if(file&&!isAbsolute(file))throw Error('PAMOFI_OPERATIONS_COMPOSE_FILE must be an absolute rendered configuration path');
 if(project&&!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(project))throw Error('Invalid PAMOFI_OPERATIONS_PROJECT');
 if(direct!==undefined&&(!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(direct)||file||project))throw Error('PAMOFI_OPERATIONS_CONTAINER_PROJECT must be a project name and cannot be combined with a Compose file or project');
 const compose=['compose',...(project?['--project-name',project]:[]),'-f',file||'compose.yaml',...(backup&&!file?['-f','../backup-production/compose.yaml']:[])];
 function run(args,timeout=15000){
  const result=spawnSync('docker',args,{cwd,encoding:'utf8',timeout,maxBuffer:1024*1024});
  if(result.error||result.status!==0)throw Error('docker_diagnostic_unavailable');return result.stdout;
 }
 // Direct mode reads the containers that carry the running project's label,
 // so a host whose services were started from several reviewed overlays can
 // be checked without rebuilding or re-rendering their Compose model.
 let directRows;
 const rows=()=>{
  if(!direct)return parseRecords(run([...compose,'ps','--all','--format','json']));
  // One-off `compose run` containers (migrations) share service labels; like
  // `docker compose ps`, ignore them.
  const ids=run(['ps','--all','--quiet','--no-trunc','--filter',`label=com.docker.compose.project=${direct}`,'--filter','label=com.docker.compose.oneoff=False']).split('\n').filter(Boolean);
  directRows=ids.length?inspectRows(JSON.parse(run(['inspect',...ids]))):[];return directRows;
 };
 function exec(service,args,{user,timeout}={}){
  if(!direct)return run([...compose,'exec','-T',...(user?['--user',user]:[]),service,...args],timeout);
  const matches=(directRows||[]).filter(row=>row.Service===service&&row.State==='running');
  if(matches.length!==1)throw Error('docker_diagnostic_unavailable');
  return run(['exec',...(user?['--user',user]:[]),matches[0].ID,...args],timeout);
 }
 const report={checkedAt:new Date().toISOString(),...checkContainers(rows(),{radiusBind:process.env.PAMOFI_OPERATIONS_RADIUS_BIND||undefined}),publicHttps:false,queues:queues?{}:'not_checked',backup:backup?{}:'not_checked'};
 const https=await checkHttpsOrigins({gatewayOrigin:process.env.PAMOFI_MONITOR_ORIGIN||`https://${process.env.PAMOFI_PUBLIC_HOST||''}`,frontendOrigin:process.env.PAMOFI_MONITOR_FRONTEND_ORIGIN});
 report.publicHttps=https.ok;report.splitFrontend=https.split;if(!https.ok)report.problems.push(https.problem);
 try{
  const program="process.stdout.write(JSON.stringify({mode:process.env.PASOFI_ONESA_MODE,issuer:process.env.PASOFI_ONESA_ISSUER,pinned:process.env.PASOFI_ONESA_PUBLIC_JWKS}))";
  const configuration=JSON.parse(exec('identity',['node','-e',program]));
  report.onesaSigningKeys=await checkOnesaSigningKeys({configuration});
 }catch{report.onesaSigningKeys={status:'unavailable',problem:'onesa:signing_keys_unavailable'};}
 if(report.onesaSigningKeys.problem)report.problems.push(report.onesaSigningKeys.problem);
 let hostRouterControl=null;
 if(queues&&options.routerControlFile){
  try{hostRouterControl=routerControlNasIds(readFileSync(options.routerControlFile,'utf8'));}
  catch{report.problems.push('network:router_control_file_unreadable');}
 }
 if(queues){
  report.queueThresholds={uncertainGrantMinutes:options.uncertainGrantMinutes,staleAccountingMinutes:options.staleAccountingMinutes,
   routerControlSource:options.routerControlFile?'host_file':'network_container'};
  for(const [service,query]of Object.entries(queueQueries)){
   try{
    const program=aggregateProgram(query,{params:queueParameters(service,options),...(service==='network'?{routerControl:hostRouterControl}:{})});
    const result=JSON.parse(exec(service,['node','--input-type=module','-e',program]));
    if(!result||typeof result!=='object'||Object.values(result).some(value=>!Number.isSafeInteger(value)||value<0))throw Error();
    report.queues[service]=result;
    report.problems.push(...queueProblems(service,result));
   }catch{report.problems.push(`${service}:aggregate_unavailable`);}
  }
 }
 if(backup){
  try{
   const maxAgeHours=Number(process.env.PAMOFI_BACKUP_MAX_AGE_HOURS||30);if(!Number.isFinite(maxAgeHours)||maxAgeHours<1||maxAgeHours>168)throw Error();
   report.backup=checkBackup(parseRecords(exec('postgres',['pgbackrest','--stanza=pamofi','--output=json','info'],{user:'postgres',timeout:45000})),{maxAgeHours});
   if(!report.backup.ok)report.problems.push(report.backup.problem);
  }catch{report.problems.push('backup:check_unavailable');}
 }
 console.log(JSON.stringify({...report,ok:report.problems.length===0},null,2));if(report.problems.length)process.exitCode=1;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(JSON.stringify({ok:false,error:error instanceof Error?error.message:'diagnostic_unavailable'}));process.exitCode=1;});
