import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {phonesService} from './fixtures/phones-service.mjs';
import {thisPhoneOnline} from './fixtures/phones-contract/this-phone-online.ts';
import {placeFree} from './fixtures/phones-contract/place-free.ts';
import {allPlacesTaken} from './fixtures/phones-contract/all-places-taken.ts';
import {nextForFive} from './fixtures/phones-contract/next-for-five.ts';

// The pages are built on these example answers. The service has to give exactly the same fields.
process.env.PASOFI_PHONES_PER_BUNDLE='on';
const url=process.env.PAMOFI_TEST_DATABASE_URL,date=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|\+00:00)$/,day=86400;

/** The same fields and values. Times may differ by a few seconds and in how UTC is written, ids may be others. */
function same(actual,expected,names,path=''){
 if(expected&&typeof expected==='object'){
  assert.ok(actual&&typeof actual==='object',`${path}: ${JSON.stringify(actual)}`);
  assert.deepEqual(Object.keys(actual).sort(),Object.keys(expected).sort(),`fields of ${path||'the answer'}`);
  for(const field of Object.keys(expected))same(actual[field],expected[field],names,`${path}.${field}`);
 }else if(typeof expected==='string'&&date.test(expected)){
  assert.match(String(actual),date,path);assert.ok(Math.abs(Date.parse(actual)-Date.parse(expected))<20000,`${path}: ${actual} instead of ${expected}`);
 }else if(typeof expected==='string'&&/^(([0-9a-f])\2{7}-|[A-Z2-9]{4}-)/.test(expected)){
  // One name in the example always stands for one thing of the service.
  if(names.has(expected))assert.equal(actual,names.get(expected),path);else{assert.equal(typeof actual,'string',path);assert.ok(![...names.values()].includes(actual),path);names.set(expected,actual);}
 }else assert.deepEqual(actual,expected,path);
}
async function compare(s,who,example){
 const names=new Map(),[access,usage,session,activity]=[await s.access(who),await s.usage(who),await s.session(who),await s.activity(who)],site=`Phones test 1 ${s.site.slice(0,8)}`;
 const named=value=>JSON.parse(JSON.stringify(value).replaceAll(site,'Synthetic current hotspot'));
 // A page asks for updates of the bundles it shows.
 const withUpdates=await s.get(who,`/v2/usage?entitlementIds=${usage.entitlementUpdates[0]?.id??access.entitlements[0].id}`);assert.equal(withUpdates.statusCode,200,withUpdates.body);
 for(const [name,answer] of Object.entries({access,usage:withUpdates.json(),session,activity}))same(named(answer),example[name],names,name);
}
const withService=(name,work)=>test(name,{skip:!url},async()=>{const s=await phonesService(url);try{await work(s);}finally{await s.close();}});
/** Opens a bundle with a code and sets when it was bought and started. */
async function opened(s,who,bundle,{bought,started=null,used=0}){
 const {code}=await s.voucher(bundle),answer=await s.redeem(who,code);assert.equal(answer.statusCode,200,answer.body);
 const id=answer.json().entitlementId;
 await s.pool.query(`UPDATE purchase_entitlements SET purchased_at=now()-make_interval(secs=>$2),start_by=now()-make_interval(secs=>$2)+interval '30 days',
   activated_at=now()-make_interval(secs=>$3::float8),consumed_bytes=$4 WHERE id=$1`,[id,bought,started,used]);
 return id;
}
/** A connection as the router's reports leave it. */
async function connection(s,entitlement,{who,issued=3600,reported,charged,reserved}){
 await s.pool.query(`INSERT INTO access_grants(id,customer_id,entitlement_id,site_id,nas_id,request_key,generation,state,reserved_bytes,charged_bytes,download_high,issued_at,deadline,accounting_session_id,accounting_started_at,last_accounting_at,allowance_type,access_contract_version,phone_key,window_key,shared)
  SELECT gen_random_uuid(),customer_id,id,$2,$3,gen_random_uuid(),gen_random_uuid(),'active',$4,$5,$5,now()-make_interval(secs=>$6),LEAST(activated_at+make_interval(secs=>validity_seconds),now()-make_interval(secs=>$6)+interval '24 hours'),gen_random_uuid()::text,now()-make_interval(secs=>$6),now()-make_interval(secs=>$7),allowance_type,2,decode(md5(random()::text)||md5(random()::text),'hex'),decode($8,'hex'),true
  FROM purchase_entitlements WHERE id=$1`,[entitlement,s.site,s.sites[0][1],reserved,charged,issued,reported,who?.windowKey??s.window().windowKey]);
}

withService('this phone is online, and so is one more',async s=>{
 const who=s.window(),week=await opened(s,who,'week',{bought:90000,started:day,used:4250000000});
 await connection(s,week,{who,reported:30,charged:250000000,reserved:16500000000});await connection(s,week,{reported:20,charged:500000000,reserved:16500000000});
 await compare(s,who,thisPhoneOnline());
});
withService('a place is free',async s=>{
 const who=s.window(),id=await s.buy(3,{bytes:null,bundle:'unlimited-week-v1'});
 await s.pool.query("UPDATE purchase_entitlements SET purchased_at=now()-interval '90000 seconds',start_by=now()-interval '90000 seconds'+interval '30 days',activated_at=now()-interval '1 day',consumed_bytes=4250000000 WHERE id=$1",[id]);
 await connection(s,id,{reported:20,charged:4250000000,reserved:null});
 await compare(s,who,placeFree());
});
withService('all places are taken',async s=>{
 const who=s.window(),week=await opened(s,who,'week',{bought:90000,started:day,used:4250000000});
 for(const reported of [20,40,50])await connection(s,week,{reported,charged:250000000,reserved:16500000000});
 await compare(s,who,allPlacesTaken());
 // Sign-in details are given all the same; the router's page then offers the move.
 assert.equal((await s.credentials(who)).statusCode,200);
});
withService('a bundle for one phone runs, and the next one works on five',async s=>{
 const who=s.window(),mini=await opened(s,who,'mini',{bought:90000,started:day,used:500000000});await opened(s,who,'month-80gb-v1',{bought:7200});
 await connection(s,mini,{who,reported:30,charged:250000000,reserved:1750000000});
 await compare(s,who,nextForFive());
});
