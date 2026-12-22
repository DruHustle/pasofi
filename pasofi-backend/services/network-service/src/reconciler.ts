import {randomUUID} from 'node:crypto';
import {SignJWT} from 'jose';
import type {Pool} from 'pg';

export type ReconcilerRouter={
 active(username:string,signal?:AbortSignal):Promise<Array<{id:string}>>;
 disconnect(username:string,signal?:AbortSignal):Promise<{absent:boolean;observedAt:string}>;
};
type Pending={grantId:string;siteId:string;nasId:string;generation:string;sessionId:string;credentialId:string;issuedAt?:string;staleOnly?:boolean};
type Ledger=(path:string,body:unknown)=>Promise<Record<string,unknown>>;
// The ledger understood the evidence and refused it for this grant alone.
export class LedgerRefused extends Error {constructor(){super('ledger_refused');}}
export type ReconcilerDependencies={
 pool:Pick<Pool,'query'>;routers:Map<string,ReconcilerRouter>;ledger:Ledger;signal:AbortSignal;stopping:()=>boolean;
 report?:(message:string)=>void;
};

// One reconciliation pass. Exported separately so it can be exercised without
// real routers or a running ledger.
export function reconciliationTick(deps:ReconcilerDependencies) {
 const {pool,routers,ledger,signal,stopping}=deps,report=deps.report??(message=>console.error(message));
 // Report each NAS without router control once per process: its grants can
 // never be fenced or proven absent, so they need operator attention.
 const unconfigured=new Set<string>(),refused=new Set<string>();
 // NASes with a pass still running. Passes overlap across routers, never on one.
 const busy=new Set<string>();
 async function status(grant:Pending,result:'absent'|'present'|'unavailable'){
  await pool.query(`INSERT INTO router_reconciliation_status(grant_id,nas_id,generation,session_id,result) VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(grant_id) DO UPDATE SET result=EXCLUDED.result,observed_at=now()`,[grant.grantId,grant.nasId,grant.generation,grant.sessionId,result]);
 }
 async function reconcile(router:ReconcilerRouter,grant:Pending){
  if(grant.staleOnly){
   // Quiet accounting alone is no reason to cut a customer off: leave a session
   // the router still reports, and fence only one that is already gone.
   const credential=await pool.query('SELECT username FROM radius_credentials WHERE id=$1 AND nas_id=$2',[grant.credentialId,grant.nasId]);
   if(credential.rowCount!==1)return;
   if((await router.active(credential.rows[0].username,signal)).length){await status(grant,'present');return;}
  }
  // Fence reauthentication before removing an existing router session.
  const rows=await pool.query(`UPDATE radius_credentials SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 AND nas_id=$2 RETURNING username,revoked_at`,[grant.credentialId,grant.nasId]);
  if(rows.rowCount!==1)return;
  const evidence=await router.disconnect(rows.rows[0].username,signal);
  // A router restart can revoke the credential while its sign-in is still being
  // granted, leaving revoked_at just before the grant's issue time. The
  // credential was revoked for the grant's whole life, so state it from issue.
  const revokedAt=new Date(Math.max(rows.rows[0].revoked_at.getTime(),Date.parse(grant.issuedAt??'')||0)).toISOString();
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
   const result=await ledger('/internal/v1/radius/reconcile/pending',{});
   if(!Array.isArray(result.grants)||result.grants.length>50)throw new Error('invalid_reconciliation_batch');
   // Routers are independent: one unreachable site must not delay closures and
   // reconnects at another. Each NAS is handled in order; after the first
   // unavailable answer the rest of that NAS waits for its next pass.
   const byNas=new Map<string,Pending[]>();
   for(const grant of result.grants as Pending[]){const list=byNas.get(grant.nasId)??[];list.push(grant);byNas.set(grant.nasId,list);}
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
  for(const grant of grants){
   if(stopping())return;
   try{await reconcile(router,grant);}
   catch{
    // Never log router credentials, raw provider responses or customer secrets.
    await status(grant,'unavailable').catch(()=>{});
    return;
   }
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
 const tick=reconciliationTick({pool,routers,ledger,signal:controller.signal,stopping:()=>stopping});
 // Start a pass every ten seconds whether or not an earlier one has finished: a
 // slow router keeps only its own site busy and never delays the others.
 function schedule(){
  if(stopping)return;
  const current=tick().finally(()=>running.delete(current));running.add(current);
  timer=setTimeout(schedule,10000);timer.unref();
 }
 schedule();
 return async()=>{stopping=true;clearTimeout(timer);controller.abort();await Promise.all(running);};
}
