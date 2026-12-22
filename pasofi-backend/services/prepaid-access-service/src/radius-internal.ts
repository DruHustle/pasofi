import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { jwtVerify } from 'jose';
import { GrantError, issueGrant, recordAccounting, reconcileGrant, markNasRestart, type AbsenceEvidence } from './grants.js';

// Private service boundary. Production enablement requires explicit recorded
// router qualification; the public gateway must never route internal paths.
const uuid='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const id={type:'string',pattern:uuid};
const session={type:'string',pattern:'^[A-Za-z0-9._:-]{1,128}$'};
const counter={type:'string',pattern:'^(0|[1-9][0-9]{0,19})$'};
type GrantBody={customerId:string;siteId:string;nasId:string;requestKey:string;sessionId:string};
// clientUpload/clientDownload follow RFC 2866 from the customer's side. A body
// with upload/download comes from a network service released before the
// direction fix, which put Acct-Output (octets sent to the customer) under
// upload. Exactly one pair is accepted.
type AccountingBody={grantId:string;siteId:string;nasId:string;generation:string;sessionId:string;kind:'start'|'interim'|'stop'}
 &({clientUpload:string;clientDownload:string;upload?:never;download?:never}|{upload:string;download:string;clientUpload?:never;clientDownload?:never});
export function customerCounters(body:AccountingBody) {
 return body.clientUpload!==undefined?{upload:BigInt(body.clientUpload),download:BigInt(body.clientDownload)}
  :{upload:BigInt(body.download!),download:BigInt(body.upload!)};
}

