import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {Pool} from 'pg';
import {SignJWT} from 'jose';
import {GrantError,networkAccessEligible,requireNetworkAllowance,selectNetworkEntitlement,type AccessContractVersion} from './grants.js';
import {healthySessionSql,type readCustomerSites} from './customer-sites.js';

const uuid={type:'string',pattern:'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'};
class CredentialBoundaryError extends Error {constructor(readonly code:'credential_expired'|'credential_contract_conflict'|'nas_selection_required'|'nas_control_unavailable'|'accounting_review_required'|'session_pending_or_active'|'no_usable_entitlement'){super(code);}}
type Selection={siteId:string;nasId?:string;requestKey:string};
export function customerNetworkEnabled(demo:boolean) {
  if(process.env.PAMOFI_CUSTOMER_NETWORK_ENABLED!=='true'||Buffer.byteLength(process.env.INTERNAL_NETWORK_SECRET||'')<32)return false;
  if(demo?process.env.INTERNAL_RADIUS_ENABLED!=='true':process.env.PAMOFI_RADIUS_QUALIFIED!=='true')return false;
  try { const url=new URL(process.env.NETWORK_URL||''); return (url.protocol==='https:'||(demo&&url.protocol==='http:'))&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash; }
  catch{return false;}
}

export function registerCustomerNetwork(app:FastifyInstance,pool:Pool|null,demo:boolean,
  customer:(request:FastifyRequest)=>Promise<string|null>,originAllowed:(request:FastifyRequest)=>boolean,
  customerSites?: (customerId:string)=>ReturnType<typeof readCustomerSites>) {
  async function network(path:string,scope:string,body?:unknown) {
    const token=await new SignJWT({scope}).setProtectedHeader({alg:'HS256'}).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('network').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(process.env.INTERNAL_NETWORK_SECRET!));
    const response=await fetch(new URL(path,process.env.NETWORK_URL),{method:body===undefined?'GET':'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error',signal:AbortSignal.timeout(5000)});
    if(!response.ok){
      // Only definite expiry permits a new retry key. A version conflict keeps
      // the original credential intact; uncertain failures stay generic.
      if(/^network:credentials(?::replay)?(?::v2)?$/.test(scope)&&response.status===409){
        const failure:unknown=await response.json().catch(()=>null);
        if(failure&&typeof failure==='object'&&!Array.isArray(failure)&&'error' in failure&&(failure.error==='credential_expired'||failure.error==='nas_selection_required'||failure.error==='nas_control_unavailable'||failure.error==='credential_contract_conflict'))throw new CredentialBoundaryError(failure.error);
      }
      throw new Error('network_unavailable');
    }
    return response.json();
  }
  async function prepareCredential(customerId:string,selection:Selection,requestedVersion:AccessContractVersion) {
    customerId=customerId.toLowerCase();
    const client=await pool!.connect();
    try {
      await client.query('BEGIN');
      // The grant/hold/refund paths use this same per-customer lock. Keep it
      // through the bounded network call so issuance cannot race an open grant.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[customerId]);
      if((await client.query('SELECT 1 FROM network_account_holds WHERE customer_id=$1',[customerId])).rowCount)throw new CredentialBoundaryError('accounting_review_required');
      const open=await client.query("SELECT id,site_id,nas_id,request_key,entitlement_id,state,allowance_type,access_contract_version FROM access_grants WHERE customer_id=$1 AND state<>'closed' FOR UPDATE",[customerId]);
      const grant=open.rows[0];
      if(grant&&requestedVersion===1&&grant.access_contract_version===2)throw new GrantError('upgrade_required');
      if(open.rowCount&&(!grant||open.rowCount!==1||grant.state!=='pending'||grant.site_id!==selection.siteId.toLowerCase()||(selection.nasId!==undefined&&grant.nas_id!==selection.nasId.toLowerCase())||!grant.nas_id||!grant.request_key))throw new CredentialBoundaryError('session_pending_or_active');
      // A new client may recover a lost v1 delivery, but it must replay that
      // original v1 credential and reservation without extending either one.
      const version:AccessContractVersion=grant?grant.access_contract_version:requestedVersion;
      const entitlement=grant
        ?await client.query('SELECT id,allowance_type FROM purchase_entitlements WHERE id=$1 AND customer_id=$2 FOR SHARE',[grant.entitlement_id,customerId])
        :await selectNetworkEntitlement(client,customerId,selection.siteId);
      const eligibilityError=grant?'session_pending_or_active':'no_usable_entitlement';
      if(!entitlement.rowCount)throw new CredentialBoundaryError(eligibilityError);
      async function assertEligible(expiresAt?:string) {
        requireNetworkAllowance(entitlement.rows[0].allowance_type,version,selection.siteId);
        if(!await networkAccessEligible(client,customerId,entitlement.rows[0].id,grant?.id??null,expiresAt,version))throw new CredentialBoundaryError(eligibilityError);
      }
      await assertEligible();
      let result;
      try {
        const scope=(grant?'network:credentials:replay':'network:credentials')+(version===2?':v2':'');
        result=await network(`/internal/v${version}/network/credentials`,scope,{customerId,...selection,...(grant?{nasId:grant.nas_id,replayCredentialId:grant.request_key}:{})});
      } catch(error) {
        // Expiry while a reservation is pending must not offer a fresh key or
        // credential; its original reservation still needs verified closure.
        if(grant&&error instanceof CredentialBoundaryError&&error.code==='credential_expired')throw new CredentialBoundaryError('session_pending_or_active');
        throw error;
      }
      if(version===2&&(!result||typeof result!=='object'||result.accessContractVersion!==2))throw new Error('network_unavailable');
      if(grant&&(!result||typeof result!=='object'||result.siteId!==grant.site_id||result.nasId!==grant.nas_id||typeof result.expiresAt!=='string'||!Number.isFinite(Date.parse(result.expiresAt))))throw new Error('network_unavailable');
      await assertEligible(grant?result.expiresAt:undefined);
      await client.query('COMMIT');
      return requestedVersion===2?{...result,accessContractVersion:version}:result;
    }catch(error){await client.query('ROLLBACK');throw error;}
    finally{client.release();}
  }
  app.get('/v1/network/sites',async(request,reply)=>{
    if(!customerNetworkEnabled(demo)||!pool)return reply.code(404).send({error:'network_disabled'});
    try {if(!await customer(request))return reply.code(401).send({error:'unauthorized'});return await network('/internal/v1/network/sites','network:sites');}
    catch{return reply.code(503).send({error:'network_unavailable'});}
  });
  app.get('/v1/network/session',async(request,reply)=>{
    // Pausing new connections must not hide an existing customer's session.
    // This read needs only the ledger and the customer's authenticated identity.
    if(!pool)return reply.code(503).send({error:'network_unavailable'});
    try {
      const customerId=await customer(request);if(!customerId)return reply.code(401).send({error:'unauthorized'});
      const rows=await pool.query(`WITH c AS (SELECT statement_timestamp() AS as_of)
        SELECT g.id,g.site_id AS "siteId",g.nas_id AS "nasId",g.state,g.last_accounting_at AS "accountedAt",g.deadline,g.charged_bytes::text AS "chargedBytes",
        g.allowance_type,g.access_contract_version,
        g.disconnect_requested_at IS NOT NULL AS "disconnectRequested",COALESCE(${healthySessionSql},false) AS connected
        FROM access_grants g CROSS JOIN c WHERE g.customer_id=$1 AND g.state<>'closed'`,[customerId]);
      const row=rows.rows.length===1?rows.rows[0]:null;
      const session=row?(({allowance_type,access_contract_version,...legacy})=>({...legacy,...(access_contract_version===2?{allowanceType:allowance_type,accessContractVersion:2}:{})}))(row):null;
      return {customerId,session,...(customerSites?{purchaseContext:(await customerSites(customerId)).purchaseContext}:{})};
    } catch{return reply.code(503).send({error:'network_unavailable'});}
  });
  for(const version of [1,2] as const)app.post<{Body:Selection}>(`/v${version}/network/credentials`,{
    // Fastify's default validator removes extra fields. Reject them before
    // validation so a caller cannot even submit the private replay authority.
    preValidation:async(request,reply)=>{if(request.body&&typeof request.body==='object'&&!Array.isArray(request.body)&&Object.keys(request.body).some(key=>!['siteId','nasId','requestKey'].includes(key)))return reply.code(400).send({error:'invalid_request'});},
    schema:{body:{type:'object',additionalProperties:false,required:['siteId','requestKey'],properties:{siteId:uuid,nasId:uuid,requestKey:uuid}}}
  },async(request,reply)=>{
    if(!customerNetworkEnabled(demo)||!pool)return reply.code(404).send({error:'network_disabled'});
    if(!originAllowed(request))return reply.code(403).send({error:'origin_forbidden'});
    try {
      const customerId=await customer(request);if(!customerId)return reply.code(401).send({error:'unauthorized'});
      return await prepareCredential(customerId,request.body,version);
    }catch(error){return error instanceof CredentialBoundaryError||error instanceof GrantError?reply.code(error.code==='upgrade_required'?426:409).send({error:error.code}):reply.code(503).send({error:'network_unavailable'});}
  });
  app.post<{Body:{grantId:string;move?:boolean}}>('/v1/network/disconnect',{schema:{body:{type:'object',additionalProperties:false,required:['grantId'],properties:{grantId:uuid,move:{type:'boolean'}}}}},async(request,reply)=>{
    // Always allow an authenticated customer to request termination of their
    // own grant, including while issuance is paused or its upstream is down.
    // The response remains pending until independent router reconciliation.
    if(!pool)return reply.code(503).send({error:'network_unavailable'});
    if(!originAllowed(request))return reply.code(403).send({error:'origin_forbidden'});
    try {
      const customerId=await customer(request);if(!customerId)return reply.code(401).send({error:'unauthorized'});
      const rows=await pool.query(`UPDATE access_grants SET state=CASE WHEN state='closed' THEN 'closed' ELSE 'uncertain' END,
        disconnect_requested_at=COALESCE(disconnect_requested_at,now()),
        -- The customer wants to be offline, so their phone must not come back by itself.
        -- Not so with "Move my Wi-Fi to this phone": there they want to be online.
        customer_ended_at=CASE WHEN $3 THEN customer_ended_at ELSE COALESCE(customer_ended_at,now()) END WHERE id=$1 AND customer_id=$2 RETURNING state`,[request.body.grantId,customerId,request.body.move===true]);
      if(!rows.rowCount)return reply.code(404).send({error:'not_found'});
      return reply.code(rows.rows[0].state==='closed'?200:202).send({state:rows.rows[0].state==='closed'?'closed':'disconnect_pending'});
    }catch{return reply.code(503).send({error:'network_unavailable'});}
  });
}
