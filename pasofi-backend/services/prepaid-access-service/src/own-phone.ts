import {createHash,createHmac,hkdfSync} from 'node:crypto';
import type {FastifyRequest} from 'fastify';
import {allowanceRow,type AllowanceContractVersion} from './allowances.js';
import {cookieValue} from './client-rate-limits.js';
import {phonesMode} from './grants.js';

export type WindowOf=(request:FastifyRequest)=>string|undefined;
/**
 * The browser window or app of a request, as 64 hex characters. Identity computes the same key from
 * the hash it stores for the session, and nobody can get back from it to the cookie or that hash.
 */
export const windowOf=(cookieName:string):WindowOf=>request=>{
 const cookie=cookieValue(request,cookieName),secret=process.env.INTERNAL_IDENTITY_SECRET;
 if(!cookie||!/^[\w-]{43}$/.test(cookie)||!secret||Buffer.byteLength(secret)<32)return undefined;
 return createHmac('sha256',Buffer.from(hkdfSync('sha256',secret,'','pasofi-windows',32)))
  .update(createHash('sha256').update(cookie).digest()).digest('hex');
};
/** How many phones may use a bundle. The field is there only while the switch is on, which tells the pages so. */
export const phonesField=(row:{phones?:unknown})=>phonesMode()==='on'&&typeof row.phones==='number'?{phones:row.phones}:{};
/** A bundle, an order or access as the chosen contract writes it, with that field. */
export function withPhones(row:{id:string}&Record<string,any>,version:AllowanceContractVersion):{id:string;phones?:number}&Record<string,any>{
 const {phones,...terms}=allowanceRow(row,version);
 return {...terms,...phonesField({phones})};
}
/** For staff: how many of these connections `o` are online now, that is, reported within 90 seconds. */
export const phonesOnlineSql=(which:string)=>`(SELECT count(*)::int FROM access_grants o WHERE ${which} AND o.state='active'
  AND o.accounting_started_at IS NOT NULL AND o.stop_received_at IS NULL AND COALESCE(o.last_accounting_at,o.accounting_started_at)>=now()-interval '90 seconds')`;

/**
 * SQL over access_grants: what one window may see of a customer's connections. `customer`, `window`
 * (64 hex characters or null) and `on` (is the switch on) are parameters such as $1, $2 and $3.
 * A connection from before the windows were known is this window's own while it is the only open one.
 */
export function phoneSql(customer:string,window:string,on:string){
 const windowKey=`decode(${window}::text,'hex')`;
 /** The phone that this window was last online on. It may have come back with another window since. */
 const phone=`(SELECT l.phone_key FROM access_grants l WHERE l.customer_id=${customer} AND l.window_key=${windowKey} ORDER BY l.issued_at DESC,l.id DESC LIMIT 1)`;
 const known=(g:string)=>`${g}.window_key=${windowKey} OR ${g}.phone_key=${phone}`;
 const mine=(g:string)=>`COALESCE(${known(g)} OR ${g}.window_key IS NULL AND NOT EXISTS(SELECT 1 FROM access_grants other WHERE other.customer_id=${customer} AND other.state<>'closed' AND other.id<>${g}.id),false)`;
 return {
  mine,
  /** The same for the history, where no connection is the only open one: the keys have to say so. */
  mineByKey:(g:string)=>`COALESCE(${known(g)},false)`,
  /** The id of this window's own open connection, or null. */
  own:`(SELECT n.id FROM access_grants n WHERE n.customer_id=${customer} AND n.state<>'closed' AND ${mine('n')} ORDER BY COALESCE(n.window_key=${windowKey},false) DESC,n.issued_at DESC,n.id DESC LIMIT 1)`,
  /**
   * Only the own connection is shown: a bundle for several phones is in use, or several connections
   * are open. They can stay open for a day after the switch was turned off again.
   */
  apart:`(SELECT COALESCE(CASE WHEN ${on}::boolean THEN count(*)>1 OR bool_or(b.phones>1) ELSE count(*)>1 AND bool_or(n.shared) END,false)
   FROM access_grants n JOIN purchase_entitlements b ON b.id=n.entitlement_id WHERE n.customer_id=${customer} AND n.state<>'closed')`,
  /** What the pages say about the number of phones. Null when there is nothing to say. */
  phones:(own:string,now:string)=>`(WITH usable AS (
     SELECT e.id,e.phones,e.activated_at IS NOT NULL AS running,row_number() OVER (ORDER BY (e.activated_at IS NULL),e.purchased_at,e.id) AS turn
     FROM purchase_entitlements e WHERE ${on}::boolean AND e.customer_id=${customer} AND e.revoked_at IS NULL AND (e.allowance_type='time_only' OR e.consumed_bytes<e.byte_limit)
      AND CASE WHEN e.activated_at IS NULL THEN e.start_by>=${now} ELSE e.activated_at+make_interval(secs=>e.validity_seconds)>${now} END
    ), used AS (
     -- A connection takes a place until its own Stop agrees with its counters (takesPlace in grants.ts).
     SELECT n.id FROM access_grants n JOIN usable u ON u.id=n.entitlement_id AND u.turn=1 WHERE n.state<>'closed'
      AND NOT COALESCE(n.accounting_started_at IS NOT NULL AND n.stop_received_at IS NOT NULL AND NOT n.accounting_anomaly AND n.stop_upload=n.upload_high AND n.stop_download=n.download_high,false)
    )
    SELECT jsonb_build_object('allowed',u.phones,'inUse',(SELECT count(*) FROM used),'thisPhone',EXISTS(SELECT 1 FROM used WHERE id=${own}))
      ||CASE WHEN next.phones>u.phones THEN jsonb_build_object('next',next.phones) ELSE '{}'::jsonb END
    FROM usable u LEFT JOIN LATERAL (SELECT phones FROM usable WHERE u.running AND NOT running ORDER BY turn LIMIT 1) next ON true
    WHERE u.turn=1 AND (u.phones>1 OR next.phones>u.phones))`,
 };
}
