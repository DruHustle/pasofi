import type {Pool} from 'pg';

// Only a current, independently accounted grant can identify an owned network
// session. A pending login, stale router, revoked bundle or held account cannot.
// Callers provide aliases g (grant) and c (statement clock) in one SQL snapshot.
export const healthySessionSql=`g.state='active' AND g.nas_id IS NOT NULL
 AND g.last_accounting_at>c.as_of-interval '90 seconds' AND g.last_accounting_at<=c.as_of
 AND g.deadline>c.as_of AND NOT g.accounting_anomaly AND g.disconnect_requested_at IS NULL
 AND NOT EXISTS(SELECT 1 FROM network_account_holds h WHERE h.customer_id=g.customer_id)
 AND EXISTS(SELECT 1 FROM purchase_entitlements e WHERE e.id=g.entitlement_id AND e.customer_id=g.customer_id
  AND e.revoked_at IS NULL AND e.activated_at IS NOT NULL
  AND e.activated_at+make_interval(secs=>e.validity_seconds)>c.as_of)`;

type Site={id:string;name:string};
export type SiteSelection={status:'ready';site:Site;source:'network_session'|'sole_qualified_site'}
 |{status:'unavailable';reason:'no_qualified_site'|'ambiguous_sites'|'ambiguous_session'};
export type SiteQualification={cash:(id:string)=>boolean;online:(id:string)=>boolean};
export async function readCustomerSites(pool:Pool,qualification:SiteQualification,customerId:string|null=null){
 const result=await pool.query(`WITH c AS MATERIALIZED (SELECT statement_timestamp() AS as_of),
  locations AS MATERIALIZED (SELECT id,name FROM sales_locations WHERE enabled),
  live AS MATERIALIZED (SELECT g.site_id,COALESCE(${healthySessionSql},false) AS connected
   FROM access_grants g CROSS JOIN c WHERE g.customer_id=$1 AND g.state<>'closed')
  SELECT c.as_of AS "asOf",COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY name,id) FROM locations),'[]'::jsonb) AS sites,
   (SELECT count(*)::integer FROM live) AS "sessionCount",
   (SELECT site_id FROM live WHERE connected ORDER BY site_id LIMIT 1) AS "connectedSiteId"
  FROM c`,[customerId]);
 const row=result.rows[0],sites=row.sites as Site[];
 function select(allowed:(id:string)=>boolean):SiteSelection{
  // Multiple unresolved grants require reconciliation; never pick a physical
  // session or a sale site by database order when the account is ambiguous.
  if(row.sessionCount>1)return {status:'unavailable',reason:'ambiguous_session'};
  const qualified=sites.filter(site=>allowed(site.id));
  const connected=row.sessionCount===1?qualified.find(site=>site.id===row.connectedSiteId):undefined;
  if(connected)return {status:'ready',site:connected,source:'network_session'};
  if(qualified.length===1)return {status:'ready',site:qualified[0],source:'sole_qualified_site'};
  return {status:'unavailable',reason:qualified.length?'ambiguous_sites':'no_qualified_site'};
 }
 return {sites,purchaseContext:{asOf:row.asOf,cash:select(qualification.cash),online:select(qualification.online)}};
}
