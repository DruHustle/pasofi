import {randomUUID} from 'node:crypto';
import {SignJWT} from 'jose';
import type {Pool} from 'pg';
import {addressQuestion,forgetOldPhones,phoneHasher,type PhoneHash} from './known-phones.js';
import type {ActiveSession} from './routeros.js';

export type ReconcilerRouter={
 active(signal?:AbortSignal):Promise<ActiveSession[]>;
 end(session:ActiveSession,signal?:AbortSignal):Promise<void>;
};
type Credential={username:string;by_address:boolean;phone_hash:Buffer|null;revoked_at:Date|null};
type Pending={grantId:string;siteId:string;nasId:string;generation:string;sessionId:string;credentialId:string;issuedAt?:string;staleOnly?:boolean};
type Evidence={absent:boolean;observedAt:string};
type Work={grant:Pending;row:Credential;sessions:ActiveSession[];removed?:boolean};
type Ledger=(path:string,body:unknown)=>Promise<Record<string,unknown>>;
// The ledger understood the evidence and refused it for this grant alone.
export class LedgerRefused extends Error {constructor(){super('ledger_refused');}}
export type ReconcilerDependencies={
 pool:Pick<Pool,'query'>;routers:Map<string,ReconcilerRouter>;ledger:Ledger;signal:AbortSignal;stopping:()=>boolean;phoneHash:PhoneHash;
 removalMs?:number;report?:(message:string)=>void;
};

// What the ledger lists is worked on up to this number; it lists the urgent ones first.
const atOnce=200;
// For ending sessions. A slow router needs up to half a minute for each, and the
// people whose sessions have ended wait for the look at the list that follows.
const removals=150_000;
// One reconciliation pass. Exported separately so it can be exercised without
// real routers or a running ledger.
export function reconciliationTick(deps:ReconcilerDependencies) {
 const {pool,routers,ledger,signal,stopping,phoneHash}=deps,report=deps.report??(message=>console.error(message));
 // Report each NAS without router control once per process: its grants can
 // never be fenced or proven absent, so they need operator attention.
 const unconfigured=new Set<string>(),refused=new Set<string>();
 // NASes with a pass still running. Passes overlap across routers, never on one.
 const busy=new Set<string>();
 async function status(grant:Pending,result:'absent'|'present'|'unavailable'){
  await pool.query(`INSERT INTO router_reconciliation_status(grant_id,nas_id,generation,session_id,result) VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(grant_id) DO UPDATE SET result=EXCLUDED.result,observed_at=now()`,[grant.grantId,grant.nasId,grant.generation,grant.sessionId,result]);
 }
 const credentialOf='username,by_address,phone_hash,revoked_at';
 // No new session from here on. Before an existing one is removed, or its absence counts.
 const fence=async(grant:Pending):Promise<Credential|null>=>(await pool.query(`UPDATE radius_credentials SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 AND nas_id=$2 RETURNING ${credentialOf}`,[grant.credentialId,grant.nasId])).rows[0]??null;
 const look=async(grant:Pending):Promise<Credential|null>=>(await pool.query(`SELECT ${credentialOf} FROM radius_credentials WHERE id=$1 AND nas_id=$2`,[grant.credentialId,grant.nasId])).rows[0]??null;
 // An ordinary sign-in is listed under its own random name. A phone that came back by
 // its address is listed under that address, and other names of that phone are not ours.
 // A hash that is gone is older than 30 days, and no session lasts longer than a day.
 function sessionsOf({grant,row}:{grant:Pending;row:Credential},list:ActiveSession[]) {
  if(!row.by_address)return list.filter(session=>session.user===row.username);
  return list.filter(({user,address})=>address!==null&&row.phone_hash!==null&&addressQuestion(user)?.address===address&&phoneHash(grant.siteId,address).equals(row.phone_hash));
 }
 // Every session of a phone by address looks the same. Read after the router's
 // answer: the newer sign-in is stored before the router hears of it, so a
 // sighting that came without this mark is the session it seems to be. Taken for
 // the old one, the new session would be ended and put the account on hold.
 const superseded=async({grant,row}:Work)=>row.by_address&&(await pool.query('SELECT 1 FROM radius_credentials WHERE id=$1 AND superseded_at IS NOT NULL',[grant.credentialId])).rowCount!==0;
 async function settle({grant,row}:Work,evidence:Evidence){
  // A router restart can revoke the credential while its sign-in is still being
  // granted, leaving revoked_at just before the grant's issue time. The
  // credential was revoked for the grant's whole life, so state it from issue.
  const revokedAt=new Date(Math.max(row.revoked_at!.getTime(),Date.parse(grant.issuedAt??'')||0)).toISOString();
  try{await ledger('/internal/v1/radius/reconcile',{grantId:grant.grantId,siteId:grant.siteId,nasId:grant.nasId,generation:grant.generation,sessionId:grant.sessionId,observationId:randomUUID(),credentialRevokedAt:revokedAt,...evidence});}
  catch(error){
   if(!(error instanceof LedgerRefused))throw error;
   // The router answered; only this grant's evidence was refused. Later grants
   // at the same site must not wait for it.
   if(!refused.has(grant.grantId)){refused.add(grant.grantId);report(`network reconciliation evidence refused for grant ${grant.grantId}`);}
  }
  await status(grant,evidence.absent?'absent':'present');
 }
 return async function tick(){
  try {
   // A ledger from before the limit lists 50.
   const result=await ledger('/internal/v1/radius/reconcile/pending',{limit:atOnce});
   if(!Array.isArray(result.grants))throw new Error('invalid_reconciliation_batch');
   // Routers are independent: one unreachable site must not delay closures and
   // reconnects at another. After the first unavailable answer a NAS waits for
   // its next pass.
   const byNas=new Map<string,Pending[]>();
   for(const grant of result.grants.slice(0,atOnce) as Pending[]){const list=byNas.get(grant.nasId)??[];list.push(grant);byNas.set(grant.nasId,list);}
   await Promise.all([...byNas].map(async([nasId,grants])=>{
    if(busy.has(nasId))return;
    busy.add(nasId);
    try{await pass(nasId,grants);}finally{busy.delete(nasId);}
   }));
  }catch{if(!stopping())report('network reconciliation temporarily unavailable');}
 };
 async function pass(nasId:string,grants:Pending[]){
  const router=routers.get(nasId);
  if(!router){if(!unconfigured.has(nasId)){unconfigured.add(nasId);report(`network reconciliation has no router control for NAS ${nasId}`);}return;}
  let at=grants[0];
  try{await passWith(router,grants,grant=>{at=grant;});}
  catch{
   // Never log router credentials, raw provider responses or customer secrets.
   await status(at,'unavailable').catch(()=>{});
  }
 }
 // The router's list is read twice at most, however many sessions are waiting: once to
 // find them, and once more after the last removal. The second list is the evidence.
 async function passWith(router:ReconcilerRouter,grants:Pending[],now:(grant:Pending)=>void){
  const work:Work[]=[];
  for(const grant of grants){
   now(grant);
   // Quiet accounting alone is no reason to cut a customer off: leave a session
   // the router still reports, and fence only one that is already gone.
   const row=await(grant.staleOnly?look(grant):fence(grant));
   if(row)work.push({grant,row,sessions:[]});
  }
  if(!work.length||stopping())return;
  now(work[0].grant);
  let list=await router.active(signal),observedAt=new Date().toISOString();
  const ending:Work[]=[],again:Work[]=[];
  for(const one of work){
   if(stopping())return;
   now(one.grant);one.sessions=sessionsOf(one,list);
   if(one.sessions.length){
    if(await superseded(one))continue;
    if(one.grant.staleOnly)await status(one.grant,'present');else ending.push(one);
   }
   // Its details had ended before the router was asked, so this answer is the
   // evidence. A slow router is not asked a second time.
   else if(one.row.revoked_at)await settle(one,{absent:true,observedAt});
   // Details that were still good could have opened a session since.
   else{const row=await fence(one.grant);if(row)again.push({...one,row});}
  }
  const until=Date.now()+(deps.removalMs??removals);
  for(const one of ending){
   if(stopping())return;
   // The rest waits for the next pass. Its details have ended already.
   if(Date.now()>until)break;
   now(one.grant);again.push(one);
   try{for(const session of one.sessions)await router.end(session,signal);one.removed=true;}
   // The next list still tells what the removals so far have done.
   catch{await status(one.grant,'unavailable');break;}
  }
  if(!again.length||stopping())return;
  // A sighting counts from the moment of the question: a slow router takes half a
  // minute to answer, and the ledger may have closed the session properly since.
  now(again[0].grant);const asked=new Date().toISOString();
  list=await router.active(signal);observedAt=new Date().toISOString();
  for(const one of again){
   if(stopping())return;
   now(one.grant);
   if(!sessionsOf(one,list).length)await settle(one,{absent:true,observedAt});
   // A session that a quiet connection turns out to have after all is left alone.
   else if(one.removed&&!await superseded(one))await settle(one,{absent:false,observedAt:asked});
  }
 }
}

