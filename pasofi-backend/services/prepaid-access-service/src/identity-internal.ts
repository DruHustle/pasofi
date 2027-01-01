import {SignJWT} from 'jose';
import type {FastifyRequest} from 'fastify';

export type GuestOpening={setCookie:string}|{refused:'member_session'|'member_target'|'too_many'|'not_authenticated'};
const refusals=['member_session','member_target','too_many'] as const;

/**
 * Asks identity to open a guest in the browser that sent this request. `setCookie` is for that
 * browser. Without `forBrowser` its cookie stays here: nothing can open then, and the answer
 * only tells whether this customer is a guest ('not_authenticated') or has an account.
 */
export async function openGuest(request:Pick<FastifyRequest,'headers'>,demo:boolean,customerId:string,forBrowser:boolean):Promise<GuestOpening>{
 const secret=process.env.INTERNAL_IDENTITY_SECRET,base=process.env.IDENTITY_URL;
 if(!secret||Buffer.byteLength(secret)<32||(!demo&&secret.startsWith('DEMO_ONLY_'))||!base)throw Error('identity_unavailable');
 const target=new URL(base);
 if(target.username||target.password||target.search||target.hash||target.pathname!=='/'||(!demo&&target.protocol!=='https:')||(demo&&!['http:','https:'].includes(target.protocol)))throw Error('identity_unavailable');
 const token=await new SignJWT({scope:'identity:open-guest'}).setProtectedHeader({alg:'HS256'}).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('identity').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(secret));
 const response=await fetch(new URL('/internal/v1/guest-sessions',target),{method:'POST',body:JSON.stringify({customerId}),
  headers:{authorization:'Bearer '+token,'content-type':'application/json',...(forBrowser?{cookie:request.headers.cookie??''}:{})},signal:AbortSignal.timeout(2000),redirect:'error'});
 const answer=await response.json() as {setCookie?:unknown;error?:unknown}|null;
 if(response.status===401&&answer?.error==='not_authenticated')return {refused:'not_authenticated'};
 const refused=response.status===409&&refusals.find(reason=>reason===answer?.error);
 if(refused)return {refused};
 // Only the customer's own session cookie ever passes from identity to the browser.
 if(response.status!==200||typeof answer?.setCookie!=='string'||!(demo?/^pamofi_demo_session=[\w-]{43}; [\w=\/; -]{1,120}$/:/^__Host-pamofi_session=[\w-]{43}; [\w=\/; -]{1,120}$/).test(answer.setCookie))throw Error('identity_unavailable');
 return {setCookie:answer.setCookie};
}
