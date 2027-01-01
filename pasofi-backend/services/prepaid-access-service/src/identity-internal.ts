import {SignJWT} from 'jose';
import type {FastifyRequest} from 'fastify';
import {phonesMode} from './grants.js';

export type GuestOpening={setCookie:string}|{refused:'member_session'|'member_target'|'too_many'|'not_authenticated'};
const refusals=['member_session','member_target','too_many'] as const;
type Browser=Pick<FastifyRequest,'headers'>;
/** The session of this browser has ended, or identity gave no clear answer. */
export class IdentityError extends Error{
 constructor(public readonly code:'not_authenticated'|'identity_unavailable'){super(code);}
 get status(){return this.code==='not_authenticated'?401:503;}
}

async function ask(path:string,scope:string,demo:boolean,cookie:string|undefined,body?:object){
 const secret=process.env.INTERNAL_IDENTITY_SECRET,base=process.env.IDENTITY_URL;
 if(!secret||Buffer.byteLength(secret)<32||(!demo&&secret.startsWith('DEMO_ONLY_'))||!base)throw Error('identity_unavailable');
 const target=new URL(base);
 if(target.username||target.password||target.search||target.hash||target.pathname!=='/'||(!demo&&target.protocol!=='https:')||(demo&&!['http:','https:'].includes(target.protocol)))throw Error('identity_unavailable');
 const token=await new SignJWT({scope}).setProtectedHeader({alg:'HS256'}).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('identity').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(secret));
 const response=await fetch(new URL(path,target),{method:'POST',...(body?{body:JSON.stringify(body)}:{}),
  headers:{authorization:'Bearer '+token,...(body?{'content-type':'application/json'}:{}),...(cookie===undefined?{}:{cookie})},signal:AbortSignal.timeout(2000),redirect:'error'});
 return {status:response.status,answer:await response.json() as Record<string,unknown>|null};
}

/**
 * A guest is about to pay or to redeem a new voucher. Ends this guest's other windows that were opened
 * with a voucher code, because whoever entered that code gets its bundle and never this one. Call it
 * before anything can become a payment or a bundle: when it throws, nothing may be paid or redeemed.
 * Signed-in customers have no such windows.
 */
export async function endOtherWindows(request:Browser,demo:boolean):Promise<void>{
 const {status,answer}=await ask('/internal/v1/guest-sessions/end-others','identity:end-others',demo,request.headers.cookie??'').catch(()=>({status:0,answer:null}));
 if(status===401&&answer?.error==='not_authenticated')throw new IdentityError('not_authenticated');
 if(status!==200||typeof answer?.ended!=='number')throw new IdentityError('identity_unavailable');
}

/**
 * Asks identity to open a guest in the browser that sent this request. `setCookie` is for that
 * browser. Without `forBrowser` its cookie stays here: nothing can open then, and the answer
 * only tells whether this customer is a guest ('not_authenticated') or has an account.
 * `phones`: a code for several phones may open more windows in a day.
 */
export async function openGuest(request:Browser,demo:boolean,customerId:string,forBrowser:boolean,phones=1):Promise<GuestOpening>{
 const {status,answer}=await ask('/internal/v1/guest-sessions','identity:open-guest',demo,forBrowser?request.headers.cookie??'':undefined,{customerId,...(phones>1&&phonesMode()==='on'?{phones}:{})});
 if(status===401&&answer?.error==='not_authenticated')return {refused:'not_authenticated'};
 const refused=status===409&&refusals.find(reason=>reason===answer?.error);
 if(refused)return {refused};
 // Only the customer's own session cookie ever passes from identity to the browser.
 if(status!==200||typeof answer?.setCookie!=='string'||!(demo?/^pamofi_demo_session=[\w-]{43}; [\w=\/; -]{1,120}$/:/^__Host-pamofi_session=[\w-]{43}; [\w=\/; -]{1,120}$/).test(answer.setCookie))throw Error('identity_unavailable');
 return {setCookie:answer.setCookie};
}
