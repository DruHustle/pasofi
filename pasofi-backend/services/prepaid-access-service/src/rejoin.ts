import type {Pool,PoolClient,QueryResultRow} from 'pg';
import {GrantError,closeStopped,ofPhone,phonesMode,takesPlace,issueGrantWithin,requireNetworkAllowance,selectNetworkEntitlement,stopAgrees,transaction,type AccessContractVersion} from './grants.js';

/** Why a phone that asks by its Wi-Fi address is not let in. The router's pages know these words. */
export type Refusal='used-up'|'next'|'paused'|'wait'|'none'|'review'|'phones'|'code';
export type Rejoin={
  customerId:string;siteId:string;nasId:string;requestKey:string;sessionId:string;contractVersion:AccessContractVersion;
  /** A person pressed the button. Without it the phone asks by itself. */
  tap:boolean;
  /** The request keys of this phone's earlier sign-ins at this router. */
  priorKeys:string[];
  /** The same phone at every site. An older network service leaves it out. */
  phoneKey?:string;
  /** The browser window this phone was joined with. */
  windowKey?:string;
  /** "Move my Wi-Fi to this phone". It asks for a place and is never itself the sign-in. */
  take?:boolean;
};
/** What identity knows: `signed-out` and `ended` are about the window the phone was joined with. */
export type Standing={open:boolean;window?:'open'|'signed-out'|'ended';endedAt?:string};
type Answer={grant:Grant}|{refused:Refusal;phones?:number};
type Grant=Awaited<ReturnType<typeof issueGrantWithin>>;

/**
 * A phone that was connected before asks to come back online. The network service
 * vouches for the phone. `standing` says whether the customer still has an open
 * session, and throws when nobody can tell.
 */
export async function rejoin(pool:Pool,ask:Rejoin,standing:(customerId:string,windowKey?:string)=>Promise<Standing|boolean>):Promise<Answer> {
  let known:Standing;
  try { const answer=await standing(ask.customerId,ask.windowKey); known=typeof answer==='boolean'?{open:answer}:answer; } catch { return {refused:'wait'}; }
  if(!known.open||known.window==='signed-out') return {refused:'none'};
  return inBooks(pool,client=>decide(client,ask,known));
}
/**
 * A sign-in with details from PasoFi's pages was refused for its place. The same questions again,
 * to note what clean-up has to ask the router and to tell the page what to say. Never a connection.
 */
export async function whyRefused(pool:Pool,ask:Omit<Rejoin,'tap'|'take'>):Promise<{refused:Refusal;phones?:number}> {
  const answer=await inBooks(pool,client=>decide(client,{...ask,tap:true},{open:true},true));
  return 'grant' in answer?{refused:'wait'}:answer;
}
async function inBooks(pool:Pool,work:(client:PoolClient)=>Promise<Answer>):Promise<Answer> {
  try { return await transaction(pool,work); }
  catch(error) {
    if(!(error instanceof GrantError)) throw error;
    // The router's session number still belongs to somebody else's open connection,
    // or this sign-in has already started: clean-up decides, so the phone asks again.
    return {refused:error.code==='nas_session_in_use'||error.code==='grant_not_replayable'?'wait':'none'};
  }
}

async function decide(client:PoolClient,ask:Rejoin,known:Standing,onlyWords=false):Promise<Answer> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[ask.customerId]);
  if((await client.query('SELECT 1 FROM network_account_holds WHERE customer_id=$1',[ask.customerId])).rowCount) return {refused:'review'};
  const several=phonesMode()==='on'&&!!ask.phoneKey;
  const accept=async()=>({grant:await issueGrantWithin(client,ask.customerId,ask.siteId,ask.nasId,ask.requestKey,ask.sessionId,ask.contractVersion,several?ask.priorKeys:[],{phoneKey:ask.phoneKey,windowKey:ask.windowKey})});
  const open=(await client.query("SELECT * FROM access_grants WHERE customer_id=$1 AND state<>'closed' FOR UPDATE",[ask.customerId])).rows;
  if(several) return decideForOnePhone(client,ask,open,known,onlyWords||ask.take===true,accept);
  // The page that asks for a place signs in with its next question, also if the switch was turned off in between.
  if(ask.take) return {refused:'wait'};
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

