import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {persistEcoCashContext} from '../dist/ecocash-checkout.js';
import {applySimulatedEcoCashCredit} from '../dist/ecocash-credits.js';
import {unseal} from '../dist/delivery-crypto.js';

test('EcoCash context refuses time-only or missing orders before sealing or writing payer details',async()=>{
 for(const [row,code] of [[{allowance_type:'time_only'},'time_only_ecocash_unsupported'],[undefined,'ecocash_context_unavailable'],[{allowance_type:'unknown'},'ecocash_context_unavailable']]){
  const operations=[];
  const client={async query(sql,values){operations.push({sql,values});return {rows:row?[row]:[]};}};
  const config={get keys(){throw Error('Payer details must not be sealed for a rejected order');}};
  const attemptId=randomUUID();
  await assert.rejects(persistEcoCashContext(client,config,attemptId,'773047653'),{code});
  assert.equal(operations.length,1,'no payment context is written');
  assert.match(operations[0].sql,/JOIN purchase_orders/);assert.match(operations[0].sql,/FOR UPDATE OF o,a/);
  assert.deepEqual(operations[0].values,[attemptId]);
 }
});

test('metered EcoCash context still seals the original number against the exact attempt',async()=>{
 const keys={activeId:'ecocash-test',keys:{'ecocash-test':randomBytes(32)}},attemptId=randomUUID();
 const config={keys,client:{environment:'sandbox',merchantCode:'SYNTHETIC'}};
 let persisted;
 const client={async query(sql,values){
  if(sql.startsWith('SELECT o.allowance_type'))return {rows:[{allowance_type:'metered'}]};
  assert.match(sql,/^INSERT INTO ecocash_checkout_contexts/);persisted=values;return {rows:[]};
 }};
 await persistEcoCashContext(client,config,attemptId,'773047653');
 assert.equal(persisted[0],attemptId);assert.equal(persisted[1],'sandbox');assert.equal(persisted[2],'SYNTHETIC');assert.equal(persisted[7],'653');
 assert.equal(unseal({keyId:persisted[3],iv:persisted[4],cipher:persisted[5],tag:persisted[6]},keys,`ecocash:checkout:${attemptId}`),'773047653');
 assert.throws(()=>unseal({keyId:persisted[3],iv:persisted[4],cipher:persisted[5],tag:persisted[6]},keys,`ecocash:checkout:${randomUUID()}`));
});

test('simulation credit configuration rejects time-only offers before any database or voucher work',async()=>{
 const saved={APP_ENV:process.env.APP_ENV,NODE_ENV:process.env.NODE_ENV};
 Object.assign(process.env,{APP_ENV:'demo',NODE_ENV:'development'});
 try{
  const offer={bundleId:'synthetic-metered',amountMinor:75,byteLimit:'2000000000',validitySeconds:3600,validFrom:'2026-01-01T00:00:00.000Z',validUntil:'2027-01-01T00:00:00.000Z'};
  const config={merchantCode:'SYNTHETIC',currency:'USD',offers:[offer]},observation={kind:'credit',transactionId:'synthetic-payment',merchantCode:'SYNTHETIC',currency:'USD',amountMinor:75,payerPhone:'0770000001',paidAt:'2026-11-01T12:00:00.000Z'};
  let connections=0;const probe=Error('metered_config_accepted'),pool={async connect(){connections++;throw probe;}};
  for(const overrides of [{allowanceType:'time_only',byteLimit:null},{allowanceType:'time_only',byteLimit:'9223372036854775807'},{allowance_type:'time_only',byteLimit:null}]){
   await assert.rejects(applySimulatedEcoCashCredit(pool,null,{...config,offers:[{...offer,...overrides}]},observation),/time_only_ecocash_unsupported/);
  }
  for(const overrides of [{allowanceType:'unlimited'},{allowanceType:null},{allowance_type:'metered'}]){
   await assert.rejects(applySimulatedEcoCashCredit(pool,null,{...config,offers:[{...offer,...overrides}]},observation),/invalid_ecocash_offer/);
  }
  assert.equal(connections,0);
  for(const supported of [offer,{...offer,allowanceType:'metered'}]){
   await assert.rejects(applySimulatedEcoCashCredit(pool,null,{...config,offers:[supported]},observation),error=>error===probe);
  }
  assert.equal(connections,2,'legacy and explicitly metered configurations remain accepted');
 }finally{for(const [name,value] of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}}
});
