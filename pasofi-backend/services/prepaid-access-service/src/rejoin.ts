import type {Pool,PoolClient} from 'pg';
import {GrantError,closeStopped,issueGrantWithin,requireNetworkAllowance,selectNetworkEntitlement,stopAgrees,transaction,type AccessContractVersion} from './grants.js';

/** Why a phone that asks by its Wi-Fi address is not let in. The router's pages know these words. */
export type Refusal='used-up'|'next'|'paused'|'wait'|'none'|'review';
export type Rejoin={
  customerId:string;siteId:string;nasId:string;requestKey:string;sessionId:string;contractVersion:AccessContractVersion;
  /** A person pressed the button. Without it the phone asks by itself. */
  tap:boolean;
  /** The request keys of this phone's earlier sign-ins at this router. */
  priorKeys:string[];
};
type Grant=Awaited<ReturnType<typeof issueGrantWithin>>;

/**
 * A phone that was connected before asks to come back online. The network service
 * vouches for the phone. `standing` says whether the customer still has an open
 * session, and throws when nobody can tell.
 */
export async function rejoin(pool:Pool,ask:Rejoin,standing:(customerId:string)=>Promise<boolean>):Promise<{grant:Grant}|{refused:Refusal}> {
  let open:boolean;
  try { open=await standing(ask.customerId); } catch { return {refused:'wait'}; }
  if(!open) return {refused:'none'};
  try { return await transaction(pool,client=>decide(client,ask)); }
  catch(error) {
    if(!(error instanceof GrantError)) throw error;
    // The router's session number still belongs to somebody else's open connection,
    // or this sign-in has already started: clean-up decides, so the phone asks again.
    return {refused:error.code==='nas_session_in_use'||error.code==='grant_not_replayable'?'wait':'none'};
  }
}

async function decide(client:PoolClient,ask:Rejoin):Promise<{grant:Grant}|{refused:Refusal}> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[ask.customerId]);
  if((await client.query('SELECT 1 FROM network_account_holds WHERE customer_id=$1',[ask.customerId])).rowCount) return {refused:'review'};
  const accept=async()=>({grant:await issueGrantWithin(client,ask.customerId,ask.siteId,ask.nasId,ask.requestKey,ask.sessionId,ask.contractVersion)});
  const open=(await client.query("SELECT * FROM access_grants WHERE customer_id=$1 AND state<>'closed' FOR UPDATE",[ask.customerId])).rows;
  // Contradictory counters wait for an operator, so trying again cannot help.
  if(open.some(grant=>grant.accounting_anomaly)) return {refused:'review'};
  // The router repeats a question whose answer it did not get.
  if(open.some(grant=>grant.request_key===ask.requestKey)) return accept();
  const ours=open.filter(grant=>ask.priorKeys.includes(grant.request_key));
  const ended=ours.filter(stopAgrees);
  if(ended.length<open.length) {
    // Without its Stop only the router can say that a connection is over. Clean-up
    // asks it in its next round and then needs less quiet time.
    await client.query('UPDATE access_grants SET rejoin_asked_at=clock_timestamp() WHERE id=ANY($1::uuid[])',[ours.filter(grant=>!ended.includes(grant)).map(grant=>grant.id)]);
    return {refused:'wait'};
  }
  await closeStopped(client,ended);
  const bundle=(await selectNetworkEntitlement(client,ask.customerId,ask.siteId)).rows[0];
  if(!bundle) return {refused:await justUsedUp(client,ask.customerId)?'used-up':'none'};
  // Neither "next" nor "paused" may offer a button that cannot work here.
  requireNetworkAllowance(bundle.allowance_type,ask.contractVersion,ask.siteId);
  if(!ask.tap) {
    // A phone in a pocket must not start the clock of a new bundle.
    if(!(await client.query('SELECT 1 FROM purchase_entitlements WHERE id=$1 AND activated_at IS NOT NULL',[bundle.id])).rowCount) return {refused:'next'};
    const latest=(await client.query(`SELECT customer_ended_at IS NOT NULL AS paused,
        stop_received_at>disconnect_requested_at AND stop_received_at>statement_timestamp()-interval '2 minutes' AND (reserved_bytes IS NULL OR charged_bytes<reserved_bytes) AS moved
      FROM access_grants WHERE customer_id=$1 ORDER BY issued_at DESC LIMIT 1`,[ask.customerId])).rows[0];
    if(latest?.paused) return {refused:'paused'};
    // This phone was still online when its connection was ended on request, as "Move my
    // Wi-Fi to this phone" does. The router asks about it a second later, long before
    // the other phone can sign in, so it has to let that one go first.
    if(latest?.moved) return {refused:'wait'};
  }
  return accept();
}

// Asked only when no bundle can be used. A bundle with less than 31 seconds left
// cannot carry a connection any more (canStartSession in grants.ts), so it is over.
async function justUsedUp(client:PoolClient,customerId:string):Promise<boolean> {
  return (await client.query(`SELECT 1 FROM purchase_entitlements e CROSS JOIN LATERAL (SELECT
      e.activated_at+make_interval(secs=>e.validity_seconds) AS expires_at,e.allowance_type='metered' AND e.consumed_bytes>=e.byte_limit AS empty) t
    WHERE e.customer_id=$1 AND e.revoked_at IS NULL AND e.activated_at IS NOT NULL
      AND (t.empty OR t.expires_at<statement_timestamp()+interval '31 seconds')
      AND LEAST(t.expires_at,CASE WHEN t.empty THEN COALESCE((SELECT max(g.last_accounting_at) FROM access_grants g WHERE g.entitlement_id=e.id),e.activated_at) END)
        >statement_timestamp()-interval '1 day' LIMIT 1`,[customerId])).rowCount!==0;
}
