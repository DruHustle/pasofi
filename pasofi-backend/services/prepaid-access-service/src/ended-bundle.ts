import type {Pool} from 'pg';
import {boundedRead} from './bounded-read.js';
import {phonesMode} from './grants.js';
import {phoneSql} from './own-phone.js';

/** What a customer's screens need to say once that a bundle is used up. */
export type EndedBundle={
 id:string;reason:'data'|'time';allowance_type:'metered'|'time_only';byte_limit:string|null;validity_seconds:number;endedAt:Date;
 /** Another bundle is waiting: the customer only has to connect again. */
 nextReady:boolean;
};
/**
 * SQL: customer $1 has a payment that is on its way to becoming a bundle. A card form that was
 * opened and left, or whose card was declined, stays pending for good, so its order's own time
 * limit applies. EcoCash sent by hand counts once the customer has given the code to check.
 */
export const paymentOnItsWay=`(EXISTS(SELECT 1 FROM ecocash_manual_payments m JOIN purchase_orders o ON o.id=m.order_id
     WHERE o.customer_id=$1 AND o.status='awaiting_payment' AND m.state IN ('to_check','not_found'))
    OR EXISTS(SELECT 1 FROM provider_payment_attempts a JOIN purchase_orders o ON o.id=a.order_id
     WHERE o.customer_id=$1 AND o.status='awaiting_payment' AND o.expired_unused_at IS NULL AND o.quote_expires_at>statement_timestamp()
      AND a.provider IN ('stripe','stripe_test') AND a.state IN ('initiating','unknown','pending')))`;
export type BundleEnd={customerId:string;running:boolean;ended:EndedBundle|null};

/**
 * The bundle this customer was using last, when it has ended within a day and none
 * runs in its place. A session that merely ended says nothing about the bundle, so
 * only the ledger decides here. Silent while something else explains the state better:
 * a review of the account or its connection, a payment that is on its way to becoming a
 * bundle, or a next bundle bought when this one ended or just before: that customer knows.
 */
const phone=phoneSql('$1','$2','$3');
export async function readBundleEnd(pool:Pool,customerId:string,window?:string):Promise<BundleEnd>{
 const row=(await boundedRead(pool,client=>client.query(`WITH c AS MATERIALIZED (SELECT statement_timestamp() AS now),
  owned AS MATERIALIZED (
   SELECT e.id,e.allowance_type,e.byte_limit,e.validity_seconds,e.purchased_at,e.activated_at,e.start_by,
    e.allowance_type='metered' AND e.consumed_bytes>=e.byte_limit AS empty,
    e.activated_at+make_interval(secs=>e.validity_seconds) AS expires_at
   FROM purchase_entitlements e WHERE e.customer_id=$1 AND e.revoked_at IS NULL
  ),
  latest AS (
   SELECT o.*,CASE WHEN o.empty THEN COALESCE(
     (SELECT LEAST(max(g.last_accounting_at),o.expires_at) FROM access_grants g WHERE g.entitlement_id=o.id),o.activated_at)
    ELSE o.expires_at END AS ended_at
   FROM owned o CROSS JOIN c WHERE o.activated_at IS NOT NULL AND (o.empty OR o.expires_at<=c.now)
   ORDER BY o.activated_at DESC,o.id DESC LIMIT 1
  ),
  waiting AS (SELECT o.purchased_at FROM owned o CROSS JOIN c WHERE o.activated_at IS NULL AND NOT o.empty AND o.start_by>=c.now)
  SELECT EXISTS(SELECT 1 FROM owned o WHERE o.activated_at IS NOT NULL AND NOT o.empty AND o.expires_at>c.now) AS running,
   EXISTS(SELECT 1 FROM waiting) AS next_ready,
   EXISTS(SELECT 1 FROM waiting w WHERE w.purchased_at>=l.ended_at-interval '5 minutes')
    OR EXISTS(SELECT 1 FROM network_account_holds h WHERE h.customer_id=$1)
    -- Contradictory counters block the next connection without an account hold. Where several
    -- phones are told apart they block only the phone they belong to.
    OR EXISTS(SELECT 1 FROM access_grants g WHERE g.customer_id=$1 AND g.state<>'closed' AND g.accounting_anomaly
     AND (NOT (g.shared OR $3::boolean) OR g.id=${phone.own}))
    OR EXISTS(SELECT 1 FROM receipt_pairings p WHERE p.customer_id=$1 AND p.sale_id IS NULL AND p.cancelled_at IS NULL AND p.expires_at>c.now)
    OR EXISTS(SELECT 1 FROM receipt_pairings p JOIN issued_vouchers v ON v.sale_id=p.sale_id AND v.state='valid' WHERE p.customer_id=$1 AND p.created_at>c.now-interval '1 day')
    OR ${paymentOnItsWay} AS explained,
   l.id,l.allowance_type,l.byte_limit::text,l.validity_seconds,l.empty,l.ended_at,COALESCE(l.ended_at>c.now-interval '1 day',false) AS recent
  FROM c LEFT JOIN latest l ON true`,[customerId,window??null,phonesMode()==='on']))).rows[0];
 const show=row.recent&&!row.running&&!row.explained;
 return {customerId,running:row.running,ended:show?{id:row.id,reason:row.empty?'data':'time',allowance_type:row.allowance_type,
  byte_limit:row.byte_limit,validity_seconds:row.validity_seconds,endedAt:row.ended_at,nextReady:row.next_ready}:null};
}
