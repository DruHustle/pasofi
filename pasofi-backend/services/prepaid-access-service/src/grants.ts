import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import {timeOnlyNetworkSiteEnabled} from './time-only-policy.js';
import {rowCounters} from './accounting.js';

export type AccessContractVersion=1|2;
export type AllowanceType='metered'|'time_only';

// Only the authenticated network boundary may invoke these domain functions.
const maxSessionSeconds = 86400;
// RouterOS enforces Mikrotik-Total-Limit from counters it samples, so the final
// Stop can exceed the reservation by a few seconds of traffic. An overrun up to
// this bound is settled at the reservation (never debited to a later bundle)
// without operator review; larger overruns still require review.
export const quotaOverrunToleranceBytes = 64n*1024n*1024n;
// A grant whose Stop never arrived (lost packet, power cut, router reboot) closes
// at its last recorded counters once the credential has been fenced and the
// router has reported the session absent for this long without any accounting.
export const settlementQuietMs = 120_000;
// The same, when something newer than the last accounting says the session is
// over: its router reported a restart, or its own phone asked to come back.
// RouterOS sends a Stop three times, 3 s apart, then gives up. So the router must
// have reported the session absent for this long before its Stop counts as lost.
export const endedQuietMs = 15_000;
// Inbound EcoCash vouchers currently originate only from simulated credits.
// Their redeemed entitlements cannot authorize a router session, even on replay.
const networkSource = `NOT EXISTS (SELECT 1 FROM issued_vouchers v
  WHERE v.id=e.source_voucher_id AND v.ecocash_credit_id IS NOT NULL)`;
// The RADIUS authority subtracts 30 seconds before sending Session-Timeout.
// A new reservation needs at least one whole usable second after this margin.
const allowanceAvailable = `(e.allowance_type='time_only' OR e.consumed_bytes<e.byte_limit)`;
const canStartSession = `e.revoked_at IS NULL AND ${allowanceAvailable} AND
  ((e.activated_at IS NULL AND e.start_by>=statement_timestamp() AND e.validity_seconds>=31)
    OR e.activated_at+make_interval(secs=>e.validity_seconds)>=statement_timestamp()+interval '31 seconds')`;

export function selectNetworkEntitlement(client:PoolClient, customerId:string, siteId:string) {
  return client.query(`SELECT id,allowance_type,phones,added_at,activated_at FROM purchase_entitlements e WHERE e.customer_id=$1 AND ${networkSource} AND ${canStartSession}
    AND NOT EXISTS(SELECT 1 FROM issued_vouchers v JOIN bench_voucher_issues b ON b.id=v.bench_issue_id
      WHERE v.id=e.source_voucher_id AND b.site_id<>$2::uuid)
    ORDER BY (e.activated_at IS NULL),e.purchased_at,e.id LIMIT 1 FOR SHARE`,[customerId,siteId]);
}
export class GrantError extends Error { constructor(public readonly code: string,public readonly phones?:number) { super(code); } }
/** `learn` stores which phone and window a connection belongs to, `on` lets several phones use one bundle. */
export type PhonesMode='off'|'learn'|'on';
export function phonesMode(value=process.env.PASOFI_PHONES_PER_BUNDLE):PhonesMode {
  if(value===undefined||value==='')return 'off';
  if(value==='off'||value==='learn'||value==='on')return value;
  throw new Error('invalid_phones_per_bundle_setting');
}
export type Origin={phoneKey?:string;windowKey?:string};
/** The connection is over for the router and for the books. It does not take a place any more. */
export const takesPlace=(grant:QueryResultRow)=>!stopAgrees(grant);
export const ofPhone=(priorKeys:string[],phoneKey?:string)=>(grant:QueryResultRow)=>
  priorKeys.includes(grant.request_key)||!!phoneKey&&Buffer.isBuffer(grant.phone_key)&&grant.phone_key.toString('hex')===phoneKey;
