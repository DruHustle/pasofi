import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {jwtVerify} from 'jose';
import pg from 'pg';
import {buildApp} from '../dist/app.js';

// Every phone at a hotspot site shares the router's public address. All of
// these requests come from one address; limits must follow each customer or
// staff session, with a much larger ceiling for the address as a whole.
const url=process.env.PAMOFI_TEST_DATABASE_URL;
const identitySecret='test_identity_secret_at_least_32_bytes',origin='http://localhost:5173',site='198.51.100.50';
const opaque=()=>randomBytes(32).toString('base64url');
const settings=['DATABASE_URL','APP_ENV','NODE_ENV','IDENTITY_URL','INTERNAL_IDENTITY_SECRET','PUBLIC_ORIGIN','PUBLIC_ORIGIN_ALIASES','PAMOFI_COMMERCE_ENABLED',
 'VOUCHER_DELIVERY_ACTIVE_KEY_ID','VOUCHER_DELIVERY_KEYS_JSON','PAMOFI_PAYMENTS_ENABLED','PAMOFI_PAYMENT_MODE','PAMOFI_PAYMENT_PROVIDER','PAMOFI_ECOCASH_CHECKOUT_ENABLED',
 'PAYMENT_RECONCILIATION_WORKER_ENABLED','PAMOFI_TRUST_PROXY_CIDRS','DATABASE_POOL_MAX','OUTBOX_DISPATCH_ENABLED'];
