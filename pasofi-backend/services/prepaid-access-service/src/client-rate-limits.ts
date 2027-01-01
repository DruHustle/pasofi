import {createHmac,randomBytes} from 'node:crypto';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';

// Every phone at a hotspot site leaves through the router's NAT, often behind
// Starlink CGNAT as well, so one public address can carry a whole site or
// several sites. Route limits therefore count each client by its own
// credential (customer or staff session cookie, printer or request key) and
// fall back to the address only for requests that carry none. A far larger
// per-address ceiling still bounds a caller who rotates credentials.
//
// The client limit is checked first. A request it rejects is not counted
// against the address ceiling, so one client repeating a request cannot use up
// the shared budget of everyone else at its site. Resolving the session would
// need a call to identity, so the cookie value itself is the client key.

// Keys are HMACs under a per-process secret: the limiter never holds session
// tokens or values that match hashes stored by another service.
const keySecret=randomBytes(32);
const opaque=/^[A-Za-z0-9_-]{43}$/;

/** A limiter key for a bounded non-empty string value, or null. */
export function credentialKey(kind:string,value:unknown):string|null{
 if(typeof value!=='string'||value.length<1||value.length>4096)return null;
 return kind+':'+createHmac('sha256',keySecret).update(kind).update('\0').update(value).digest('base64url');
}
/** A limiter key for a 43-character opaque credential, or null if malformed. */
export function opaqueKey(kind:string,value:unknown):string|null{
 return typeof value==='string'&&opaque.test(value)?credentialKey(kind,value):null;
}
/** The first value of a named cookie in the forwarded Cookie header. */
export function cookieValue(request:FastifyRequest,name:string):string|undefined{
 const header=request.headers.cookie;
 if(typeof header!=='string'||header.length>16384)return undefined;
 for(const part of header.split(';')){
  const index=part.indexOf('=');
  if(index<0||part.slice(0,index).trim()!==name)continue;
  let value=part.slice(index+1).trim();
  if(value.length>1&&value.startsWith('"')&&value.endsWith('"'))value=value.slice(1,-1);
  if(value.includes('%')){try{value=decodeURIComponent(value);}catch{/* keep the raw value */}}
  return value;
 }
 return undefined;
}
/** A field of an object request body (parsed, not yet validated). */
export function bodyField(request:FastifyRequest,name:string):unknown{
 const body=request.body;
 return body&&typeof body==='object'&&!Array.isArray(body)?(body as Record<string,unknown>)[name]:undefined;
}

export type SiteLimit={
 /** Requests per window for one client key; also the shared budget of keyless requests from one address. */
 max:number;
 /** Requests per window from one address across all of its clients. */
 ceiling:number;
 timeWindow?:string|number;
 /** The client's key, or null when the request carries no usable credential. */
 key:(request:FastifyRequest)=>string|null;
};
export const SITE_CEILING=600;

function retryText(seconds:number){
 const minutes=Math.round(seconds/60);
 return seconds>=60?`${minutes} minute${minutes===1?'':'s'}`:`${seconds} second${seconds===1?'':'s'}`;
}
function reject(reply:FastifyReply,max:number,seconds:number):never{
 reply.header('x-ratelimit-limit',max).header('x-ratelimit-remaining',0).header('x-ratelimit-reset',seconds).header('retry-after',seconds);
 throw Object.assign(new Error(`Rate limit exceeded, retry in ${retryText(seconds)}`),{statusCode:429});
}

/**
 * A route hook (onRequest, or preValidation for a body key) enforcing a client
 * limit and then the per-address ceiling. Responses match @fastify/rate-limit:
 * 429 with Retry-After and the x-ratelimit headers. Call once per route so
 * each route keeps its own counters, as the plugin's route options did.
 */
export function siteRateLimit(app:FastifyInstance,limit:SiteLimit){
 if(!Number.isInteger(limit.max)||!Number.isInteger(limit.ceiling)||limit.max<1||limit.ceiling<limit.max)throw Error('invalid site rate limit');
 const timeWindow=limit.timeWindow??'1 minute';
 const client=app.createRateLimit({max:limit.max,timeWindow,keyGenerator:request=>limit.key(request)??'address:'+request.ip});
 const address=app.createRateLimit({max:limit.ceiling,timeWindow,keyGenerator:request=>request.ip});
 return async function siteRateLimitHook(request:FastifyRequest,reply:FastifyReply){
  const own=await client(request);
  if(own.isAllowed)return;
  if(own.isExceeded)reject(reply,own.max,own.ttlInSeconds);
  const shared=await address(request);
  if(!shared.isAllowed&&shared.isExceeded)reject(reply,shared.max,shared.ttlInSeconds);
  reply.header('x-ratelimit-limit',own.max).header('x-ratelimit-remaining',own.remaining).header('x-ratelimit-reset',own.ttlInSeconds);
 };
}

/** A further limit for all windows of one customer together. It is counted once the customer is known. */
export function customerLimit(app:FastifyInstance,max:number){
 const customers=new WeakMap<FastifyRequest,string>();
 const count=app.createRateLimit({max,timeWindow:'1 minute',keyGenerator:request=>customers.get(request)!});
 return async(customerId:string,request:FastifyRequest,reply:FastifyReply)=>{
  customers.set(request,customerId);
  const all=await count(request);
  if(!all.isAllowed&&all.isExceeded)reject(reply,all.max,all.ttlInSeconds);
 };
}
/** The cookie that holds a customer's session. Identity issues it. */
export const customerCookieName=(demo:boolean)=>demo?'pamofi_demo_session':'__Host-pamofi_session';
/** Per-route limiters keyed by the session cookies identity issues. */
export function clientRateLimits(app:FastifyInstance,demo:boolean){
 const customerCookie=customerCookieName(demo);
 const staffCookie=demo?'pamofi_demo_staff_session':'__Host-pamofi_staff_session';
 const customerKey=(request:FastifyRequest)=>opaqueKey('customer',cookieValue(request,customerCookie));
 const staffKey=(request:FastifyRequest)=>opaqueKey('staff',cookieValue(request,staffCookie));
 return {
  customerKey,staffKey,
  /** Customer routes: each customer session has its own budget. */
  customer:(max:number,ceiling=SITE_CEILING)=>siteRateLimit(app,{max,ceiling,key:customerKey}),
  /** Staff routes: each staff session has its own budget. */
  staff:(max:number,ceiling=SITE_CEILING)=>siteRateLimit(app,{max,ceiling,key:staffKey}),
 };
}
export type ClientRateLimits=ReturnType<typeof clientRateLimits>;
