import {test} from 'node:test';
import assert from 'node:assert/strict';
import {databasePoolMax} from '../dist/database-pool.js';
import {buildApp} from '../dist/app.js';

test('DATABASE_POOL_MAX accepts integers from 1 to 50 and otherwise stops startup',()=>{
  assert.equal(databasePoolMax(3,undefined),3);
  assert.equal(databasePoolMax(3,''),3);
  for(const [raw,value] of [['1',1],[' 4 ',4],['50',50]])assert.equal(databasePoolMax(3,raw),value);
  for(const raw of ['0','51','-1','1.5','010','ten'])assert.throws(()=>databasePoolMax(3,raw),/DATABASE_POOL_MAX must be an integer from 1 to 50/);
});

test('notification refuses to build with an invalid pool size',()=>{
  const keys=['DATABASE_URL','DATABASE_POOL_MAX'],saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  // Rejected before any connection or worker starts.
  Object.assign(process.env,{DATABASE_URL:'postgresql://unused:unused@127.0.0.1:9/unused',DATABASE_POOL_MAX:'51'});
  try{assert.throws(()=>buildApp(),/DATABASE_POOL_MAX/);}
  finally{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});
