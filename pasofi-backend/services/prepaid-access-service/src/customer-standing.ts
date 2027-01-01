import {SignJWT} from 'jose';
import type {Standing} from './rejoin.js';

// The network service waits two seconds for the whole answer.
const timeoutMs=1000;

/**
 * Whether this customer still has an open session. Signing out on every device or
 * deleting the account ends it, and with it the sign-in by Wi-Fi address. Throws
 * when the identity service gives no clear answer.
 */
export async function customerStanding(customerId:string,windowKey?:string):Promise<Standing> {
  const demo=process.env.APP_ENV==='demo'&&process.env.NODE_ENV==='development';
  const secret=process.env.INTERNAL_IDENTITY_SECRET,base=new URL(process.env.IDENTITY_URL||'');
  if(!secret||Buffer.byteLength(secret)<32||(!demo&&secret.startsWith('DEMO_ONLY_'))||(base.protocol!=='https:'&&!(demo&&base.protocol==='http:'))||
    base.username||base.password||base.pathname!=='/'||base.search||base.hash)throw new Error('identity_unavailable');
  const token=await new SignJWT({scope:'identity:standing'}).setProtectedHeader({alg:'HS256'}).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('identity').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(secret));
  const response=await fetch(new URL(`/internal/v1/customers/${encodeURIComponent(customerId)}/standing${windowKey?`?window=${windowKey}`:''}`,base),{headers:{authorization:`Bearer ${token}`},redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
  const answer:unknown=response.ok?await response.json():null;
  if(!answer||typeof answer!=='object'||!('open' in answer)||typeof answer.open!=='boolean')throw new Error('identity_unavailable');
  const {window,endedAt}=answer as {window?:unknown;endedAt?:unknown};
  if(window==='ended'&&typeof endedAt==='string'&&Number.isFinite(Date.parse(endedAt)))return {open:answer.open,window,endedAt};
  return window==='open'||window==='signed-out'?{open:answer.open,window}:{open:answer.open};
}
