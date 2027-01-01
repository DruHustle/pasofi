import {createHash,randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import type {Pool,PoolClient} from 'pg';
import type {ClientRateLimits} from './client-rate-limits.js';
import {cutEmptyBundle,extendQueuedStartBy,phonesMode,settlementQuietMs} from './grants.js';
import {rowCounters} from './accounting.js';
import {phonesOnlineSql} from './own-phone.js';
import {cardSerialSql} from './voucher-cards.js';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const counter=/^(0|[1-9][0-9]{0,19})$/;
type StaffGuard=(request:FastifyRequest,reply:FastifyReply,roles:Array<'admin'|'agent'|'support'>)=>Promise<{staffId:string}|null>;
type Resolution={expectedVersion:string;finalUpload:string;finalDownload:string;reason:string;evidenceReference:string};
// How many sessions of a customer are not settled yet, a running one included.
// The customer can connect again when this is 0. `customer` is a column or a
// parameter of the surrounding query.
const openSessionsSql=(customer:'g.customer_id'|'$1')=>`(SELECT COUNT(*)::int FROM access_grants o LEFT JOIN network_account_holds oh ON oh.grant_id=o.id WHERE o.customer_id=${customer} AND (o.state<>'closed' OR oh.grant_id IS NOT NULL))`;
const openSessions=async(db:PoolClient,customerId:string):Promise<number>=>(await db.query(`SELECT ${openSessionsSql('$1')} AS open`,[customerId])).rows[0].open;
export class NetworkReviewError extends Error{constructor(public readonly code:string){super(code);}}
export async function resolveNetworkReview(pool:Pool,grantId:string,actorId:string,key:string,input:Resolution){
 if(!uuid.test(grantId)||!uuid.test(actorId)||!uuid.test(key)||!/^\d{1,18}$/.test(input.expectedVersion)||!counter.test(input.finalUpload)||!counter.test(input.finalDownload)||BigInt(input.finalUpload)>(1n<<64n)-1n||BigInt(input.finalDownload)>(1n<<64n)-1n||input.reason.trim().length<10||input.reason.length>500||input.evidenceReference.trim().length<10||input.evidenceReference.length>500)throw new NetworkReviewError('invalid_resolution');
 const hash=createHash('sha256').update(JSON.stringify({grantId,expectedVersion:input.expectedVersion,finalUpload:input.finalUpload,finalDownload:input.finalDownload,reason:input.reason.trim(),evidenceReference:input.evidenceReference.trim()})).digest(),client=await pool.connect();
 try{
  await client.query('BEGIN');const owner=(await client.query('SELECT customer_id FROM access_grants WHERE id=$1',[grantId])).rows[0];if(!owner)throw new NetworkReviewError('not_found');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[owner.customer_id]);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`network-resolution:${actorId}:${key}`]);
  const previous=(await client.query('SELECT r.*,g.charged_bytes::text AS charged FROM network_operator_resolutions r JOIN access_grants g ON g.id=r.grant_id WHERE r.actor_id=$1 AND r.request_key=$2',[actorId,key])).rows[0];
  if(previous){if(!previous.request_hash.equals(hash))throw new NetworkReviewError('idempotency_conflict');const customerOpenSessions=await openSessions(client,owner.customer_id);await client.query('COMMIT');return {state:'closed',grantId:previous.grant_id,chargedBytes:previous.charged,additionalBytes:String(previous.additional_bytes),version:String(previous.resolved_version),customerOpenSessions,replayed:true};}
  const g=(await client.query(`SELECT *,review_version::text AS version,absent_verified_at>=clock_timestamp()-interval '60 seconds' AND absent_verified_at<=clock_timestamp()+interval '5 seconds' AS fresh FROM access_grants WHERE id=$1 FOR UPDATE`,[grantId])).rows[0];
  if(g.version!==input.expectedVersion)throw new NetworkReviewError('stale_review');
  const hold=(await client.query('SELECT grant_id FROM network_account_holds WHERE customer_id=$1 FOR UPDATE',[g.customer_id])).rows[0];
  if(g.state!=='uncertain'&&hold?.grant_id!==g.id)throw new NetworkReviewError('review_not_required');
  // Resolve each independently fenced session under the customer lock. The
  // grant carrying the account hold must be the last one to settle.
  // Where several phones share a bundle only the connection with the hold waits, and only
  // for those of its own bundle: the others of a family stay online during a review.
  const perPhone=phonesMode()==='on'||g.shared;
  if((perPhone?hold?.grant_id===g.id:!hold||hold.grant_id===g.id) && (await client.query("SELECT 1 FROM access_grants WHERE customer_id=$1 AND id<>$2 AND state<>'closed' AND (NOT $4::boolean OR entitlement_id=$3)",[g.customer_id,g.id,g.entitlement_id,perPhone])).rowCount)throw new NetworkReviewError('another_session_unresolved');
  const late=(await client.query("SELECT MAX((detail->>'upload')::numeric)::text AS upload,MAX((detail->>'download')::numeric)::text AS download,MAX(observed_at) AS observed_at FROM grant_reconciliation_events WHERE grant_id=$1 AND kind='late_usage'",[grantId])).rows[0];
  const requiredAt=Math.max(g.issued_at.getTime(),g.last_accounting_at?.getTime()??0,late.observed_at?.getTime()??0);
  if(!g.fresh||!g.absent_verified_at||!g.credential_fenced_at||g.credential_fenced_at.getTime()<g.issued_at.getTime()||g.credential_fenced_at.getTime()>g.absent_verified_at.getTime()||g.absent_verified_at.getTime()<requiredAt)throw new NetworkReviewError('fresh_independent_absence_required');
  // The form and the audit records use the customer's direction. Compare with
  // and store into the grant's own labels (see migration 052).
  if(typeof g.octet_labels_reversed!=='boolean')throw new Error('grant_direction_labels_missing');
  const finalUpload=BigInt(input.finalUpload),finalDownload=BigInt(input.finalDownload);
  const {upload:up,download:down}=rowCounters({upload:finalUpload,download:finalDownload},g.octet_labels_reversed),observedUp=BigInt(g.upload_high)>BigInt(late.upload??0)?BigInt(g.upload_high):BigInt(late.upload??0),observedDown=BigInt(g.download_high)>BigInt(late.download??0)?BigInt(g.download_high):BigInt(late.download??0),total=up+down;
  const timeOnly=g.allowance_type==='time_only';
  if(up<observedUp||down<observedDown||total<BigInt(g.charged_bytes))throw new NetworkReviewError('final_usage_not_bounded');
  const entitlement=(await client.query('SELECT consumed_bytes::text,byte_limit::text,allowance_type,activated_at FROM purchase_entitlements WHERE id=$1 FOR UPDATE',[g.entitlement_id])).rows[0];
  if(!entitlement||entitlement.allowance_type!==g.allowance_type)throw new NetworkReviewError('final_usage_not_bounded');
  let charge = total;
  if(!timeOnly){
   // The most this session can still debit: its own reservation, and what the
   // bundle has left if a later session has used it since.
   const reserved=BigInt(g.reserved_bytes),left=BigInt(g.charged_bytes)+BigInt(entitlement.byte_limit)-BigInt(entitlement.consumed_bytes);
   const limit=reserved<left?reserved:left;
   if(total>limit){
    // An operator may accept usage beyond that limit only at exactly the
    // counters PasoFi recorded, and only when no more can arrive: the router
    // sent its Stop, or accounting has been quiet for the settlement period.
    // The raw counts stay in the audit and the excess is never debited to a
    // later bundle. Without this, the customer could never connect again.
    const settled=g.stop_received_at||g.absent_verified_at.getTime()-requiredAt>=settlementQuietMs;
    if(!g.accounting_started_at||!settled||up!==observedUp||down!==observedDown)throw new NetworkReviewError('final_usage_not_bounded');
    charge=limit;
   }
  }
  const delta=charge-BigInt(g.charged_bytes);
  await client.query('UPDATE purchase_entitlements SET consumed_bytes=consumed_bytes+$2,activated_at=CASE WHEN $3::boolean THEN COALESCE(activated_at,$4) ELSE activated_at END WHERE id=$1',[g.entitlement_id,delta.toString(),total>0n,g.issued_at]);
  if(total>0n&&!entitlement.activated_at)await extendQueuedStartBy(client,g.entitlement_id);
  const closed=(await client.query("UPDATE access_grants SET state='closed',closed_at=COALESCE(closed_at,now()),upload_high=$2,download_high=$3,charged_bytes=$4 WHERE id=$1 RETURNING review_version::text AS version",[grantId,up.toString(),down.toString(),charge.toString()])).rows[0];
  // The other phones may still be online with what this one has now used up.
  await cutEmptyBundle(client,g.entitlement_id);
  await client.query('DELETE FROM network_account_holds WHERE customer_id=$1 AND grant_id=$2',[g.customer_id,grantId]);
  await client.query('INSERT INTO network_operator_resolutions(id,actor_id,request_key,grant_id,request_hash,previous_version,resolved_version,final_upload,final_download,additional_bytes,reason,evidence_reference) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',[randomUUID(),actorId,key,grantId,hash,input.expectedVersion,closed.version,finalUpload.toString(),finalDownload.toString(),delta.toString(),input.reason.trim(),input.evidenceReference.trim()]);
  await client.query("INSERT INTO grant_reconciliation_events(id,grant_id,kind,observed_at,detail) VALUES($1,$2,'operator_resolution',now(),$3)",[randomUUID(),grantId,JSON.stringify({actorId,requestId:key,previousVersion:input.expectedVersion,finalUpload:finalUpload.toString(),finalDownload:finalDownload.toString(),additionalBytes:delta.toString(),reason:input.reason.trim(),evidenceReference:input.evidenceReference.trim()})]);
  const customerOpenSessions=await openSessions(client,g.customer_id);
  await client.query('COMMIT');return {state:'closed',grantId,chargedBytes:charge.toString(),additionalBytes:delta.toString(),version:closed.version,customerOpenSessions,replayed:false};
 }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