// A queued bundle cannot start while an earlier one is current, so its start-by
// window must not run out in the meantime. When a bundle activates, every other
// unexpired, unactivated bundle of the customer keeps its full start window from
// the moment the activated bundle's validity ends. Call it only when a bundle
// activates, not on every session: start_by already includes earlier extensions,
// so a window measured from it is capped at the longest one PasoFi sells.
export async function extendQueuedStartBy(client:PoolClient, activatedEntitlementId:string) {
  await client.query(`UPDATE purchase_entitlements q
    SET start_by=a.activated_at+make_interval(secs=>a.validity_seconds)+LEAST(q.start_by-q.purchased_at,interval '30 days')
    FROM purchase_entitlements a
    WHERE a.id=$1 AND a.activated_at IS NOT NULL AND q.customer_id=a.customer_id AND q.id<>a.id
      AND q.activated_at IS NULL AND q.revoked_at IS NULL AND q.start_by>=statement_timestamp()
      AND q.start_by<a.activated_at+make_interval(secs=>a.validity_seconds)+LEAST(q.start_by-q.purchased_at,interval '30 days')`,[activatedEntitlementId]);
}
// Check the next entitlement after normal FIFO selection. Legacy requests must
// never skip an unsupported bundle and activate a different purchase instead.
export function requireNetworkAllowance(allowanceType:unknown,version:AccessContractVersion,siteId:string) {
  if(version!==1&&version!==2)throw new GrantError('invalid_access_contract');
  if(allowanceType!=='metered'&&allowanceType!=='time_only')throw new GrantError('invalid_allowance');
  if(allowanceType==='time_only') {
    if(version!==2)throw new GrantError('upgrade_required');
    if(!timeOnlyNetworkSiteEnabled(siteId))throw new GrantError('time_only_unavailable');
  }
}
export async function transaction<T>(pool:Pool, work:(client:PoolClient)=>Promise<T>):Promise<T> {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
// Callers lock the customer, entitlement and any pending grant before checking.
// Use the current clock so waiting on a lock cannot extend an expiring bundle.
export async function networkAccessEligible(client:PoolClient, customerId:string, entitlementId:string, grantId:string|null, credentialExpiresAt:string|null = null,version:AccessContractVersion=1) {
  const result = await client.query(`SELECT 1 FROM purchase_entitlements e
    WHERE e.id=$1 AND e.customer_id=$2 AND ${networkSource} AND e.revoked_at IS NULL AND ${allowanceAvailable}
      AND (e.allowance_type='metered' OR $5::integer=2)
      AND ((e.activated_at IS NULL AND e.start_by>=clock_timestamp())
        OR e.activated_at+make_interval(secs=>e.validity_seconds)>clock_timestamp())
      AND ($3::uuid IS NOT NULL OR (${canStartSession}))
      AND NOT EXISTS (SELECT 1 FROM network_account_holds WHERE customer_id=$2)
      AND ($3::uuid IS NULL OR EXISTS (
        SELECT 1 FROM access_grants g WHERE g.id=$3 AND g.customer_id=$2 AND g.entitlement_id=e.id
          AND g.state='pending' AND g.deadline>clock_timestamp()
          AND g.disconnect_requested_at IS NULL AND g.stop_received_at IS NULL
          AND g.credential_fenced_at IS NULL AND g.absent_verified_at IS NULL
          AND g.accounting_started_at IS NULL AND g.last_accounting_at IS NULL AND NOT g.accounting_anomaly
          AND g.access_contract_version=$5 AND g.allowance_type=e.allowance_type
          AND g.charged_bytes=0 AND ((g.allowance_type='time_only' AND g.reserved_bytes IS NULL)
            OR (g.allowance_type='metered' AND g.reserved_bytes IS NOT NULL AND (g.shared OR g.reserved_bytes<=e.byte_limit-e.consumed_bytes)))))
      AND ($4::timestamptz IS NULL OR $4::timestamptz>clock_timestamp())`,
    [entitlementId,customerId,grantId,credentialExpiresAt,version]);
  return result.rowCount===1;
}
/** `priorKeys`: the request keys of the same phone's earlier sign-ins at this router. */
export async function issueGrant(pool:Pool, customerId:string, siteId:string, nasId:string, requestKey:string, sessionId:string,version:AccessContractVersion=1,priorKeys:string[]=[],origin:Origin={}) {
  return transaction(pool, client => issueGrantWithin(client,customerId,siteId,nasId,requestKey,sessionId,version,priorKeys,origin));
}
/** The same inside the caller's transaction, which must end when this throws. */
export async function issueGrantWithin(client:PoolClient, customerId:string, siteId:string, nasId:string, requestKey:string, sessionId:string,version:AccessContractVersion,priorKeys:string[]=[],origin:Origin={}) {
  if(typeof sessionId!=='string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionId)) throw new GrantError('invalid_session');
  if(version!==1&&version!==2)throw new GrantError('invalid_access_contract');
  try {
    // Serialize even when there is no entitlement row yet; row locks alone cannot
    // protect against two first grants for the same customer.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',[customerId]);
    if((await client.query('SELECT 1 FROM network_account_holds WHERE customer_id=$1',[customerId])).rowCount) throw new GrantError('accounting_review_required');
    const replay=await client.query(`SELECT g.id,g.generation,g.site_id,g.nas_id,g.accounting_session_id,LEAST(g.reserved_bytes,e.byte_limit-e.consumed_bytes)::bigint::text AS reserved_bytes,e.phones,g.issued_at,g.deadline,g.entitlement_id,g.allowance_type,g.access_contract_version,
        COALESCE(e.activated_at,g.issued_at)+make_interval(secs=>e.validity_seconds) AS ends_at
      FROM access_grants g JOIN purchase_entitlements e ON e.id=g.entitlement_id
      WHERE g.customer_id=$1 AND g.request_key=$2 FOR UPDATE OF g FOR SHARE OF e`,[customerId,requestKey]);
    if(replay.rowCount) {
      const grant=replay.rows[0];
      if(grant.site_id!==siteId || grant.nas_id!==nasId || grant.accounting_session_id!==sessionId) throw new GrantError('idempotency_conflict');
      if(grant.access_contract_version!==version)throw new GrantError('idempotency_conflict');
      requireNetworkAllowance(grant.allowance_type,version,siteId);
      // An Access-Request retry can recover a lost initial reply. Once accounting
      // starts, sending the original byte limit again could reset the NAS quota.
      if(!await networkAccessEligible(client,customerId,grant.entitlement_id,grant.id,null,version)) throw new GrantError('grant_not_replayable');
      return {id:grant.id,generation:grant.generation,site_id:grant.site_id,nas_id:grant.nas_id,reserved_bytes:grant.reserved_bytes,issued_at:grant.issued_at,deadline:grant.deadline,allowance_type:grant.allowance_type,access_contract_version:grant.access_contract_version,ends_at:grant.ends_at,phones:grant.phones};
    }
    const existing=(await client.query("SELECT * FROM access_grants WHERE customer_id=$1 AND state <> 'closed' FOR UPDATE",[customerId])).rows;
    // The phone may have come back by its address while the website already held
    // these sign-in details. The router ends that connection before it uses them.
    const mode=phonesMode(),shared=mode==='on'&&!!origin.phoneKey;
    const mine=shared?existing.filter(ofPhone(priorKeys,origin.phoneKey)):existing;
    // Contradictory counters of this phone's earlier connection stay with a person, without holding up a new bundle.
    if(!mine.every(grant=>(shared||priorKeys.includes(grant.request_key)) && stopAgrees(grant) || shared&&grant.accounting_anomaly)) throw new GrantError('session_pending_or_active');
    await closeStopped(client,mine.filter(stopAgrees));
    const chosen=await selectNetworkEntitlement(client,customerId,siteId);
    if(!chosen.rowCount) throw new GrantError('no_usable_entitlement');
    requireNetworkAllowance(chosen.rows[0].allowance_type,version,siteId);
    const phones:number=chosen.rows[0].phones;
    if(shared) {
      if(mine.some(grant=>grant.accounting_anomaly&&grant.entitlement_id===chosen.rows[0].id)) throw new GrantError('accounting_review_required');
      const others=existing.filter(grant=>!mine.includes(grant)&&grant.entitlement_id===chosen.rows[0].id);
      if(others.filter(takesPlace).length>=phones) throw new GrantError('phones_in_use',phones);
      // Its rules from now on are those of a shared bundle, also for connections from before.
      if(others.some(grant=>!grant.shared)) await client.query("UPDATE access_grants SET shared=true WHERE entitlement_id=$1 AND state<>'closed'",[chosen.rows[0].id]);
    }
    // octet_labels_reversed keeps its default (true) on purpose. The release
    // before migration 052 stores and compares counters in those labels, so an
    // open session survives a rollback without a second charge.
    // Recheck on a fresh statement clock after acquiring the entitlement lock.
    // An expiring bundle must not leave a reservation the router cannot accept.
    const result=await client.query(`INSERT INTO access_grants
      (id,customer_id,entitlement_id,site_id,nas_id,request_key,generation,state,reserved_bytes,issued_at,deadline,accounting_session_id,allowance_type,access_contract_version,phone_key,window_key,shared)
      SELECT $1,e.customer_id,e.id,$3,$4,$5,$6,'pending',CASE WHEN e.allowance_type='time_only' THEN NULL ELSE e.byte_limit-e.consumed_bytes END,statement_timestamp(),
        LEAST(COALESCE(e.activated_at,(SELECT min(g.issued_at) FROM access_grants g WHERE g.entitlement_id=e.id AND g.state<>'closed'),statement_timestamp())+make_interval(secs=>e.validity_seconds),
          statement_timestamp()+make_interval(secs=>$8)), $7,e.allowance_type,$9,$10,$11,$12
      FROM purchase_entitlements e WHERE e.id=$2 AND ${networkSource} AND ${canStartSession}
      RETURNING id,generation,site_id,nas_id,reserved_bytes::text,issued_at,deadline,allowance_type,access_contract_version,
        (SELECT COALESCE(e.activated_at,issued_at)+make_interval(secs=>e.validity_seconds) FROM purchase_entitlements e WHERE e.id=entitlement_id) AS ends_at,
        (SELECT e.phones FROM purchase_entitlements e WHERE e.id=entitlement_id) AS phones`,
      [randomUUID(),chosen.rows[0].id,siteId,nasId,requestKey,randomUUID(),sessionId,maxSessionSeconds,version,
       mode!=='off'&&origin.phoneKey?Buffer.from(origin.phoneKey,'hex'):null,mode!=='off'&&origin.windowKey?Buffer.from(origin.windowKey,'hex'):null,shared]);
    if(!result.rowCount) throw new GrantError('no_usable_entitlement');
    return result.rows[0];
  } catch(error) {
    if(typeof error==='object' && error!==null && 'constraint' in error && error.constraint==='one_live_grant_per_nas_session') throw new GrantError('nas_session_in_use');
    throw error;
  }
}
export type TrustedAccounting = { grantId:string; siteId:string; nasId:string; generation:string; sessionId:string; upload:bigint; download:bigint; kind:'start'|'interim'|'stop';
  /** The router's own Disconnect button ended this session. */
  customerEnded?:boolean };
export async function recordAccounting(pool:Pool, event:TrustedAccounting) {
  const maximum=(1n<<64n)-1n;
  if(typeof event.sessionId!=='string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(event.sessionId)) throw new GrantError('invalid_session');
  if(!['start','interim','stop'].includes(event.kind)) throw new GrantError('invalid_kind');
  if(typeof event.upload!=='bigint' || typeof event.download!=='bigint') throw new GrantError('invalid_counters');
  if(event.upload<0n || event.download<0n || event.upload>maximum || event.download>maximum) throw new GrantError('invalid_counters');
  return transaction(pool, async client => {
    const owner=await client.query('SELECT customer_id FROM access_grants WHERE id=$1',[event.grantId]);
    if(!owner.rowCount) throw new GrantError('unknown_grant');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[owner.rows[0].customer_id]);
    const rows=await client.query('SELECT *,reserved_bytes::text AS reserved,charged_bytes::text AS charged,upload_high::text AS upload,download_high::text AS download FROM access_grants WHERE id=$1 FOR UPDATE',[event.grantId]);
    if(!rows.rowCount) throw new GrantError('unknown_grant');
    const grant=rows.rows[0];
    if(grant.site_id!==event.siteId || grant.nas_id!==event.nasId || grant.generation!==event.generation) throw new GrantError('grant_context_mismatch');
    if(!grant.accounting_session_id || grant.accounting_session_id!==event.sessionId) throw new GrantError('session_mismatch');
    // Kept on every path below: a Stop that arrives after an early close still
    // says that the customer wanted to be offline.
    if(event.kind==='stop' && event.customerEnded) await client.query('UPDATE access_grants SET customer_ended_at=COALESCE(customer_ended_at,now()) WHERE id=$1',[grant.id]);
    // Compare and store in this grant's own labels so an open session keeps
    // monotonic per-direction high-water marks across the direction fix.
    if(typeof grant.octet_labels_reversed!=='boolean') throw new Error('grant_direction_labels_missing');
    const seen=rowCounters({upload:event.upload,download:event.download},grant.octet_labels_reversed);
    // A lost Accounting-Start must not leave a live session unbilled: the first
    // Interim or Stop for this exact grant context starts it at the issue time.
    const implicitStart=!grant.accounting_started_at && event.kind!=='start';
    // The RADIUS adapter sends zero counters on Start. A retransmission for
    // this same session is no new usage or evidence that it is still online.
    if(grant.accounting_started_at && event.kind==='start' && seen.upload===0n && seen.download===0n) {
      return {state:grant.state,chargedBytes:grant.charged};
    }
    const oldUp=BigInt(grant.upload), oldDown=BigInt(grant.download);
    const bundle=(await client.query(`SELECT phones,allowance_type,(byte_limit-consumed_bytes)::text AS left
      FROM purchase_entitlements e WHERE e.id=$1 FOR UPDATE`,[grant.entitlement_id])).rows[0];
    const shared=phonesMode()==='on'||grant.shared;
    // RADIUS runs over UDP: an Interim can arrive after the Stop that overtook
    // it. Counters at or below the Stop's add nothing and contradict nothing.
    if(event.kind==='interim' && grant.state!=='closed' && grant.stop_received_at &&
      seen.upload<=BigInt(grant.stop_upload) && seen.download<=BigInt(grant.stop_download)) {
      return {state:grant.state,chargedBytes:grant.charged};
    }
    if(grant.state==='closed') {
      if(seen.upload>oldUp || seen.download>oldDown) {
        const late=JSON.stringify({upload:seen.upload.toString(),download:seen.download.toString()});
        if(shared) {
          const first=event.kind==='stop'&&!grant.stop_received_at&&!grant.accounting_anomaly&&seen.upload>=oldUp&&seen.download>=oldDown;
          const more=(seen.upload>oldUp?seen.upload-oldUp:0n)+(seen.download>oldDown?seen.download-oldDown:0n);
          const charge=!first?0n:bundle.allowance_type==='time_only'?more:[more,BigInt(grant.reserved)-BigInt(grant.charged),BigInt(bundle.left)].reduce((a,b)=>a<b?a:b);
          if(first&&!grant.accounting_started_at) {
            await client.query('UPDATE access_grants SET accounting_started_at=now() WHERE id=$1',[grant.id]);
            const activated=await client.query('UPDATE purchase_entitlements SET activated_at=$2 WHERE id=$1 AND activated_at IS NULL',[grant.entitlement_id,grant.issued_at]);
            if(activated.rowCount) await extendQueuedStartBy(client,grant.entitlement_id);
          }
          if(charge>0n)await client.query('UPDATE purchase_entitlements SET consumed_bytes=consumed_bytes+$2 WHERE id=$1',[grant.entitlement_id,charge.toString()]);
          await client.query("INSERT INTO grant_reconciliation_events(id,grant_id,kind,observed_at,detail) VALUES($1,$2,'late_usage',now(),$3)",[randomUUID(),grant.id,late]);
          if(first) {
            const settled=await client.query(`UPDATE access_grants SET upload_high=$2,download_high=$3,charged_bytes=charged_bytes+$4,stop_received_at=now(),stop_upload=$2,stop_download=$3,last_accounting_at=now()
              WHERE id=$1 RETURNING state,charged_bytes::text AS "chargedBytes"`,[grant.id,seen.upload.toString(),seen.download.toString(),charge.toString()]);
            await cutEmptyBundle(client,grant.entitlement_id);
            return settled.rows[0];
          }
          await client.query(`UPDATE access_grants SET state='uncertain',accounting_anomaly=true,
            disconnect_requested_at=COALESCE(disconnect_requested_at,now()),absent_verified_at=NULL,closed_at=NULL,last_accounting_at=now() WHERE id=$1`,[grant.id]);
          return {state:'uncertain',chargedBytes:grant.charged};
        }
        // Contradictory traffic after final settlement is an incident, never an
        // ignored packet or a second debit against a newly reserved allowance.
        await client.query(`INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'usage_after_final_stop') ON CONFLICT(customer_id) DO NOTHING`,[grant.customer_id,grant.id]);
        await client.query("UPDATE access_grants SET state='uncertain',accounting_anomaly=true,disconnect_requested_at=COALESCE(disconnect_requested_at,now()) WHERE customer_id=$1 AND state<>'closed' AND NOT shared",[grant.customer_id]);
        // Reopen this exact closed grant even if the customer hold already points
        // at another uncertain session. Retain its original reservation until
        // an operator reconciles final counters; the account hold prevents any
        // new grant while every unresolved physical session is disconnected.
        await client.query(`UPDATE access_grants SET state='uncertain',accounting_anomaly=true,
          disconnect_requested_at=COALESCE(disconnect_requested_at,now()),absent_verified_at=NULL,closed_at=NULL,last_accounting_at=now()
          WHERE id=$1`,[grant.id]);
        await client.query("INSERT INTO grant_reconciliation_events(id,grant_id,kind,observed_at,detail) VALUES($1,$2,'late_usage',now(),$3)",[randomUUID(),grant.id,JSON.stringify({upload:seen.upload.toString(),download:seen.download.toString()})]);
        return {state:'uncertain',chargedBytes:grant.charged};
      }
      return {state:'closed',chargedBytes:grant.charged};
    }
    const up=seen.upload>oldUp?seen.upload:oldUp, down=seen.download>oldDown?seen.download:oldDown;
    const delta=(up-oldUp)+(down-oldDown),available=grant.allowance_type==='time_only'?null:BigInt(grant.reserved)-BigInt(grant.charged);
    const own=available!==null&&delta>available?available:delta,rest=bundle.left===null?null:BigInt(bundle.left);
    const toCharge=rest!==null&&own>rest?rest:own;
    const overrun=grant.allowance_type==='time_only'?0n:up+down-BigInt(grant.reserved);
    const anomaly=seen.upload<oldUp || seen.download<oldDown || (available!==null&&delta>available&&overrun>quotaOverrunToleranceBytes) || (grant.stop_received_at && (seen.upload>BigInt(grant.stop_upload) || seen.download>BigInt(grant.stop_download)));
    const uncertain=grant.state==='uncertain' || anomaly;
    if(event.kind==='start' || implicitStart) {
      if(!grant.accounting_started_at) await client.query('UPDATE access_grants SET accounting_started_at=now() WHERE id=$1',[grant.id]);
      // Conservative if Accounting-Start arrives late: a successful connection
      // starts validity no later than the original grant issue time.
      const activated=await client.query('UPDATE purchase_entitlements SET activated_at=$2 WHERE id=$1 AND activated_at IS NULL',[grant.entitlement_id,grant.issued_at]);
      if(activated.rowCount) await extendQueuedStartBy(client,grant.entitlement_id);
    }
    if(toCharge>0n) await client.query('UPDATE purchase_entitlements SET consumed_bytes=consumed_bytes+$2 WHERE id=$1',[grant.entitlement_id,toCharge.toString()]);
    // A Stop remains reserved until independent router absence is recorded.
    const state=uncertain || event.kind==='stop'?'uncertain':event.kind==='start'||implicitStart?'active':grant.state;
    const updated=await client.query(`UPDATE access_grants SET upload_high=$2,download_high=$3,charged_bytes=charged_bytes+$4,state=$5,
      disconnect_requested_at=CASE WHEN reserved_bytes IS NOT NULL AND charged_bytes+$4>=reserved_bytes
        THEN COALESCE(disconnect_requested_at,now()) ELSE disconnect_requested_at END,
      last_accounting_at=now(),accounting_anomaly=accounting_anomaly OR $6,
      stop_received_at=CASE WHEN $7 THEN COALESCE(stop_received_at,now()) ELSE stop_received_at END,
      stop_upload=CASE WHEN $7 AND stop_received_at IS NULL THEN $2 ELSE stop_upload END,
      stop_download=CASE WHEN $7 AND stop_received_at IS NULL THEN $3 ELSE stop_download END
      WHERE id=$1 RETURNING state,charged_bytes::text AS "chargedBytes"`,
      [grant.id,up.toString(),down.toString(),toCharge.toString(),state,Boolean(anomaly),event.kind==='stop']);
    // Also when nothing was left to charge: the release before, which knows no shared sum, may have emptied it.
    if(rest!==null&&toCharge>=rest)await cutEmptyBundle(client,grant.entitlement_id);
    return updated.rows[0];
  });
}

/** All phones end together: what one of them used last was everybody's. */
export async function cutEmptyBundle(client:PoolClient,entitlementId:string) {
  await client.query(`UPDATE access_grants g SET disconnect_requested_at=now() FROM purchase_entitlements e
    WHERE e.id=$1 AND g.entitlement_id=e.id AND e.allowance_type='metered' AND e.consumed_bytes>=e.byte_limit
      AND g.state<>'closed' AND g.disconnect_requested_at IS NULL`,[entitlementId]);
}

export type AbsenceEvidence={grantId:string;siteId:string;nasId:string;generation:string;sessionId:string;observationId:string;observedAt:string;credentialRevokedAt:string;absent:boolean};
export async function reconcileGrant(pool:Pool,evidence:AbsenceEvidence) {
  const observed=Date.parse(evidence.observedAt),revoked=Date.parse(evidence.credentialRevokedAt);
  if(!Number.isFinite(observed)||!Number.isFinite(revoked)||revoked>observed) throw new GrantError('invalid_evidence_time');
  return transaction(pool,async client=>{
    const owner=await client.query('SELECT customer_id FROM access_grants WHERE id=$1',[evidence.grantId]);
    if(!owner.rowCount)throw new GrantError('unknown_grant');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[owner.rows[0].customer_id]);
    const result=await client.query('SELECT * FROM access_grants WHERE id=$1 FOR UPDATE',[evidence.grantId]);
    const g=result.rows[0],shared=phonesMode()==='on'||g.shared;
    if(g.site_id!==evidence.siteId||g.nas_id!==evidence.nasId||g.generation!==evidence.generation||g.accounting_session_id!==evidence.sessionId)throw new GrantError('grant_context_mismatch');
    if(observed<g.issued_at.getTime()||revoked<g.issued_at.getTime())throw new GrantError('invalid_evidence_time');
    const previous=await client.query('SELECT grant_id,kind,observed_at,detail FROM grant_reconciliation_events WHERE id=$1',[evidence.observationId]);
    if(previous.rowCount) {
      const p=previous.rows[0];
      if(p.grant_id!==g.id||p.kind!==(evidence.absent?'absent':'present')||p.observed_at.getTime()!==observed||Date.parse(p.detail.credentialRevokedAt)!==revoked)throw new GrantError('evidence_conflict');
      const hold=await client.query('SELECT 1 FROM network_account_holds WHERE customer_id=$1 AND grant_id=$2',[g.customer_id,g.id]);
      if(hold.rowCount||shared&&g.state!=='closed'&&g.accounting_anomaly)return {state:'uncertain',closed:false,reviewRequired:true};
      return {state:g.state,closed:g.state==='closed'};
    }
    // A committed observation can be acknowledged again without refreshing its evidence.
    const now=Date.now();
    if(observed>now+5000||observed<now-60000)throw new GrantError('invalid_evidence_time');
    if(evidence.absent) {
      // Requests may arrive out of order. At the same observation time,
      // positive evidence of a live session takes precedence over absence.
      const present=await client.query(`SELECT 1 FROM grant_reconciliation_events
        WHERE grant_id=$1 AND kind='present' AND observed_at>=$2::timestamptz LIMIT 1`,
        [g.id,evidence.observedAt]);
      if(present.rowCount)throw new GrantError('superseded_observation');
    }
    await client.query('INSERT INTO grant_reconciliation_events(id,grant_id,kind,observed_at,detail) VALUES($1,$2,$3,$4,$5)',[evidence.observationId,g.id,evidence.absent?'absent':'present',evidence.observedAt,JSON.stringify({credentialRevokedAt:evidence.credentialRevokedAt})]);
    if(g.state==='closed') {
      // A router sighting at or after the absence used to close this grant is
      // contradictory physical evidence, even when accounting totals did not
      // increase. Never silently clear the proof and allow a newer session.
      if(!evidence.absent) {
        if(!g.absent_verified_at || observed>=g.absent_verified_at.getTime()) {
          if(!shared) {
          await client.query(`INSERT INTO network_account_holds(customer_id,grant_id,reason)
            VALUES($1,$2,'session_present_after_closure') ON CONFLICT(customer_id) DO NOTHING`,[g.customer_id,g.id]);
          await client.query(`UPDATE access_grants SET state='uncertain',accounting_anomaly=true,
            disconnect_requested_at=COALESCE(disconnect_requested_at,now())
            WHERE customer_id=$1 AND state<>'closed' AND NOT shared`,[g.customer_id]);
          }
          // Reopen this exact grant for reconciliation as well. A customer may
          // already have a hold tied to a different grant; ON CONFLICT above
          // must not leave this newly observed router session invisible to the
          // disconnect worker merely because the account was already held.
          await client.query(`UPDATE access_grants SET state='uncertain',accounting_anomaly=true,
            disconnect_requested_at=COALESCE(disconnect_requested_at,now()),absent_verified_at=NULL,closed_at=NULL
            WHERE id=$1`,[g.id]);
          return {state:'uncertain',closed:false,reviewRequired:true};
        }
        // An out-of-order historical sighting predating the closure is harmless.
        return {state:'closed',closed:true};
      }
      // Older absence receipts must not roll back an already settled proof.
      await client.query(`UPDATE access_grants
        SET credential_fenced_at=GREATEST(credential_fenced_at,$2::timestamptz),
            absent_verified_at=GREATEST(absent_verified_at,$3::timestamptz)
        WHERE id=$1`,[g.id,evidence.credentialRevokedAt,evidence.observedAt]);
      return {state:'closed',closed:true};
    }
    const stopped=evidence.absent && stopAgrees(g) && observed>=g.stop_received_at.getTime();
    // Without a Stop, settle at the recorded high-water counters only when the
    // fenced credential cannot start a new session, the router reports the
    // session absent, and no accounting has arrived for the quiet period, so no
    // delayed Stop or Interim can contradict the settlement. Anomalies and
    // account holds always stay with an operator.
    const lastEvidence=Math.max(g.issued_at.getTime(),g.last_accounting_at?.getTime()??0);
    const held=(await client.query('SELECT 1 FROM network_account_holds WHERE customer_id=$1 AND (NOT $3::boolean OR grant_id=$2)',[g.customer_id,g.id,shared])).rowCount!==0;
    const quiet=(ms:number)=>revoked<=observed-ms && lastEvidence<=observed-ms;
    const overdue=Math.max(g.restart_seen_at?.getTime()??0,g.rejoin_asked_at?.getTime()??0)>lastEvidence;
    const settled=!stopped && evidence.absent && !g.stop_received_at && !g.accounting_anomaly && !held &&
      revoked>=g.issued_at.getTime() && (quiet(settlementQuietMs) ||
        overdue && quiet(endedQuietMs) && await absentFor(client,g.id,observed,endedQuietMs));
    const complete=Boolean(stopped||settled);
    await client.query(`UPDATE access_grants SET credential_fenced_at=$2,absent_verified_at=CASE WHEN $3 THEN $4::timestamptz ELSE NULL END,
      state=CASE WHEN $5 THEN 'closed' ELSE 'uncertain' END,closed_at=CASE WHEN $5 THEN now() ELSE NULL END WHERE id=$1`,
      [g.id,evidence.credentialRevokedAt,evidence.absent,evidence.observedAt,complete]);
    if(complete)await client.query("INSERT INTO grant_reconciliation_events(id,grant_id,kind,observed_at,detail) VALUES($1,$2,'closed',$3,$4)",
      [randomUUID(),g.id,evidence.observedAt,JSON.stringify(stopped?{}:{settlement:g.accounting_started_at?'without_stop':'never_started'})]);
    return {state:complete?'closed':'uncertain',closed:Boolean(complete),reviewRequired:!complete};
  });
}

/** The session's own Stop has arrived and nothing recorded before or after contradicts it. */
export function stopAgrees(g:QueryResultRow):boolean {
  return Boolean(g.accounting_started_at && g.stop_received_at && !g.accounting_anomaly &&
    BigInt(g.stop_upload)===BigInt(g.upload_high) && BigInt(g.stop_download)===BigInt(g.download_high));
}

/**
 * Closes connections of one phone without asking the router: it has reported their
 * end itself (stopAgrees), and the same phone stands at its door again.
 */
export async function closeStopped(client:PoolClient,grants:QueryResultRow[]) {
  for(const grant of grants) {
    await client.query("UPDATE access_grants SET state='closed',closed_at=now(),absent_verified_at=clock_timestamp(),credential_fenced_at=COALESCE(credential_fenced_at,now()) WHERE id=$1",[grant.id]);
    await client.query("INSERT INTO grant_reconciliation_events(id,grant_id,kind,observed_at,detail) VALUES($1,$2,'closed',now(),$3)",[randomUUID(),grant.id,JSON.stringify({settlement:'rejoined'})]);
  }
}

// A session that ended a moment ago may still have its Stop on the way, however
// long ago its last Interim was. Only an earlier absence, with no sighting of the
// session since, shows that it has been over for the whole time.
async function absentFor(client:PoolClient,grantId:string,observed:number,ms:number) {
  return (await client.query(`SELECT 1 FROM grant_reconciliation_events a WHERE a.grant_id=$1 AND a.kind='absent' AND a.observed_at<=$2::timestamptz
    AND NOT EXISTS(SELECT 1 FROM grant_reconciliation_events p WHERE p.grant_id=a.grant_id AND p.kind='present' AND p.observed_at>=a.observed_at) LIMIT 1`,
    [grantId,new Date(observed-ms)])).rowCount!==0;
}

// RouterOS can deliver Accounting-On late, even after people have signed in again,
// and the packet does not say when the restart was. So it only marks the open
// connections. Clean-up asks the router and leaves the sessions that are there.
export async function markNasRestart(pool:Pool,siteId:string,nasId:string) {
  // One connection per statement: two rows of one customer held together would wait
  // for a report that holds them in the other order.
  const rows=(await pool.query("SELECT id FROM access_grants WHERE site_id=$1 AND nas_id=$2 AND state<>'closed'",[siteId,nasId])).rows;
  let affected=0;
  for(const row of rows)affected+=(await pool.query(`WITH marked AS (UPDATE access_grants SET restart_seen_at=clock_timestamp() WHERE id=$1 AND state<>'closed' RETURNING id)
    INSERT INTO grant_reconciliation_events(id,grant_id,kind,observed_at) SELECT $2,id,'nas_restart',now() FROM marked`,[row.id,randomUUID()])).rowCount??0;
  return {affected};
}