/** The same with a place for each phone: only this phone's own connections count against it. */
async function decideForOnePhone(client:PoolClient,ask:Rejoin,open:QueryResultRow[],known:Standing,onlyWords:boolean,accept:()=>Promise<{grant:Grant}>):Promise<Answer> {
  if(!onlyWords&&open.some(grant=>grant.request_key===ask.requestKey)) return accept();
  const mine=open.filter(ofPhone(ask.priorKeys,ask.phoneKey));
  const lost=mine.filter(grant=>!stopAgrees(grant)&&!grant.accounting_anomaly);
  if(lost.length) {
    await client.query('UPDATE access_grants SET rejoin_asked_at=clock_timestamp() WHERE id=ANY($1::uuid[])',[lost.map(grant=>grant.id)]);
    return {refused:'wait'};
  }
  await closeStopped(client,mine.filter(stopAgrees));
  const bundle=(await selectNetworkEntitlement(client,ask.customerId,ask.siteId)).rows[0];
  if(!bundle) return {refused:await justUsedUp(client,ask.customerId)?'used-up':'none'};
  if(mine.some(grant=>grant.accounting_anomaly&&grant.entitlement_id===bundle.id)) return {refused:'review'};
  requireNetworkAllowance(bundle.allowance_type,ask.contractVersion,ask.siteId);
  // The guest bought again in another window since. That bundle needs its code here.
  if(known.window==='ended' && !(bundle.added_at<=new Date(known.endedAt??0))) return {refused:'code'};
  const others=open.filter(grant=>!mine.includes(grant)&&grant.entitlement_id===bundle.id&&takesPlace(grant));
  if(others.length>=bundle.phones) return {refused:await whenFull(client,ask,others),phones:bundle.phones};
  if(onlyWords) return {refused:'wait'};
  if(!ask.tap) {
    if(!bundle.activated_at) return {refused:'next'};
    const latest=(await client.query(`SELECT entitlement_id,customer_ended_at IS NOT NULL AS paused,
        stop_received_at>disconnect_requested_at AND stop_received_at>statement_timestamp()-interval '2 minutes' AND (reserved_bytes IS NULL OR charged_bytes<reserved_bytes) AS moved
      FROM access_grants WHERE customer_id=$1 AND (phone_key=decode($2,'hex') OR request_key=ANY($3::uuid[])) ORDER BY issued_at DESC LIMIT 1`,[ask.customerId,ask.phoneKey,ask.priorKeys])).rows[0];
    if(latest?.paused) return {refused:'paused'};
    if(latest?.moved && latest.entitlement_id===bundle.id) return {refused:'wait'};
  }
  return accept();
}

const silentFor="interval '90 seconds'",checkFor="interval '45 seconds'",takeOversAnHour=10;
/** Every place is taken. Who may have gone without a word, and who goes when a person asks for the place? */
async function whenFull(client:PoolClient,ask:Rejoin,others:QueryResultRow[]):Promise<Refusal> {
  const able=(await client.query(`SELECT id,window_key,disconnect_requested_at IS NOT NULL AS leaving,
      GREATEST(issued_at,last_accounting_at)<clock_timestamp()-${silentFor} AS silent,
      COALESCE(rejoin_asked_at>GREATEST(issued_at,last_accounting_at),false) AS asked,
      COALESCE(rejoin_asked_at>clock_timestamp()-${checkFor},false) AS checking
    FROM access_grants WHERE id=ANY($1::uuid[]) AND NOT accounting_anomaly
    ORDER BY (GREATEST(issued_at,last_accounting_at)<clock_timestamp()-${silentFor}) DESC,
      CASE WHEN GREATEST(issued_at,last_accounting_at)<clock_timestamp()-${silentFor} THEN GREATEST(issued_at,last_accounting_at) END,issued_at DESC,id`,[others.map(grant=>grant.id)])).rows;
  // Only contradictory counters are left. Those need a person at PasoFi.
  if(!able.length) return 'review';
  const byPerson=ask.tap||ask.take===true;
  if(byPerson && able.some(grant=>grant.leaving)) return 'wait';
  const end=(id:string,taken:boolean)=>client.query(`UPDATE access_grants SET state='uncertain',disconnect_requested_at=COALESCE(disconnect_requested_at,clock_timestamp()),
    rejoin_asked_at=clock_timestamp(),taken_over_at=CASE WHEN $2 THEN clock_timestamp() ELSE taken_over_at END WHERE id=$1`,[id,taken]);
  // The same browser under another Wi-Fi address is this phone itself. Only when a person
  // asks, or two devices that share sign-in details would push each other out without end.
  const same=byPerson&&ask.windowKey?able.find(grant=>grant.window_key?.toString('hex')===ask.windowKey):undefined;
  if(same) { await end(same.id,false);return 'wait'; }
  if(ask.take) {
    const often=(await client.query("SELECT count(*)::int AS n FROM access_grants WHERE customer_id=$1 AND taken_over_at>now()-interval '1 hour'",[ask.customerId])).rows[0].n;
    if(often>=takeOversAnHour) return 'review';
    await end(able[0].id,true);
    return 'wait';
  }
  // A phone that left without a Stop: clean-up asks the router, which needs half a minute.
  const silent=able.filter(grant=>grant.silent&&!grant.leaving),first=silent.filter(grant=>!grant.asked);
  if(first.length) await client.query('UPDATE access_grants SET rejoin_asked_at=clock_timestamp() WHERE id=ANY($1::uuid[])',[first.map(grant=>grant.id)]);
  return first.length||silent.some(grant=>grant.checking)?'wait':'phones';
}