export function registerNetworkAdmin(app:FastifyInstance,pool:Pool|null,staff:StaffGuard,limits?:ClientRateLimits){
 // The service passes per-staff-session limits; direct test registrations keep a per-address limit.
 const resolveLimit=limits?{onRequest:limits.staff(15)}:{config:{rateLimit:{max:15,timeWindow:'1 minute'}}};
 app.get('/v1/admin/network/connections', async (request, reply) => {
  if (!await staff(request, reply, ['admin'])) return;
  if (!pool) return reply.code(503).send({error:'unavailable'});
  try {
   // With several phones per bundle a row also says how many of them are online. It names no customer.
   const phones=phonesMode()==='on'?`(SELECT b.phones FROM purchase_entitlements b WHERE b.id=g.entitlement_id) AS "phonesAllowed",${phonesOnlineSql('o.entitlement_id=g.entitlement_id')} AS "phonesOnline",`:'';
   const result = await pool.query(`
    SELECT g.id,${phones}s.name AS "siteName",g.accounting_started_at AS "startedAt",
      g.last_accounting_at AS "lastAccountingAt",g.charged_bytes::text AS "chargedBytes",
      COALESCE(g.last_accounting_at,g.accounting_started_at) >= now()-interval '3 minutes' AS "recent"
    FROM access_grants g LEFT JOIN sales_locations s ON s.id=g.site_id
    WHERE g.state='active' AND g.accounting_started_at IS NOT NULL AND g.stop_received_at IS NULL
    ORDER BY COALESCE(g.last_accounting_at,g.accounting_started_at) DESC,g.id LIMIT 101`);
   return {connections:result.rows.slice(0, 100),truncated:result.rows.length>100};
  } catch {
   return reply.code(503).send({error:'unavailable'});
  }
 });
 // One customer's sessions stand together, in the order in which they can be
 // settled: the one that carries the hold is last (see resolveNetworkReview).
 app.get('/v1/admin/network/reviews',{schema:{querystring:{type:'object',additionalProperties:false,properties:{limit:{type:'integer',minimum:1,maximum:100,default:50},offset:{type:'integer',minimum:0,maximum:1000000,default:0}}}}},async(request,reply)=>{const actor=await staff(request,reply,['admin']);if(!actor)return;const q=request.query as {limit:number;offset:number};try{
  // With several phones per bundle a review concerns one phone; the others stay online.
  const others=phonesMode()==='on'?`,${phonesOnlineSql('o.customer_id=g.customer_id AND o.id<>g.id')} AS "otherPhonesOnline"`:'';
  const rows=await pool!.query(`SELECT g.id,g.customer_id AS "customerId",g.site_id AS "siteId",g.nas_id AS "nasId",g.state,g.review_version::text AS version,GREATEST(g.upload_high,COALESCE((SELECT MAX((e.detail->>'upload')::numeric) FROM grant_reconciliation_events e WHERE e.grant_id=g.id AND e.kind='late_usage'),0))::text AS "uploadHigh",GREATEST(g.download_high,COALESCE((SELECT MAX((e.detail->>'download')::numeric) FROM grant_reconciliation_events e WHERE e.grant_id=g.id AND e.kind='late_usage'),0))::text AS "downloadHigh",g.charged_bytes::text AS "chargedBytes",g.reserved_bytes::text AS "reservedBytes",g.allowance_type AS "allowanceType",g.access_contract_version AS "accessContractVersion",g.absent_verified_at AS "absentVerifiedAt",g.credential_fenced_at AS "credentialFencedAt",g.accounting_anomaly AS "accountingAnomaly",g.octet_labels_reversed AS "labelsReversed",COALESCE(h.reason,'usage_requires_reconciliation') AS reason,p.bundle_id AS "bundleId",p.purchased_at AS "purchasedAt",i.number AS "invoiceNumber",${cardSerialSql('v.sale_id')} AS "cardSerial",${openSessionsSql('g.customer_id')} AS "customerOpenSessions"${others} FROM access_grants g LEFT JOIN network_account_holds h ON h.grant_id=g.id LEFT JOIN purchase_entitlements p ON p.id=g.entitlement_id LEFT JOIN issued_vouchers v ON v.id=p.source_voucher_id LEFT JOIN paid_invoices i ON i.order_id=p.order_id OR i.sale_id=v.sale_id WHERE g.state='uncertain' OR h.customer_id IS NOT NULL ORDER BY MIN(g.issued_at) OVER (PARTITION BY g.customer_id),g.customer_id,(h.grant_id IS NOT NULL),g.issued_at,g.id LIMIT $1 OFFSET $2`,[q.limit+1,q.offset]);const hasMore=rows.rows.length>q.limit;return {reviews:rows.rows.slice(0,q.limit).map(({allowanceType,accessContractVersion,labelsReversed,...legacy})=>({...legacy,...(labelsReversed?{uploadHigh:legacy.downloadHigh,downloadHigh:legacy.uploadHigh}:{}),...(accessContractVersion===2?{allowanceType,accessContractVersion}:{})})),hasMore,nextOffset:hasMore?q.offset+q.limit:null};}catch{return reply.code(503).send({error:'unavailable'});}});
 app.post<{Params:{id:string};Body:Resolution}>('/v1/admin/network/reviews/:id/resolve',{...resolveLimit,schema:{body:{type:'object',additionalProperties:false,required:['expectedVersion','finalUpload','finalDownload','reason','evidenceReference'],properties:{expectedVersion:{type:'string',pattern:'^[0-9]{1,18}$'},finalUpload:{type:'string',pattern:'^(0|[1-9][0-9]{0,19})$'},finalDownload:{type:'string',pattern:'^(0|[1-9][0-9]{0,19})$'},reason:{type:'string',minLength:10,maxLength:500},evidenceReference:{type:'string',minLength:10,maxLength:500}}}}},async(request,reply)=>{const actor=await staff(request,reply,['admin']);if(!actor)return;const key=request.headers['idempotency-key'];if(typeof key!=='string'||!uuid.test(key))return reply.code(400).send({error:'invalid_idempotency_key'});try{return await resolveNetworkReview(pool!,request.params.id,actor.staffId,key,request.body);}catch(error){return reply.code(error instanceof NetworkReviewError?(error.code==='not_found'?404:error.code==='invalid_resolution'?400:409):503).send({error:error instanceof NetworkReviewError?error.code:'unavailable'});}});
}