export function startReconciler(pool:Pool,routers:Map<string,ReconcilerRouter>) {
 const secret=process.env.INTERNAL_NETWORK_SECRET||'',base=new URL(process.env.PREPAID_URL||'');
 const demo=process.env.APP_ENV==='demo'&&process.env.NODE_ENV==='development';
 if(Buffer.byteLength(secret)<32||(base.protocol!=='https:'&&!(demo&&base.protocol==='http:'))||base.username||base.password||base.pathname!=='/'||base.search||base.hash)throw new Error('invalid_network_reconciler_configuration');
 const controller=new AbortController();let stopping=false,timer:NodeJS.Timeout|undefined;
 const running=new Set<Promise<void>>();
 async function ledger(path:string,body:unknown){
  const token=await new SignJWT({scope:'radius:reconcile'}).setProtectedHeader({alg:'HS256'}).setIssuer('network').setSubject('network').setAudience('prepaid-access').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(secret));
  const result=await fetch(new URL(path,base),{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)])});
  if(result.status===409)throw new LedgerRefused();
  if(!result.ok)throw new Error('ledger_unavailable');return result.json() as Promise<Record<string,unknown>>;
 }
 const tick=reconciliationTick({pool,routers,ledger,signal:controller.signal,stopping:()=>stopping,phoneHash:phoneHasher(secret)});
 const forget=()=>void forgetOldPhones(pool).catch(()=>{if(!stopping)console.error('network phones older than 30 days not deleted');});
 const hourly=setInterval(forget,3_600_000);hourly.unref();forget();
 // Start a pass every ten seconds whether or not an earlier one has finished: a
 // slow router keeps only its own site busy and never delays the others.
 function schedule(){
  if(stopping)return;
  const current=tick().finally(()=>running.delete(current));running.add(current);
  timer=setTimeout(schedule,10000);timer.unref();
 }
 schedule();
 return async()=>{stopping=true;clearTimeout(timer);clearInterval(hourly);controller.abort();await Promise.all(running);};
}
