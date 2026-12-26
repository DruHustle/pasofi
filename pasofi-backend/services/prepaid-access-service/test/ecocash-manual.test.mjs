import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {approvalCode,ecocashManualConfiguration} from '../dist/ecocash-manual.js';
import {ecocashCheckoutAvailable,ecocashManualAvailable,paymentConfiguration,paymentSiteQualifier} from '../dist/checkout.js';
import {SIMULATED_PROVIDERS} from '../dist/payment-provider.js';
import {buildApp} from '../dist/app.js';

const site='33333333-3333-4333-8333-333333333333';
const live={APP_ENV:'production',NODE_ENV:'production',PAMOFI_PAYMENT_MODE:'production',PAMOFI_PAYMENTS_ENABLED:'true',
 PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',PAMOFI_RADIUS_QUALIFIED:'true',PAMOFI_ROUTER_CONTROL_QUALIFIED:'true',
 PAMOFI_ECOCASH_MANUAL_ENABLED:'true',PAMOFI_ECOCASH_MANUAL_NUMBER:'0770000001',PAMOFI_ECOCASH_MANUAL_NAME:'Synthetic Wallet',
 PAMOFI_ECOCASH_MANUAL_HOURS:'07:00-21:00',PAMOFI_ECOCASH_MANUAL_SITE_IDS_JSON:JSON.stringify([site])};
const names=[...Object.keys(live),'PAMOFI_PAYMENT_PROVIDER','ECOCASH_ENVIRONMENT','STRIPE_SECRET_KEY'];
async function withEnvironment(changes,run){
 const saved=Object.fromEntries(names.map(name=>[name,process.env[name]]));
 const apply=values=>{for(const name of names)if(values[name]===undefined)delete process.env[name];else process.env[name]=values[name];};
 apply({...live,...changes});
 try{return await run();}finally{apply(saved);}
}

test('real EcoCash payments open only when every single gate is set',async()=>{
 await withEnvironment({},()=>{
  const config=ecocashManualConfiguration(false);
  assert.equal(config.newCheckout,true);assert.equal(config.live,true);
  assert.deepEqual(config.wallet,{number:'770000001',name:'Synthetic Wallet',hours:{from:'07:00',to:'21:00'}});
  assert.deepEqual(paymentConfiguration(false),{enabled:true,mode:'production'});
  assert.equal(ecocashManualAvailable(false),true);assert.equal(ecocashCheckoutAvailable(false),false,'the automatic EcoCash checkout keeps its own switch');
  assert.equal(paymentSiteQualifier(false)(site),true);assert.equal(paymentSiteQualifier(false)(randomUUID()),false);
 });
 const closed=[
  {PAMOFI_ECOCASH_MANUAL_ENABLED:'false'},{PAMOFI_ECOCASH_MANUAL_ENABLED:'TRUE'},{PAMOFI_ECOCASH_MANUAL_ENABLED:''},{PAMOFI_PAYMENTS_ENABLED:'false'},{PAMOFI_PAYMENT_MODE:'sandbox'},
  {APP_ENV:'staging'},{NODE_ENV:'development'},{PAMOFI_CUSTOMER_NETWORK_ENABLED:'false'},{PAMOFI_RADIUS_QUALIFIED:undefined},{PAMOFI_ROUTER_CONTROL_QUALIFIED:'false'},
  {PAMOFI_ECOCASH_MANUAL_NUMBER:undefined},{PAMOFI_ECOCASH_MANUAL_NUMBER:''},{PAMOFI_ECOCASH_MANUAL_NUMBER:'12345'},{PAMOFI_ECOCASH_MANUAL_NAME:undefined},{PAMOFI_ECOCASH_MANUAL_NAME:' '},{PAMOFI_ECOCASH_MANUAL_NAME:'Bad\nName'},
  {PAMOFI_ECOCASH_MANUAL_HOURS:undefined},{PAMOFI_ECOCASH_MANUAL_HOURS:'7-21'},{PAMOFI_ECOCASH_MANUAL_HOURS:'21:00-07:00'},{PAMOFI_ECOCASH_MANUAL_HOURS:'07:00-25:00'},
  {PAMOFI_ECOCASH_MANUAL_SITE_IDS_JSON:undefined},{PAMOFI_ECOCASH_MANUAL_SITE_IDS_JSON:'[]'},{PAMOFI_ECOCASH_MANUAL_SITE_IDS_JSON:'["not-a-site"]'},{PAMOFI_ECOCASH_MANUAL_SITE_IDS_JSON:'{'},
 ];
 for(const change of closed)await withEnvironment(change,()=>{
  assert.equal(ecocashManualConfiguration(false)?.newCheckout,false,JSON.stringify(change));
  assert.deepEqual(paymentConfiguration(false),{enabled:false,mode:'disabled'},JSON.stringify(change));
  assert.equal(ecocashManualAvailable(false),false);assert.equal(paymentSiteQualifier(false)(site),false);
 });
 await withEnvironment({PAMOFI_ECOCASH_MANUAL_ENABLED:undefined},()=>assert.equal(ecocashManualConfiguration(false),null,'a deployment without the overlay has nothing to check'));
 await withEnvironment({PAMOFI_PAYMENT_PROVIDER:'ecocash_manual'},()=>assert.deepEqual(paymentConfiguration(false),{enabled:false,mode:'disabled'},'a provider name never opens payments'));
 assert.ok(SIMULATED_PROVIDERS.includes('ecocash_manual_test'));assert.ok(!SIMULATED_PROVIDERS.includes('ecocash_manual'));
});

