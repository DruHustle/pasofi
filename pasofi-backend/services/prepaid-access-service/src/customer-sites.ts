import type {Pool} from 'pg';
import {phonesMode} from './grants.js';
import {phoneSql} from './own-phone.js';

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
export {onlineLocationId} from './online-location.js';
// 'sole_qualified_site' is kept as the wire value for the Online location so
// installed app builds, which accept only these two sources, keep working.
// Away from PasoFi Wi-Fi the Online location is the only qualified one.
export type SiteSelection={status:'ready';site:Site;source:'network_session'|'sole_qualified_site'}
 |{status:'unavailable';reason:'no_qualified_site'|'ambiguous_sites'|'ambiguous_session'};
export type SiteQualification={cash:(id:string)=>boolean;online:(id:string)=>boolean};
const phone=phoneSql('$1','$2','$3');
export async function readCustomerSites(pool:Pool,qualification:SiteQualification,customerId:string|null=null,window?:string){
 const result=await pool.query(`WITH c AS MATERIALIZED (SELECT statement_timestamp() AS as_of),
  locations AS MATERIALIZED (SELECT id,name,kind FROM sales_locations WHERE enabled),
  live AS MATERIALIZED (SELECT g.id,g.site_id,COALESCE(${healthySessionSql},false) AS connected
   FROM access_grants g CROSS JOIN c WHERE g.customer_id=$1 AND g.state<>'closed')
  SELECT c.as_of AS "asOf",COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY name,id) FROM locations WHERE kind='physical'),'[]'::jsonb) AS sites,
   (SELECT jsonb_build_object('id',id,'name',name) FROM locations WHERE kind='online') AS online,
   (SELECT count(*)::integer FROM live) AS "sessionCount",
   -- With several phones: where this one is online, else the one site where the others are.
   CASE WHEN (SELECT count(*) FROM live)>1 AND ${phone.apart} THEN COALESCE((SELECT site_id FROM live WHERE connected AND id=${phone.own}),
     (SELECT min(site_id::text)::uuid FROM live WHERE connected HAVING count(DISTINCT site_id)=1))
    ELSE (SELECT site_id FROM live WHERE connected ORDER BY site_id LIMIT 1) END AS "connectedSiteId",
   ${phone.apart} AS apart
  FROM c`,[customerId,window??null,phonesMode()==='on']);
 const row=result.rows[0],sites=row.sites as Site[];
 function select(allowed:(id:string)=>boolean):SiteSelection{
  // Multiple unresolved grants require reconciliation; never pick a physical
  // session or a sale site by database order when the account is ambiguous.
  if(row.sessionCount>1&&!row.apart)return {status:'unavailable',reason:'ambiguous_session'};
  // A purchase is credited to a physical site only when the buyer is on that
  // site's Wi-Fi. Anywhere else it is recorded online, never guessed from the
  // list of sites. Agent sales carry the site the agent chose instead.
  const connected=row.connectedSiteId?sites.find(site=>site.id===row.connectedSiteId&&allowed(site.id)):undefined;
  if(connected)return {status:'ready',site:connected,source:'network_session'};
  const online=row.online as Site|null;
  if(online&&allowed(online.id))return {status:'ready',site:online,source:'sole_qualified_site'};
  return {status:'unavailable',reason:'no_qualified_site'};
 }
 return {sites,purchaseContext:{asOf:row.asOf,cash:select(qualification.cash),online:select(qualification.online)}};
}