export function registerRadiusInternal(app:FastifyInstance,pool:Pool|null,demo:boolean) {
 async function authorize(request:FastifyRequest,reply:FastifyReply,scope:string) {
  if (demo?process.env.INTERNAL_RADIUS_ENABLED!=='true':process.env.PAMOFI_RADIUS_QUALIFIED!=='true') { await reply.code(404).send({error:'not_found'}); return false; }
  const secret=process.env.INTERNAL_NETWORK_SECRET;
  if (!pool || !secret || Buffer.byteLength(secret)<32) { await reply.code(503).send({error:'unavailable'}); return false; }
  const header=request.headers.authorization;
  if(!header?.startsWith('Bearer ')) { await reply.code(401).send({error:'unauthorized'});return false; }
  try {
   const {payload}=await jwtVerify(header.slice(7),new TextEncoder().encode(secret),{algorithms:['HS256'],issuer:'network',subject:'network',audience:'prepaid-access',requiredClaims:['exp','iat','sub'],maxTokenAge:'30s'});
   if(payload.scope!==scope) { await reply.code(403).send({error:'forbidden'});return false; }
  } catch { await reply.code(401).send({error:'unauthorized'});return false; }
  return true;
 }
 for(const version of [1,2] as const)app.post<{Body:GrantBody}>(`/internal/v${version}/radius/grants`,{schema:{body:{type:'object',additionalProperties:false,required:['customerId','siteId','nasId','requestKey','sessionId'],properties:{customerId:id,siteId:id,nasId:id,requestKey:id,sessionId:session}}}},async(request,reply)=>{
  if(process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED!=='true')return reply.code(404).send({error:'not_found'});
  if(!await authorize(request,reply,version===2?'radius:grant:v2':'radius:grant'))return;
  const b=request.body;
  try {
   const g=await issueGrant(pool!,b.customerId,b.siteId,b.nasId,b.requestKey,b.sessionId,version);
   return {grantId:g.id,generation:g.generation,reservedBytes:g.reserved_bytes,issuedAt:g.issued_at.toISOString(),deadline:g.deadline.toISOString(),...(version===2?{contractVersion:2,allowanceType:g.allowance_type}:{})};
  } catch(error) {
   if(error instanceof GrantError) return reply.code(409).send({error:error.code});
   return reply.code(503).send({error:'unavailable'});
  }
 });
 app.post<{Body:AccountingBody}>('/internal/v1/radius/accounting',{schema:{body:{type:'object',additionalProperties:false,required:['grantId','siteId','nasId','generation','sessionId','kind'],oneOf:[{required:['clientUpload','clientDownload']},{required:['upload','download']}],properties:{grantId:id,siteId:id,nasId:id,generation:id,sessionId:session,kind:{type:'string',enum:['start','interim','stop']},clientUpload:counter,clientDownload:counter,upload:counter,download:counter}}}},async(request,reply)=>{
  if(!await authorize(request,reply,'radius:account'))return;
  const b=request.body;
  try { return await recordAccounting(pool!,{grantId:b.grantId,siteId:b.siteId,nasId:b.nasId,generation:b.generation,sessionId:b.sessionId,kind:b.kind,...customerCounters(b)}); }
  catch(error) {
   if(error instanceof GrantError) return reply.code(409).send({error:error.code});
   return reply.code(503).send({error:'unavailable'});
  }
 });
 app.post('/internal/v1/radius/reconcile/pending',async(request,reply)=>{
  if(!await authorize(request,reply,'radius:reconcile'))return;
  try {
   // Include previously exhausted metered grants recorded before cutoff requests were persisted.
   const rows=await pool!.query(`UPDATE access_grants SET reconcile_attempted_at=now() WHERE id IN (
     SELECT id FROM access_grants WHERE (state<>'closed' AND (disconnect_requested_at IS NOT NULL OR stop_received_at IS NOT NULL OR
       charged_bytes>=reserved_bytes OR accounting_anomaly OR deadline<=now() OR COALESCE(last_accounting_at,issued_at)<now()-interval '3 minutes')) OR id IN (SELECT grant_id FROM network_account_holds)
     ORDER BY reconcile_attempted_at NULLS FIRST,issued_at LIMIT 50 FOR UPDATE SKIP LOCKED)
     RETURNING id AS "grantId",site_id AS "siteId",nas_id AS "nasId",generation,accounting_session_id AS "sessionId",request_key AS "credentialId",issued_at AS "issuedAt",
       -- Selected only because accounting went quiet: the router is asked first
       -- whether the session is still there, so a WAN or RADIUS outage does not
       -- disconnect customers who are still online.
       (state<>'uncertain' AND disconnect_requested_at IS NULL AND stop_received_at IS NULL AND NOT accounting_anomaly
         AND NOT COALESCE(charged_bytes>=reserved_bytes,false) AND deadline>now()
         AND id NOT IN (SELECT grant_id FROM network_account_holds)) AS "staleOnly"`);
   return {grants:rows.rows};
  }catch{return reply.code(503).send({error:'unavailable'});}
 });
 app.post<{Body:AbsenceEvidence}>('/internal/v1/radius/reconcile',{schema:{body:{type:'object',additionalProperties:false,
  required:['grantId','siteId','nasId','generation','sessionId','observationId','observedAt','credentialRevokedAt','absent'],
  properties:{grantId:id,siteId:id,nasId:id,generation:id,sessionId:session,observationId:id,observedAt:{type:'string',format:'date-time'},credentialRevokedAt:{type:'string',format:'date-time'},absent:{type:'boolean'}}}}},async(request,reply)=>{
  if(!await authorize(request,reply,'radius:reconcile'))return;
  try{return await reconcileGrant(pool!,request.body);}catch(error){return reply.code(error instanceof GrantError?409:503).send({error:error instanceof GrantError?error.code:'unavailable'});}
 });
 app.post<{Body:{siteId:string;nasId:string}}>('/internal/v1/radius/restart',{schema:{body:{type:'object',additionalProperties:false,required:['siteId','nasId'],properties:{siteId:id,nasId:id}}}},async(request,reply)=>{
  if(!await authorize(request,reply,'radius:account'))return;
  try{return await markNasRestart(pool!,request.body.siteId,request.body.nasId);}catch{return reply.code(503).send({error:'unavailable'});}
 });
}
