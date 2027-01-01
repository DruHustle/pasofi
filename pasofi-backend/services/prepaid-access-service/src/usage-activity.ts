import type {Pool} from 'pg';
import {boundedRead} from './bounded-read.js';
import {healthySessionSql} from './customer-sites.js';
import {phonesMode} from './grants.js';
import {phoneSql} from './own-phone.js';

export type UsageIdentity={customerId:string;guest:boolean};

// This is deliberately separate from the current allowance contract. A guest
// activity response contains no historical totals, closed sessions or bundle
// history, even when that guest owns older purchases or recovers its cookie.
// A connection of another phone on a shared bundle is never shown, neither now nor in the history. While the
// switch is on that includes those from before, as far as their keys tell whose they were.
const phone=phoneSql('$1','$6','$7');
export async function readUsageActivity(pool:Pool,identity:UsageIdentity,limit=25,offset=0,window?:string){
 const result=await boundedRead(pool,client=>client.query(`WITH c AS MATERIALIZED (SELECT statement_timestamp() AS as_of),
   this_phone AS MATERIALIZED (SELECT ${phone.own} AS own,${phone.apart} AS apart),
   sessions AS MATERIALIZED (
    SELECT g.id,g.issued_at,COALESCE(${healthySessionSql},false) AS connected,
     jsonb_build_object('grantId',g.id,'siteId',g.site_id,'siteName',s.name,'state',g.state,
      'issuedAt',g.issued_at,'closedAt',g.closed_at,'lastAccountingAt',g.last_accounting_at,
      'chargedBytes',g.charged_bytes::text,'connected',COALESCE(${healthySessionSql},false)) AS value
    FROM access_grants g CROSS JOIN c CROSS JOIN this_phone t LEFT JOIN sales_locations s ON s.id=g.site_id
    WHERE g.customer_id=$1 AND (NOT $2::boolean OR g.state<>'closed')
     AND (g.state='closed' OR NOT t.apart OR g.id=t.own)
     AND (g.state<>'closed' OR NOT (g.shared OR $7::boolean AND (g.window_key IS NOT NULL OR g.phone_key IS NOT NULL))
      OR (SELECT b.phones FROM purchase_entitlements b WHERE b.id=g.entitlement_id)=1 OR ${phone.mineByKey('g')})
   ), page AS MATERIALIZED (SELECT * FROM sessions ORDER BY issued_at DESC,id DESC LIMIT $3 OFFSET $4)
   SELECT CASE WHEN $2::boolean THEN jsonb_build_object(
     'customerId',$1::text,'asOf',c.as_of,'scope','session',
     'availability',CASE WHEN (SELECT count(*) FROM sessions)>1 THEN 'ambiguous'
      WHEN NOT EXISTS(SELECT 1 FROM sessions) THEN 'none'
      WHEN EXISTS(SELECT 1 FROM sessions WHERE connected) THEN 'current' ELSE 'unverified' END,
     'session',CASE WHEN (SELECT count(*) FROM sessions)=1 THEN (SELECT value FROM sessions WHERE connected) ELSE NULL END)
    ELSE jsonb_build_object('customerId',$1::text,'asOf',c.as_of,'scope','account',
     'lifetimeAccountedBytes',(SELECT COALESCE(sum(consumed_bytes),0)::text FROM purchase_entitlements WHERE customer_id=$1),
     'sessions',COALESCE((SELECT jsonb_agg(value ORDER BY issued_at DESC,id DESC) FROM (SELECT * FROM page ORDER BY issued_at DESC,id DESC LIMIT $5) shown),'[]'::jsonb),
     'hasMore',(SELECT count(*) FROM page)>$5,
     'nextOffset',CASE WHEN (SELECT count(*) FROM page)>$5 THEN $4+$5 ELSE NULL END) END AS activity
   FROM c`,[identity.customerId,identity.guest,limit+1,offset,limit,window??null,phonesMode()==='on']));
 return result.rows[0].activity;
}
