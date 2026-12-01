import type {FastifyReply} from 'fastify';
import type {Pool,PoolClient} from 'pg';
import {timeOnlyNetworkReady,timeOnlyNetworkSiteEnabled} from './time-only-policy.js';

export type AllowanceType='metered'|'time_only';
export type AllowanceContractVersion=1|2;
export class AllowanceError extends Error {
 constructor(readonly code:string,readonly status=409){super(code);}
}
export function allowanceType(row:{allowance_type?:unknown;allowanceType?:unknown}):AllowanceType {
 if(row.allowance_type!==undefined&&row.allowanceType!==undefined&&row.allowance_type!==row.allowanceType)throw new AllowanceError('invalid_allowance_terms',503);
 const value=row.allowance_type!==undefined?row.allowance_type:row.allowanceType!==undefined?row.allowanceType:'metered';
 if(value!=='metered'&&value!=='time_only')throw new AllowanceError('invalid_allowance_terms',503);
 return value;
}
export function allowanceByteLimit(row:{allowance_type?:unknown;allowanceType?:unknown;byte_limit?:unknown;byteLimit?:unknown}):string|null {
 const mode=allowanceType(row),value=row.byte_limit!==undefined?row.byte_limit:row.byteLimit;
 if(mode==='time_only'){
  if(value!==null)throw new AllowanceError('invalid_allowance_terms',503);
  return null;
 }
 if((typeof value!=='string'&&typeof value!=='bigint')||!/^\d+$/.test(String(value))||BigInt(value)<1n)throw new AllowanceError('invalid_allowance_terms',503);
 return String(value);
}
export function assertAllowanceContract(row:{allowance_type?:unknown;allowanceType?:unknown},version:AllowanceContractVersion){
 if(version===1&&allowanceType(row)==='time_only')throw new AllowanceError('upgrade_required',426);
}
// Deploying prepaid does not establish that gateways and the separately pinned
// RADIUS authority support v2. Keep public clients on v1 until that path is
// explicitly qualified. This does not gate v2 owned reads, replay or settlement.
export function advertisedAllowanceContractVersion(env:NodeJS.ProcessEnv=process.env):AllowanceContractVersion {
 return env.PASOFI_ALLOWANCE_CONTRACT_V2_ENABLED==='true'?2:1;
}
// New sales can be paused independently of owned purchases and settlement.
export function timeOnlySalesEnabled(env:NodeJS.ProcessEnv=process.env){return advertisedAllowanceContractVersion(env)===2&&env.PASOFI_TIME_ONLY_SALES_ENABLED==='true'&&timeOnlyNetworkReady(env);}
export function allowanceSaleAvailable(row:{allowance_type?:unknown;allowanceType?:unknown},siteId?:string){return allowanceType(row)==='metered'||(timeOnlySalesEnabled()&&(siteId===undefined||timeOnlyNetworkSiteEnabled(siteId)));}
export function assertAllowanceSale(row:{allowance_type?:unknown;allowanceType?:unknown},version:AllowanceContractVersion,siteId?:string){
 assertAllowanceContract(row,version);
 if(allowanceType(row)!=='time_only')return;
 if(!timeOnlySalesEnabled())throw new AllowanceError('time_only_unavailable');
 if(siteId!==undefined&&!timeOnlyNetworkSiteEnabled(siteId))throw new AllowanceError('time_only_site_unavailable');
}
export async function assertOwnedAllowanceContract(db:Pool|PoolClient,customerId:string,version:AllowanceContractVersion){
 if(version===2)return;
 const found=await db.query(`SELECT 1 FROM purchase_entitlements WHERE customer_id=$1 AND allowance_type='time_only'
  UNION ALL SELECT 1 FROM purchase_orders WHERE customer_id=$1 AND allowance_type='time_only' LIMIT 1`,[customerId]);
 if(found.rowCount)throw new AllowanceError('upgrade_required',426);
}
export function allowanceRow<T extends Record<string,any>>(row:T,version:AllowanceContractVersion):T {
 assertAllowanceContract(row,version);
 if(version===2)return {...row,allowance_type:allowanceType(row),byte_limit:allowanceByteLimit(row)};
 const {allowance_type:_mode,...legacy}=row;
 return legacy as T;
}
export function allowanceFailure(reply:FastifyReply,error:unknown){
 if(error instanceof AllowanceError)return reply.code(error.status).send({error:error.code});
 return null;
}

export function quoteAllowance(row:Record<string,any>,version:AllowanceContractVersion){
 assertAllowanceContract(row,version);
 return {...(version===2?{allowanceType:allowanceType(row)}:{}),byteLimit:allowanceByteLimit(row)};
}
