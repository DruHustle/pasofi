import Fastify from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { TLSSocket } from 'node:tls';
import { SignJWT } from 'jose';
import type { Pool } from 'pg';
import type { SecureContextOptions } from 'node:tls';
import type {AccessContractVersion} from './credentials.js';
import {timeOnlyNetworkSiteEnabled} from './time-only-policy.js';
import {acceptAddressSignIn,addressLimits,addressQuestion,addressTally,bundlePhones,dropAddressSignIn,earlierSignIns,findPhone,forgetPhones,knownPhonesMode,oneAtATime,openAddressSignIn,phoneHasher,phoneKeyMaker,rememberPhone,rememberRefusedPhone,wifiAddress,type AddressQuestion} from './known-phones.js';

type Attr={value?:unknown};
export type RadiusInput=Record<string,Attr>;
type Options={pool:Pool;tls:SecureContextOptions;clientFingerprint:string;prepaidUrl:string;networkSecret:string;report?:(message:string)=>void};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const session=/^[A-Za-z0-9._:-]{1,128}$/;
const maximum=(1n<<64n)-1n;
class RadiusInvalid extends Error {constructor(readonly why='refused'){super();}}
// A refusal that the router's page can explain to the person.
const reasons=['used-up','next','paused','wait','none','review','phones','code'] as const;
class RadiusRefused extends RadiusInvalid {
 constructor(readonly reason:typeof reasons[number],why:string=reason,private readonly phones?:number){super(why);}
 get words(){return `PF:${this.reason}${this.phones===undefined?'':`=${this.phones}`}`;}
}
// How many phones may use the bundle at once. A ledger that does not count them names none.
const phonesOf=(answer:Record<string,unknown>)=>typeof answer.phones==='number'&&Number.isInteger(answer.phones)&&answer.phones>=1&&answer.phones<=5?answer.phones:null;
class LedgerRejectedBody extends Error {}
function value(body:RadiusInput,name:string):string {
 const attr=body?.[name];
 if(!attr || !Array.isArray(attr.value) || attr.value.length!==1 || (typeof attr.value[0]!=='string' && typeof attr.value[0]!=='number')) throw new RadiusInvalid();
 return String(attr.value[0]);
}
function counter(body:RadiusInput,name:string):bigint {
 const v=value(body,name);
 if(!/^(0|[1-9][0-9]{0,9})$/.test(v) || BigInt(v)>0xffffffffn) throw new RadiusInvalid();
 return BigInt(v);
}
function parseClass(body:RadiusInput) {
 const v=value(body,'Class');
 // rlm_rest renders printable octets as text and non-printable octets as hex.
 let decoded=v;
 if(v.startsWith('0x')) {
  if(!/^0x[0-9a-f]+$/i.test(v) || (v.length-2)%2) throw new RadiusInvalid();
  decoded=Buffer.from(v.slice(2),'hex').toString('utf8');
 }
 const parts=decoded.split(':');
 if(parts.length!==3 || (parts[0]!=='pasofi' && parts[0]!=='pamofi') || !uuid.test(parts[1]) || !uuid.test(parts[2])) throw new RadiusInvalid();
 return {grantId:parts[1],generation:parts[2]};
}
// RFC 2866: Acct-Input counts octets the NAS received from the customer (their
// upload) and Acct-Output counts octets it sent to them (their download).
// RouterOS HotSpot follows the RFC: on 21 Dec 2026 at G0 an App Store download
// raised /ip hotspot active bytes-out and Acct-Output-Octets together.
// Gigawords are required on interim/stop so a missing high word cannot
// silently create free traffic.
export function accountingOctets(body:RadiusInput,status:string):{upload:bigint;download:bigint} {
 if(status==='Start')return {upload:0n,download:0n};
 return {upload:(counter(body,'Acct-Input-Gigawords')<<32n)+counter(body,'Acct-Input-Octets'),
  download:(counter(body,'Acct-Output-Gigawords')<<32n)+counter(body,'Acct-Output-Octets')};
}
export function paidRateReply(policy='5M/15M'):Record<string,string> {
 if(policy==='router-profile')return {};
 if(!/^[1-9][0-9]{0,8}[kM]?\/[1-9][0-9]{0,8}[kM]?$/.test(policy))throw new Error('invalid_paid_radius_rate_limit');
 return {'reply:Mikrotik-Rate-Limit':policy};
}
// The stored credential selects the contract. Missing quota fields can never
// imply unlimited access: only a qualified, explicit v2 time-only grant does.
export function grantRadiusReply(grant:Record<string,unknown>,version:AccessContractVersion,siteId:string,now=Date.now()):Record<string,unknown> {
 if(version!==1&&version!==2)throw new Error('invalid_grant_contract');
 if(typeof grant.grantId!=='string'||!uuid.test(grant.grantId)||typeof grant.generation!=='string'||!uuid.test(grant.generation)||typeof grant.deadline!=='string')throw new Error('invalid_grant');
 const mode=version===2?grant.allowanceType:'metered';
 if(version===2&&(grant.contractVersion!==2||(mode!=='metered'&&mode!=='time_only')))throw new Error('invalid_grant_contract');
 if(version===1&&(grant.allowanceType!==undefined||grant.contractVersion!==undefined))throw new Error('invalid_grant_contract');
 let bytes:bigint|null=null;
 if(mode==='time_only') {
  if(grant.reservedBytes!==null)throw new Error('invalid_grant');
  if(!timeOnlyNetworkSiteEnabled(siteId))throw new RadiusInvalid();
 } else {
  if(typeof grant.reservedBytes!=='string'||!/^[1-9][0-9]{0,19}$/.test(grant.reservedBytes))throw new Error('invalid_grant');
  bytes=BigInt(grant.reservedBytes);
  if(bytes>maximum)throw new RadiusInvalid();
 }
 const deadline=Date.parse(grant.deadline),remaining=Math.floor((deadline-now)/1000)-30;
 if(!Number.isFinite(deadline)||!Number.isSafeInteger(remaining)||remaining<=0||remaining>86400)throw new RadiusInvalid();
 const prefix=version===2?'pasofi':'pamofi';
 const correlation=Buffer.from(`${prefix}:${grant.grantId}:${grant.generation}`,'utf8').toString('hex');
 return {'reply:Class':{value:[`0x${correlation}`],do_xlat:false},'reply:Session-Timeout':remaining,'reply:Acct-Interim-Interval':60,
   // For the router's status page: the end of the bundle, not of this connection,
   // and how many phones share it. A ledger from before these fields sends none.
   ...(typeof grant.endsAt==='string'&&Number.isFinite(Date.parse(grant.endsAt))?{'reply:Reply-Message':`PF:ends=${new Date(grant.endsAt).toISOString().slice(0,19)}Z${(phonesOf(grant)??1)>1?`;phones=${phonesOf(grant)}`:''}`}:{}),
   ...(bytes===null?{}:{'reply:Mikrotik-Total-Limit':Number(bytes&0xffffffffn),'reply:Mikrotik-Total-Limit-Gigawords':Number(bytes>>32n)})};
}
export function buildRadiusApp(options:Options) {
 const demo=process.env.APP_ENV==='demo'&&process.env.NODE_ENV==='development';
 if(demo?process.env.INTERNAL_RADIUS_ENABLED!=='true':process.env.PAMOFI_RADIUS_QUALIFIED!=='true') throw new Error('radius_not_qualified');
 const upstream=new URL(options.prepaidUrl);
 if((upstream.protocol!=='https:'&&!(demo&&upstream.protocol==='http:')) || upstream.username || upstream.password || upstream.pathname!=='/' || upstream.search || upstream.hash || Buffer.byteLength(options.networkSecret)<32 || (!demo&&options.networkSecret.startsWith('DEMO_ONLY'))) throw new Error('invalid_radius_configuration');
 const normalized=options.clientFingerprint.replaceAll(':','').toLowerCase();
 if(!/^[a-f0-9]{64}$/.test(normalized)) throw new Error('invalid_radius_client_fingerprint');
 const expectedFingerprint=Buffer.from(normalized,'hex');
 const rateReply=paidRateReply(process.env.PASOFI_PAID_RADIUS_RATE_LIMIT);
 const knownPhones=knownPhonesMode(),phoneHash=phoneHasher(options.networkSecret),phoneKey=phoneKeyMaker(options.networkSecret),limits=addressLimits(),alone=oneAtATime(),tally=addressTally(options.report);
 const app=Fastify({logger:false,bodyLimit:16384,https:{...options.tls,requestCert:true,rejectUnauthorized:true}});
 app.addHook('onClose',async()=>tally.flush());
 async function registeredNas(request:import('fastify').FastifyRequest) {
  const socket=request.raw.socket;
  if(!(socket instanceof TLSSocket) || !socket.authorized) throw new RadiusInvalid();
  const peer=socket.getPeerCertificate();
  const fingerprint=peer.fingerprint256?.replaceAll(':','').toLowerCase();
  if(!fingerprint || !/^[a-f0-9]{64}$/.test(fingerprint) || !timingSafeEqual(expectedFingerprint,Buffer.from(fingerprint,'hex'))) throw new RadiusInvalid();
  const canonicalName=request.headers['x-pasofi-nas'],legacyName=request.headers['x-pamofi-nas'];
  if(canonicalName!==undefined && legacyName!==undefined) throw new RadiusInvalid();
  const name=canonicalName??legacyName;
  if(typeof name!=='string' || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new RadiusInvalid();
  const result=await options.pool.query('SELECT id,site_id,client_name FROM radius_nas WHERE client_name=$1 AND enabled=true',[name]);
  if(result.rowCount!==1) throw new RadiusInvalid();
  return result.rows[0] as {id:string;site_id:string;client_name:string};
 }
 async function ledger(path:string,scope:string,payload:unknown) {
  const token=await new SignJWT({scope}).setProtectedHeader({alg:'HS256'}).setIssuer('network').setSubject('network').setAudience('prepaid-access').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(options.networkSecret));
  const res=await fetch(new URL(path,upstream),{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(2000)});
  if(res.status===409) {
   const refusal=await res.json().catch(()=>null) as Record<string,unknown>|null;
   const reason=refusal?.error==='refused'?reasons.find(known=>known===refusal.reason):undefined,phones=refusal?phonesOf(refusal):null;
   if(!reason||reason==='phones'&&phones===null)throw new RadiusInvalid();
   throw reason==='phones'?new RadiusRefused(reason,reason,phones!):new RadiusRefused(reason);
  }
  // A ledger from before the sign-in by address has no such route.
  if(res.status===404&&path.endsWith('/rejoin')) throw new RadiusInvalid('not supported by the ledger');
  if(res.status===400) throw new LedgerRejectedBody('ledger_rejected_body');
  if(!res.ok) throw new Error('ledger_unavailable');
  return await res.json() as Record<string,unknown>;
 }
 type Nas=Awaited<ReturnType<typeof registeredNas>>;
 // A phone asks with its Wi-Fi address as the user name: by itself when it joins
 // the network, or from the router's page. The password is ignored, because the
 // router's own report of the address is all the proof there is.
 async function byAddress(nas:Nas,body:RadiusInput,question:AddressQuestion):Promise<Record<string,unknown>> {
  if(knownPhones!=='on')throw new RadiusInvalid('switched off');
  const sessionId=value(body,'Acct-Session-Id');
  if(!session.test(sessionId)||wifiAddress(value(body,'Calling-Station-Id'))!==question.address)throw new RadiusInvalid('not from this address');
  const phone=phoneHash(nas.site_id,question.address),key=phone.toString('hex'),known=await findPhone(options.pool,phone);
  if(!known)throw new RadiusRefused('none','unknown phone');
  // Only known phones are counted, so that invented addresses cannot use up the
  // router's share. Those cost no more than invented sign-in details do. Beyond
  // the share, and beyond a phone's own ten returns in ten minutes, the page must
  // ask again: a bare refusal would look like no bundle.
  if(!limits.question(nas.id)||!limits.mayAccept(key))throw new RadiusRefused('wait','too many');
  return alone(key,async()=>{
   const {customerId,version,windowKey}=known,signIn=await openAddressSignIn(options.pool,{phone,nasId:nas.id,sessionId,customerId,version});
   let grant:Record<string,unknown>;
   try { grant=await ledger('/internal/v1/radius/rejoin','radius:rejoin',{customerId,siteId:nas.site_id,nasId:nas.id,requestKey:signIn.id,sessionId,tap:question.tap,contractVersion:version,priorKeys:signIn.priorKeys,
    phoneKey:phoneKey(customerId,question.address),...(windowKey?{windowKey}:{}),...(question.take?{take:true}:{})}); }
   catch(error) {
    // A definite refusal opened nothing. After a timeout nobody knows, and behind
    // a repeated question there may be an earlier answer: then keep the record.
    if(error instanceof RadiusInvalid&&!signIn.repeated)await dropAddressSignIn(options.pool,signIn.id);
    throw error;
   }
   // To ask for a place never opens a connection. A ledger from before this question has
   // taken it for an ordinary one: the page signs in next, and clean-up ends what is unused.
   if(question.take)throw new RadiusRefused('wait','place not supported by the ledger');
   const answer=grantRadiusReply(grant,version,nas.site_id);
   if(process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED!=='true'||!await acceptAddressSignIn(options.pool,signIn.id,nas,phone))throw new RadiusInvalid();
   limits.accepted(key);
   return answer;
  }).catch(error=>{
   // The phone is known, but a service did not answer, for example while it is being
   // replaced. Without a reason the page would say: wait for tomorrow or buy.
   throw error instanceof RadiusInvalid?error:new RadiusRefused('wait','unavailable');
  });
 }
 type Phone={address:string;hash:Buffer};
 // The phone behind an ordinary sign-in, or null when the router names none.
 function signingIn(nas:Nas,body:RadiusInput):Phone|null {
  const station=body['Calling-Station-Id']?.value,address=wifiAddress(Array.isArray(station)?station[0]:null);
  return address?{address,hash:phoneHash(nas.site_id,address)}:null;
 }
 type Credential={id:string;customerId:string;version:AccessContractVersion;windowKey:Buffer|null};
 // Runs beside the answer, so it can neither delay nor fail the sign-in.
 function remember(nas:Nas,phone:Phone|null,credential:Credential,phones:number|null) {
  const bundle=(known:Phone)=>bundlePhones(options.pool,phones,siteId=>phoneHash(siteId,known.address));
  if(knownPhones==='off') {
   // Another site may still know the customer's old phone. One at a time, so that a
   // slow database costs the sign-ins one of their connections at most.
   if(phone)alone('forget',async()=>forgetPhones(options.pool,phone.hash,credential.customerId,await bundle(phone))).catch(()=>tally.add(nas.id,'not forgotten'));
   return;
  }
  (phone?bundle(phone).then(known=>rememberPhone(options.pool,phone.hash,{...credential,siteId:nas.site_id},known)):Promise.reject(new RadiusInvalid()))
   .then(()=>tally.add(nas.id,'remembered'),()=>tally.add(nas.id,'not remembered'));
 }
 // Its sign-in details were valid, but every place is taken. The router's page goes on
 // with the phone's address, so PasoFi must know the phone by then.
 function rememberRefused(nas:Nas,phone:Phone|null,credential:Credential,error:unknown) {
  if(knownPhones==='off'||!phone||!(error instanceof RadiusRefused)||error.reason!=='phones'&&error.reason!=='wait')return;
  rememberRefusedPhone(options.pool,phone.hash,{...credential,siteId:nas.site_id}).then(()=>tally.add(nas.id,`remembered, ${error.reason}`),()=>tally.add(nas.id,'not remembered'));
 }
 app.post<{Body:RadiusInput}>('/radius/authorize',async(request,reply)=>{
  try {
   // Pausing customer service must reject new Access-Accepts while leaving the
   // accounting endpoint live so existing sessions can still be settled.
   if(process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED!=='true')throw new RadiusInvalid();
   const nas=await registeredNas(request),body=request.body;
   const name=value(body,'User-Name'),question=addressQuestion(name);
   if(question) {
    try {
     const answer=await byAddress(nas,body,question);
     tally.add(nas.id,question.tap?'accepted after a tap':'accepted');
     return {...answer,...rateReply};
    } catch(error) { tally.add(nas.id,error instanceof RadiusInvalid?error.why:'unavailable');throw error; }
   }
   const password=value(body,'User-Password'),sessionId=value(body,'Acct-Session-Id');
   if(!/^[A-Za-z0-9_-]{16,128}$/.test(name) || !/^[A-Za-z0-9_-]{32,128}$/.test(password) || !session.test(sessionId)) throw new RadiusInvalid();
   const rows=await options.pool.query('SELECT id,customer_id,secret_hash,access_contract_version,window_key FROM radius_credentials WHERE username=$1 AND nas_id=$2 AND revoked_at IS NULL AND expires_at>now()',[name,nas.id]);
   const actual=createHash('sha256').update(password,'utf8').digest();
   const stored=rows.rowCount===1?rows.rows[0].secret_hash:Buffer.alloc(32);
   if(!Buffer.isBuffer(stored) || stored.length!==32 || !timingSafeEqual(actual,stored) || rows.rowCount!==1) throw new RadiusInvalid();
   const credential=rows.rows[0];
   const version:AccessContractVersion=credential.access_contract_version;
   if(version!==1&&version!==2)throw new RadiusInvalid();
   // The phone may have come back by its address a moment ago, and the router has just
   // ended that connection for this sign-in. An older ledger ignores the field.
   const phone=signingIn(nas,body),priorKeys=phone&&knownPhones==='on'?await earlierSignIns(options.pool,{phone:phone.hash,nasId:nas.id,customerId:credential.customer_id}):[];
   const details:Credential={id:credential.id,customerId:credential.customer_id,version,windowKey:credential.window_key};
   let grant:Record<string,unknown>;
   try { grant=await ledger(`/internal/v${version}/radius/grants`,version===2?'radius:grant:v2':'radius:grant',{customerId:credential.customer_id,siteId:nas.site_id,nasId:nas.id,requestKey:credential.id,sessionId,...(priorKeys.length?{priorKeys}:{}),
    ...(phone?{phoneKey:phoneKey(details.customerId,phone.address)}:{}),...(details.windowKey?{windowKey:details.windowKey.toString('hex')}:{})}); }
   catch(error) { rememberRefused(nas,phone,details,error);throw error; }
   if(process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED!=='true')throw new RadiusInvalid();
   // Revocation, expiry or a NAS registry change can occur while the ledger
   // request is in flight. Recheck the live local authority before emitting
   // Access-Accept; a stale successful grant response is not sufficient.
   const live=await options.pool.query(`SELECT 1 FROM radius_credentials c JOIN radius_nas n ON n.id=c.nas_id
     WHERE c.id=$1 AND c.customer_id=$2 AND c.nas_id=$3 AND c.username=$4 AND c.secret_hash=$5
       AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp() AND n.enabled=true AND n.site_id=$6 AND n.client_name=$7 AND c.access_contract_version=$8`,
     [credential.id,credential.customer_id,nas.id,name,actual,nas.site_id,nas.client_name,version]);
   if(live.rowCount!==1)throw new RadiusInvalid();
   const answer=grantRadiusReply(grant,version,nas.site_id);
   remember(nas,phone,details,phonesOf(grant));
   return {...answer,...rateReply};
  } catch(error) {
   // Never a 200 that says "reject": FreeRADIUS turned that into an accept.
   return reply.code(error instanceof RadiusInvalid?401:503).send({error:error instanceof RadiusInvalid?'rejected':'unavailable',...(error instanceof RadiusRefused?{'reply:Reply-Message':error.words}:{})});
  }
 });
 app.post<{Body:RadiusInput}>('/radius/accounting',async(request,reply)=>{
  try {
   const nas=await registeredNas(request),body=request.body,status=value(body,'Acct-Status-Type');
   if(status==='Accounting-On'||status==='Accounting-Off') {
    await ledger('/internal/v1/radius/restart','radius:account',{siteId:nas.site_id,nasId:nas.id});
    // RouterOS repeats Accounting-On for a minute and more, so it can arrive after
    // people have signed in again. Sign-in details end after two minutes anyway.
    await options.pool.query("UPDATE radius_credentials SET revoked_at=now() WHERE nas_id=$1 AND revoked_at IS NULL AND created_at<now()-interval '2 minutes'",[nas.id]);
    return reply.code(204).send();
   }
   const sessionId=value(body,'Acct-Session-Id'),grant=parseClass(body);
   if(!session.test(sessionId) || !['Start','Interim-Update','Stop'].includes(status)) throw new RadiusInvalid();
   const {upload,download}=accountingOctets(body,status);
   // Disconnect on the router's own page. An older ledger ignores the field.
   const cause=body['Acct-Terminate-Cause']?.value,customerEnded=status==='Stop'&&Array.isArray(cause)&&cause[0]==='User-Request';
   const event={...grant,siteId:nas.site_id,nasId:nas.id,sessionId,kind:status==='Start'?'start':status==='Stop'?'stop':'interim'};
   try {
    await ledger('/internal/v1/radius/accounting','radius:account',{...event,...(customerEnded?{customerEnded}:{}),clientUpload:upload.toString(),clientDownload:download.toString()});
   } catch(error) {
    // The release deploys network before prepaid-access. A ledger from before
    // the direction fix strips the unknown client* fields and answers 400, so
    // send it the reversed upload/download pair it has always stored. Nothing
    // was recorded by the rejected request.
    if(!(error instanceof LedgerRejectedBody))throw error;
    await ledger('/internal/v1/radius/accounting','radius:account',{...event,upload:download.toString(),download:upload.toString()});
   }
   // rlm_rest treats a successful JSON body as RADIUS attributes. Accounting
   // has no reply attributes, so acknowledge the durable commit with 204.
   return reply.code(204).send();
  } catch(error){return reply.code(error instanceof RadiusInvalid?401:503).send({error:error instanceof RadiusInvalid?'rejected':'unavailable'});}
 });
 return app;
}
