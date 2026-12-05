import {onlineLocationId} from './online-location.js';
/** Time-only issuance requires explicit enablement and the exact qualified site.
 * A demo environment is not a qualification bypass. These settings contain no
 * customer or credential data and are checked again at each issuance boundary. */
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function qualifiedSites(env:NodeJS.ProcessEnv):Set<string>|null {
 if(env.PAMOFI_TIME_ONLY_NETWORK_ENABLED!=='true')return null;
 const raw=env.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON;
 if(typeof raw!=='string'||raw.length>16384)return null;
 try {
  const sites:unknown=JSON.parse(raw);
  if(!Array.isArray(sites)||sites.length===0||sites.length>256||!sites.every(site=>typeof site==='string'&&uuid.test(site)))return null;
  return new Set(sites.map(site=>site.toLowerCase()));
 }catch{return null;}
}
export function timeOnlyNetworkReady(env:NodeJS.ProcessEnv=process.env):boolean {
 return qualifiedSites(env)!==null;
}
/** Where an Unlimited bundle may be sold. A purchase recorded online is used
 * later at a qualified site, and activation (grants.ts) still checks that site. */
export function timeOnlySaleSiteEnabled(siteId:string,env:NodeJS.ProcessEnv=process.env):boolean {
 return typeof siteId==='string'&&siteId.toLowerCase()===onlineLocationId?timeOnlyNetworkReady(env):timeOnlyNetworkSiteEnabled(siteId,env);
}
export function timeOnlyNetworkSiteEnabled(siteId:string,env:NodeJS.ProcessEnv=process.env):boolean {
 return typeof siteId==='string'&&uuid.test(siteId)&&qualifiedSites(env)?.has(siteId.toLowerCase())===true;
}
