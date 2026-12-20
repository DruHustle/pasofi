import {test} from 'node:test';
import assert from 'node:assert/strict';
import {databasePoolMax} from '../dist/database-pool.js';
import {buildApp} from '../dist/app.js';

test('DATABASE_POOL_MAX accepts integers from 1 to 50 and otherwise stops startup',()=>{
  assert.equal(databasePoolMax(10,undefined),10);
  assert.equal(databasePoolMax(10,''),10);
  assert.equal(databasePoolMax(10,'  '),10);
  for(const [raw,value] of [['1',1],['6',6],[' 12 ',12],['50',50]])assert.equal(databasePoolMax(10,raw),value);
  for(const raw of ['0','51','100','-1','1.5','1e1','010','ten','0x10','5 5'])assert.throws(()=>databasePoolMax(10,raw),/DATABASE_POOL_MAX must be an integer from 1 to 50/);
});

test('prepaid access refuses to build with an invalid pool size and accepts a valid one',async()=>{
  const keys=['DATABASE_URL','DATABASE_POOL_MAX','OUTBOX_DISPATCH_ENABLED','PAYMENT_RECONCILIATION_WORKER_ENABLED'],saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  // Never contacted: the pool connects only when a query runs, and workers stay off.
  Object.assign(process.env,{DATABASE_URL:'postgresql://unused:unused@127.0.0.1:9/unused',OUTBOX_DISPATCH_ENABLED:'false',PAYMENT_RECONCILIATION_WORKER_ENABLED:'false'});
  try{
    process.env.DATABASE_POOL_MAX='abc';
    assert.throws(()=>buildApp(),/DATABASE_POOL_MAX/);
    process.env.DATABASE_POOL_MAX='12';
    const app=buildApp();await app.close();
  }finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});