function cookieValue(header,name){
 for(const part of (header??'').split(';')){const index=part.indexOf('=');if(index>0&&part.slice(0,index).trim()===name)return part.slice(index+1).trim();}
}
async function setup(){
 const pool=new pg.Pool({connectionString:url,max:4}),stationSite=randomUUID();
 const customers=new Map([[opaque(),randomUUID()],[opaque(),randomUUID()]]);
 const staff=new Map([opaque(),opaque()].map(token=>[token,{staffId:randomUUID(),role:'agent',siteIds:[stationSite],version:1,mfaVerified:true,mfaVerifiedAt:new Date().toISOString()}]));
 const server=createServer(async(req,res)=>{
  try{
   const {payload}=await jwtVerify((req.headers.authorization??'').replace(/^Bearer /,''),new TextEncoder().encode(identitySecret),{issuer:'prepaid-access',subject:'prepaid-access',audience:'identity'});
   let result;
   if(req.url==='/internal/v1/session'&&payload.scope==='identity:resolve'){const id=customers.get(cookieValue(req.headers.cookie,'pamofi_demo_session'));result=id&&{customerId:id,guest:true};}
   else if(req.url==='/internal/v1/staff/session'&&payload.scope==='staff:resolve')result=staff.get(cookieValue(req.headers.cookie,'pamofi_demo_staff_session'));
   if(!result){res.writeHead(401);res.end('{}');return;}
   res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));
  }catch{res.writeHead(401);res.end('{}');}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const saved=Object.fromEntries(settings.map(key=>[key,process.env[key]]));
 for(const key of settings)delete process.env[key];
 Object.assign(process.env,{DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',IDENTITY_URL:`http://127.0.0.1:${server.address().port}`,
  INTERNAL_IDENTITY_SECRET:identitySecret,PUBLIC_ORIGIN:origin,PAMOFI_COMMERCE_ENABLED:'true',VOUCHER_DELIVERY_ACTIVE_KEY_ID:'v1',
  VOUCHER_DELIVERY_KEYS_JSON:JSON.stringify({v1:randomBytes(32).toString('base64')}),PAMOFI_PAYMENTS_ENABLED:'true',PAMOFI_PAYMENT_MODE:'mock',
  PAYMENT_RECONCILIATION_WORKER_ENABLED:'false'});
 const app=buildApp();
 const send=(method,path,{address=site,customer,agent,key,payload}={})=>app.inject({method,url:path,remoteAddress:address,headers:{origin,
  ...(customer?{cookie:`pamofi_demo_session=${customer}`}:agent?{cookie:`pamofi_demo_staff_session=${agent}`}:{}),...(key?{'idempotency-key':key}:{})},
  ...(payload===undefined?{}:{payload})});
 return {app,pool,send,customers:[...customers.keys()],customerIds:[...customers.values()],agents:[...staff.keys()],async cleanup(){
  try{
   const ids=[...customers.values()];
   await cleanupInvoiceEvidence(pool,{customerIds:ids});
   await pool.query('DELETE FROM purchase_orders WHERE customer_id=ANY($1::uuid[])',[ids]);
  }finally{
   await app.close();await new Promise(resolve=>server.close(resolve));await pool.end();
   for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
 }};
}
async function repeat(count,request,expected){
 for(let i=0;i<count;i++){const response=await request(i);assert.equal(response.statusCode,expected,`request ${i+1}: ${response.body}`);}
}
function limited(response){
 assert.equal(response.statusCode,429,response.body);
 assert.ok(Number(response.headers['retry-after'])>0);
 assert.equal(response.headers['x-ratelimit-remaining'],'0');
}

test('two customers behind one address keep separate order and checkout limits',{skip:!url},async()=>{
 const f=await setup();
 try{
  const [first,second]=f.customers,key=opaque();
  // One customer retrying the same order is limited after 30 requests.
  const created=await f.send('POST','/v1/orders',{customer:first,key,payload:{bundleId:'mini'}});
  assert.equal(created.statusCode,201,created.body);
  await repeat(29,()=>f.send('POST','/v1/orders',{customer:first,key,payload:{bundleId:'mini'}}),200);
  limited(await f.send('POST','/v1/orders',{customer:first,key,payload:{bundleId:'mini'}}));
  // A neighbour at the same site still orders.
  const neighbour=await f.send('POST','/v1/orders',{customer:second,key:opaque(),payload:{bundleId:'mini'}});
  assert.equal(neighbour.statusCode,201,neighbour.body);

  // Checkout: 10 per customer session. These authenticated requests omit
  // the retry key, so the handler answers 400 after resolving the customer.
  const checkout=(customer)=>f.send('POST',`/v1/orders/${created.json().order.id}/checkout`,{customer,payload:{siteId:randomUUID(),methodCode:'MOCK'}});
  await repeat(10,()=>checkout(first),400);
  limited(await checkout(first));
  assert.equal((await checkout(second)).statusCode,400);
  // Requests without a session share one budget for the address.
  await repeat(10,()=>checkout(undefined),401);
  limited(await checkout(undefined));
  assert.equal((await checkout(second)).statusCode,400);
 }finally{await f.cleanup();}
});

test('unauthenticated staff requests and one busy agent never block another agent at the site',{skip:!url},async()=>{
 const f=await setup();
 try{
  const [busy,other]=f.agents;
  // Invalid sale bodies reach validation after staff authentication: 400.
  const sale=(agent)=>f.send('POST','/v1/staff/sales',{agent,key:randomUUID(),payload:{}});
  await repeat(30,()=>sale(undefined),401);
  limited(await sale(undefined));
  assert.equal((await sale(other)).statusCode,400);
  await repeat(30,()=>sale(busy),400);
  limited(await sale(busy));
  assert.equal((await sale(other)).statusCode,400);
  assert.equal((await f.send('POST','/v2/staff/sales',{agent:busy,key:randomUUID(),payload:{}})).statusCode,400,'each route version keeps its own counters');
 }finally{await f.cleanup();}
});

test('rotating session cookies still meets the per-address ceiling',{skip:!url},async()=>{
 const f=await setup();
 try{
  const address='198.51.100.51',orderId=randomUUID();
  const checkout=(customer,from=address)=>f.send('POST',`/v1/orders/${orderId}/checkout`,{address:from,customer,payload:{siteId:randomUUID(),methodCode:'MOCK'}});
  await repeat(600,()=>checkout(opaque()),401);
  limited(await checkout(opaque()));
  // The ceiling applies to known customers at that address too, and to no other address.
  limited(await checkout(f.customers[0]));
  assert.equal((await checkout(f.customers[0],'198.51.100.52')).statusCode,400);
 }finally{await f.cleanup();}
});
