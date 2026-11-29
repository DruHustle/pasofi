import type {Pool} from 'pg';
import {healthySessionSql} from './customer-sites.js';

export type UsageIdentity={customerId:string;guest:boolean};

// This is deliberately separate from the current allowance contract. A guest
// activity response contains no historical totals, closed sessions or bundle
// history, even when that guest owns older purchases or recovers its cookie.
export async function readUsageActivity(pool:Pool,identity:UsageIdentity,limit=25,offset=0){
 const client=await pool.connect();let discard=false;
 try{
  await client.query('BEGIN READ ONLY');
  await client.query("SET LOCAL statement_timeout='2s'");
  const result=await client.query(`WITH c AS MATERIALIZED (SELECT statement_timestamp() AS as_of),
   sessions AS MATERIALIZED (
    SELECT g.id,g.issued_at,COALESCE(${healthySessionSql},false) AS connected,
     jsonb_build_object('grantId',g.id,'siteId',g.site_id,'siteName',s.name,'state',g.state,
      'issuedAt',g.issued_at,'closedAt',g.closed_at,'lastAccountingAt',g.last_accounting_at,
      'chargedBytes',g.charged_bytes::text,'connected',COALESCE(${healthySessionSql},false)) AS value
    FROM access_grants g CROSS JOIN c LEFT JOIN sales_locations s ON s.id=g.site_id
    WHERE g.customer_id=$1 AND (NOT $2::boolean OR g.state<>'closed')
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
   FROM c`,[identity.customerId,identity.guest,limit+1,offset,limit]);
  await client.query('COMMIT');return result.rows[0].activity;
 }catch(error){try{await client.query('ROLLBACK');}catch{discard=true;}throw error;}
 finally{client.release(discard);}
}
