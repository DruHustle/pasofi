import {test} from 'node:test';
import assert from 'node:assert/strict';
import {grantRadiusReply,paidRateReply} from '../dist/radius-app.js';

const site='11111111-1111-4111-8111-111111111111';
const other='22222222-2222-4222-8222-222222222222';
const now=Date.parse('2026-11-30T00:00:00Z');
const base={grantId:'33333333-3333-4333-8333-333333333333',generation:'44444444-4444-4444-8444-444444444444',deadline:new Date(now+3600000).toISOString()};
function qualification(t){
 const env={PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:JSON.stringify([site])};
 const old=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
 Object.assign(process.env,env);
 t.after(()=>{for(const[key,value]of Object.entries(old)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
}
test('metered v1 and v2 retain both exact byte-limit words and the existing session controls',()=>{
 const legacy=grantRadiusReply({...base,reservedBytes:'5000000000'},1,site,now);
 const upgraded=grantRadiusReply({...base,contractVersion:2,allowanceType:'metered',reservedBytes:'5000000000'},2,site,now);
 const {'reply:Class':legacyClass,...legacyControls}=legacy;
 const {'reply:Class':upgradedClass,...upgradedControls}=upgraded;
 assert.deepEqual(upgradedControls,legacyControls);
 assert.equal(legacy['reply:Mikrotik-Total-Limit'],705032704);
 assert.equal(legacy['reply:Mikrotik-Total-Limit-Gigawords'],1);
 assert.equal(legacy['reply:Session-Timeout'],3570);
 assert.equal(legacy['reply:Acct-Interim-Interval'],60);
 assert.equal(Buffer.from(legacyClass.value[0].slice(2),'hex').toString(),`pamofi:${base.grantId}:${base.generation}`);
 assert.equal(Buffer.from(upgradedClass.value[0].slice(2),'hex').toString(),`pasofi:${base.grantId}:${base.generation}`);
 assert.deepEqual(paidRateReply(),{'reply:Mikrotik-Rate-Limit':'5M/15M'});
});
test('qualified v2 time-only access omits both byte caps while retaining correlation, timeout and interim accounting',t=>{
 qualification(t);
 const grant={...base,contractVersion:2,allowanceType:'time_only',reservedBytes:null};
 const reply=grantRadiusReply(grant,2,site,now);
 assert.deepEqual(Object.keys(reply).sort(),['reply:Acct-Interim-Interval','reply:Class','reply:Session-Timeout']);
 assert.equal(reply['reply:Session-Timeout'],3570);
 assert.equal(reply['reply:Acct-Interim-Interval'],60);
 assert.deepEqual(reply['reply:Class'],grantRadiusReply({...base,contractVersion:2,allowanceType:'metered',reservedBytes:'1'},2,site,now)['reply:Class']);
 assert.equal(grantRadiusReply(grant,2,site,now+15000)['reply:Session-Timeout'],3555,'a retry never resets the absolute deadline');
 assert.throws(()=>grantRadiusReply(grant,2,other,now));
 process.env.PAMOFI_TIME_ONLY_NETWORK_ENABLED='false';
 assert.throws(()=>grantRadiusReply(grant,2,site,now));
 assert.equal(grantRadiusReply({...base,reservedBytes:'1'},1,site,now)['reply:Mikrotik-Total-Limit'],1,'pausing time-only does not pause metered');
});
test('missing quotas or a mismatched contract never imply unlimited access',t=>{
 qualification(t);
 for(const version of [1,2])for(const reservedBytes of [undefined,null,'0','-1',1,'1.1','18446744073709551616']){
  const grant={...base,reservedBytes,...(version===2?{contractVersion:2,allowanceType:'metered'}:{})};
  assert.throws(()=>grantRadiusReply(grant,version,site,now),`${version}:${String(reservedBytes)}`);
 }
 for(const fields of [{},{contractVersion:1,allowanceType:'time_only'},{contractVersion:2,allowanceType:'unknown'},{contractVersion:2,allowanceType:'time_only',reservedBytes:'18446744073709551615'},{contractVersion:2,allowanceType:'time_only',reservedBytes:undefined}]){
  assert.throws(()=>grantRadiusReply({...base,reservedBytes:null,...fields},2,site,now));
 }
 assert.throws(()=>grantRadiusReply({...base,contractVersion:2,allowanceType:'time_only',reservedBytes:null},1,site,now));
 for(const deadline of ['invalid',new Date(now+30000).toISOString(),new Date(now+86500000).toISOString()]){
  assert.throws(()=>grantRadiusReply({...base,deadline,contractVersion:2,allowanceType:'time_only',reservedBytes:null},2,site,now));
 }
});