test('without the switch there is no route, no staff screen and no advertised option',async()=>{
 const base={APP_ENV:'demo',NODE_ENV:'development',PAMOFI_PAYMENT_MODE:undefined,PAMOFI_PAYMENTS_ENABLED:'false',PAMOFI_ECOCASH_MANUAL_ENABLED:undefined};
 const url=process.env.DATABASE_URL;process.env.DATABASE_URL='postgresql://unused:unused@127.0.0.1:1/never_connect';
 try{await withEnvironment(base,async()=>{
  const app=buildApp();
  try{
   const caps=(await app.inject({url:'/v1/capabilities'})).json();
   assert.equal(caps.ecocashManual,false);assert.equal(caps.ecocashManualReview,false);
   for(const [method,path] of [['POST',`/v1/orders/${site}/ecocash-code`],['GET','/v1/staff/ecocash-payments'],['POST',`/v1/staff/ecocash-payments/${site}/confirm`],['POST',`/v1/admin/ecocash-payments/${site}/reverse`]])
    assert.equal((await app.inject({method,url:path,...(method==='POST'?{payload:{}}:{})})).statusCode,404,path);
  }finally{await app.close();}
 });}finally{if(url===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=url;}
});

test('approval codes keep what staff compare and fold only look-alike characters',()=>{
 assert.deepEqual(approvalCode(' pp261226.1327. p50037 '),{code:'PP261226.1327.P50037',key:'PP2612261327P50037'});
 assert.equal(approvalCode('PP26I226.I327.P5OO37').key,approvalCode('PP261226-1327-P50037').key,'O/0 and I/1 never make a second code');
 assert.notEqual(approvalCode('PP261226.1327.P50037').key,approvalCode('PP261226.1327.P50038').key);
 for(const wrong of [undefined,null,42,'','1234','PP12','ABCDEFGHIJ','0770000001','263770000001','770000001','+263770000001','PP261226 1327 P50037 <b>','P'.repeat(20)+'1234'.repeat(10),`PP261226.1327.P50037'; DROP`,'........1234'])
  assert.throws(()=>approvalCode(wrong),{code:'invalid_ecocash_code'},String(wrong));
});
