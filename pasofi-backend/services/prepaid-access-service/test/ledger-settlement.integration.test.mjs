import {cleanupInvoiceEvidence} from './fixtures/invoices.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {issueGrant,markNasRestart,recordAccounting,reconcileGrant,quotaOverrunToleranceBytes} from '../dist/grants.js';

// Common hotspot endings must close without operator review, so a customer can
// reconnect after running out of data, a lost Accounting-Start or Stop, or a
// router restart. Contradictory or held evidence still goes to an operator.
const url=process.env.PAMOFI_TEST_DATABASE_URL;
const MiB=1024n*1024n;
async function fixture(limit=8n*MiB){
 const pool=new pg.Pool({connectionString:url,max:6}),customer=randomUUID(),site=randomUUID(),nas=randomUUID(),orders=[],entitlements=[];
 const buy=async(bytes=limit)=>{
  const order=randomUUID(),entitlement=randomUUID();orders.push(order);entitlements.push(entitlement);
  await pool.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at) VALUES($1,$2,$3,'mini',50,'USD',$4,604800,'payment_confirmed',now()+interval '15 minutes')",[order,customer,randomUUID(),bytes.toString()]);
  await pool.query("INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,start_by) VALUES($1,$2,$3,'mini',$4,604800,now()+interval '30 days')",[entitlement,order,customer,bytes.toString()]);
  return entitlement;
 };
 const entitlement=await buy();
 const connect=async()=>{
  const sessionId=`settle-${randomUUID()}`,grant=await issueGrant(pool,customer,site,nas,randomUUID(),sessionId);
  return {grant,event:{grantId:grant.id,siteId:site,nasId:nas,generation:grant.generation,sessionId}};
 };
 const grantRow=id=>pool.query('SELECT state,accounting_anomaly,accounting_started_at,charged_bytes::text AS charged,upload_high::text AS up,download_high::text AS down,disconnect_requested_at FROM access_grants WHERE id=$1',[id]).then(r=>r.rows[0]);
 const entitlementRow=id=>pool.query('SELECT consumed_bytes::text AS consumed,activated_at FROM purchase_entitlements WHERE id=$1',[id]).then(r=>r.rows[0]);
 // Evidence the reconciler would post: credential fenced `fencedAgo` ms ago, router absent now.
 // One reading of the database clock gives both times, so a millisecond tick
 // between two readings can never put the fence after the observation, and the
 // fence is never earlier than the grant's database issue time.
 const observe=async(event,absent,fencedAgo,seenAgo=0)=>{
  const now=(await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime()-seenAgo;
  return reconcileGrant(pool,{...event,observationId:randomUUID(),observedAt:new Date(now).toISOString(),credentialRevokedAt:new Date(now-fencedAgo).toISOString(),absent});
 };
 const absent=(event,fencedAgo,seenAgo)=>observe(event,true,fencedAgo,seenAgo);
 const age=(id,{issued='10 minutes',accounting=null})=>pool.query(`UPDATE access_grants SET issued_at=now()-$2::interval,last_accounting_at=CASE WHEN $3::interval IS NULL THEN last_accounting_at ELSE now()-$3::interval END WHERE id=$1`,[id,issued,accounting]);
 const cleanup=async()=>{
  await pool.query('DELETE FROM network_account_holds WHERE customer_id=$1',[customer]);
  await pool.query('DELETE FROM access_grants WHERE customer_id=$1',[customer]);
  await pool.query('DELETE FROM purchase_entitlements WHERE customer_id=$1',[customer]);
  await cleanupInvoiceEvidence(pool,{orderIds:orders});await pool.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[orders]);
  await pool.end();
 };
 return {pool,customer,site,nas,entitlement,buy,connect,grantRow,entitlementRow,observe,absent,age,cleanup};
}

test('running out of data within the router tolerance closes at the reservation and allows the next bundle',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n});
  // RouterOS cuts the session a moment after the limit: the counters overshoot slightly.
  const over={...event,upload:1n*MiB,download:7n*MiB+300000n};
  const interim=await recordAccounting(f.pool,{...over,kind:'interim'});
  assert.deepEqual(interim,{state:'active',chargedBytes:(8n*MiB).toString()});
  let g=await f.grantRow(grant.id);
  assert.equal(g.accounting_anomaly,false);assert.ok(g.disconnect_requested_at,'an exhausted grant is cut off');
  // Stored under the ledger's own labels, see migration 052.
  assert.equal(g.down,(1n*MiB).toString());assert.equal(g.up,(7n*MiB+300000n).toString(),'raw counters are kept as evidence');
  assert.equal((await recordAccounting(f.pool,{...over,kind:'stop'})).state,'uncertain');
  assert.equal((await f.absent(event,0)).closed,true);
  assert.equal((await f.entitlementRow(f.entitlement)).consumed,(8n*MiB).toString(),'the excess is never debited');
  const next=await f.buy(5n*MiB);
  const again=await f.connect();
  assert.equal((await f.pool.query('SELECT entitlement_id FROM access_grants WHERE id=$1',[again.grant.id])).rows[0].entitlement_id,next);
 }finally{await f.cleanup();}
});

test('an overrun beyond the router tolerance still needs an operator',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n});
  const over={...event,upload:0n,download:8n*MiB+quotaOverrunToleranceBytes+1n};
  assert.equal((await recordAccounting(f.pool,{...over,kind:'interim'})).state,'uncertain');
  await recordAccounting(f.pool,{...over,kind:'stop'});
  assert.equal((await f.absent(event,0)).closed,false);
  await f.age(grant.id,{accounting:'5 minutes'});
  assert.equal((await f.absent(event,300000)).closed,false,'quiet time never settles an anomaly');
  assert.equal((await f.grantRow(grant.id)).accounting_anomaly,true);
 }finally{await f.cleanup();}
});

test('a lost Accounting-Start is started by the first Interim and billed',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  const interim=await recordAccounting(f.pool,{...event,kind:'interim',upload:1000n,download:2000n});
  assert.deepEqual(interim,{state:'active',chargedBytes:'3000'});
  const g=await f.grantRow(grant.id);assert.ok(g.accounting_started_at);assert.equal(g.accounting_anomaly,false);
  const e=await f.entitlementRow(f.entitlement);assert.equal(e.consumed,'3000');assert.ok(e.activated_at);
  // The delayed Start the adapter sends with zero counters changes nothing.
  assert.deepEqual(await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n}),{state:'active',chargedBytes:'3000'});
  assert.equal((await recordAccounting(f.pool,{...event,kind:'stop',upload:1500n,download:2500n})).state,'uncertain');
  assert.equal((await f.absent(event,0)).closed,true);
  assert.equal((await f.entitlementRow(f.entitlement)).consumed,'4000');
 }finally{await f.cleanup();}
});

test('a session whose Stop was lost closes at its last counters only after a quiet, fenced absence',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n});
  await recordAccounting(f.pool,{...event,kind:'interim',upload:400n,download:600n});
  // Just fenced: a Stop may still be on its way.
  assert.equal((await f.absent(event,0)).closed,false);
  await assert.rejects(f.connect(),{code:'session_pending_or_active'});
  // Accounting went quiet recently: still wait.
  await f.age(grant.id,{accounting:'30 seconds'});
  assert.equal((await f.absent(event,180000)).closed,false);
  await f.age(grant.id,{accounting:'5 minutes'});
  const closed=await f.absent(event,180000);
  assert.equal(closed.closed,true);
  assert.equal((await f.grantRow(grant.id)).charged,'1000');
  assert.equal((await f.entitlementRow(f.entitlement)).consumed,'1000');
  const detail=(await f.pool.query("SELECT detail FROM grant_reconciliation_events WHERE grant_id=$1 AND kind='closed'",[grant.id])).rows[0].detail;
  assert.deepEqual(detail,{settlement:'without_stop'});
  // A delayed Stop that agrees with the settlement is harmless.
  assert.equal((await recordAccounting(f.pool,{...event,kind:'stop',upload:400n,download:600n})).state,'closed');
  await f.connect();
 }finally{await f.cleanup();}
});

// RouterOS gives a Stop up after three tries, nine seconds. Nothing but a restart or
// the phone's own question may shorten the two minutes, and never below that.
for(const [why,mark] of [
 ['after a router restart',f=>markNasRestart(f.pool,f.site,f.nas)],
 ['when its phone asks to come back',(f,id)=>f.pool.query('UPDATE access_grants SET rejoin_asked_at=clock_timestamp() WHERE id=$1',[id])]
])test(`a session whose Stop was lost closes after 15 seconds instead of 120 ${why}`,{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n});
  await recordAccounting(f.pool,{...event,kind:'interim',upload:400n,download:600n});
  await f.age(grant.id,{accounting:'100 seconds'});
  // Gone for 40 seconds already, but nothing says that the Stop was lost.
  assert.equal((await f.absent(event,60000,40000)).closed,false);
  assert.equal((await f.absent(event,60000,20000)).closed,false);
  await mark(f,grant.id);
  assert.equal((await f.grantRow(grant.id)).disconnect_requested_at,null,'the router is asked before anybody is cut off');
  // Every part of the shorter time counts: the age of the revoked sign-in,
  assert.equal((await f.absent(event,14000)).closed,false);
  // the last accounting,
  await f.age(grant.id,{accounting:'14 seconds'});await mark(f,grant.id);
  assert.equal((await f.absent(event,60000)).closed,false);
  await f.age(grant.id,{accounting:'100 seconds'});
  // and no sighting of the session since it was first missing.
  await f.observe(event,false,60000,10000);
  assert.equal((await f.absent(event,60000)).closed,false);
  await f.pool.query("DELETE FROM grant_reconciliation_events WHERE grant_id=$1 AND kind='present'",[grant.id]);
  assert.equal((await f.absent(event,60000)).closed,true);
  assert.equal((await f.grantRow(grant.id)).charged,'1000');
  assert.equal((await f.entitlementRow(f.entitlement)).consumed,'1000');
  assert.equal((await recordAccounting(f.pool,{...event,kind:'stop',upload:400n,download:600n})).state,'closed');
  await f.connect();
 }finally{await f.cleanup();}
});

test('one missing sighting is not enough: the Stop of a session that just ended may still be on its way',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n});
  await recordAccounting(f.pool,{...event,kind:'interim',upload:400n,download:600n});
  await f.age(grant.id,{accounting:'59 seconds'});
  await markNasRestart(f.pool,f.site,f.nas);
  assert.equal((await f.absent(event,59000)).closed,false);
  // It arrives now, with the usage since the last Interim. That is no incident.
  assert.equal((await recordAccounting(f.pool,{...event,kind:'stop',upload:500n,download:900n})).chargedBytes,'1400');
  assert.equal((await f.absent(event,59000)).closed,true);
  assert.equal((await f.entitlementRow(f.entitlement)).consumed,'1400');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM network_account_holds WHERE customer_id=$1',[f.customer])).rows[0].n,0);
 }finally{await f.cleanup();}
});

test('accounting after the mark brings back the two minutes',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  await markNasRestart(f.pool,f.site,f.nas);
  await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n});
  await f.pool.query("UPDATE access_grants SET issued_at=now()-interval '10 minutes',restart_seen_at=now()-interval '61 seconds',last_accounting_at=now()-interval '60 seconds' WHERE id=$1",[grant.id]);
  assert.equal((await f.absent(event,60000,40000)).closed,false);
  assert.equal((await f.absent(event,60000)).closed,false);
  await f.age(grant.id,{accounting:'121 seconds'});
  assert.equal((await f.absent(event,121000)).closed,true);
 }finally{await f.cleanup();}
});

test('a grant that never started closes without activating or charging the bundle',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  await f.age(grant.id,{issued:'10 minutes'});
  assert.equal((await f.absent(event,180000)).closed,true);
  const e=await f.entitlementRow(f.entitlement);assert.equal(e.consumed,'0');assert.equal(e.activated_at,null);
  const detail=(await f.pool.query("SELECT detail FROM grant_reconciliation_events WHERE grant_id=$1 AND kind='closed'",[grant.id])).rows[0].detail;
  assert.deepEqual(detail,{settlement:'never_started'});
  await f.connect();
 }finally{await f.cleanup();}
});

test('a held account never settles automatically',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n});
  await f.pool.query("INSERT INTO network_account_holds(customer_id,grant_id,reason) VALUES($1,$2,'counter_review')",[f.customer,grant.id]);
  await f.age(grant.id,{accounting:'5 minutes'});
  assert.equal((await f.absent(event,180000)).closed,false);
  assert.equal((await f.grantRow(grant.id)).state,'uncertain');
 }finally{await f.cleanup();}
});

test('a queued bundle keeps its full start window while an earlier bundle is running',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const queued=await f.buy(5n*MiB),lapsed=await f.buy(5n*MiB);
  await f.pool.query("UPDATE purchase_entitlements SET purchased_at=now()-interval '40 days',start_by=now()-interval '10 days' WHERE id=$1",[lapsed]);
  const {grant,event}=await f.connect();
  assert.equal((await f.pool.query('SELECT entitlement_id FROM access_grants WHERE id=$1',[grant.id])).rows[0].entitlement_id,f.entitlement);
  await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n});
  const row=id=>f.pool.query(`SELECT e.start_by,a.activated_at+make_interval(secs=>a.validity_seconds) AS earlier_ends,e.start_by-e.purchased_at AS spare
    FROM purchase_entitlements e,purchase_entitlements a WHERE e.id=$1 AND a.id=$2`,[id,f.entitlement]).then(r=>r.rows[0]);
  const q=await row(queued);
  assert.equal(q.start_by.getTime()-q.earlier_ends.getTime(),30*86400*1000,'30 days to start after the earlier bundle ends');
  const l=await row(lapsed);
  assert.ok(l.start_by.getTime()<Date.now(),'a bundle that had already lapsed is not revived');
  // Every later session of the same bundle used to push the date out again.
  await recordAccounting(f.pool,{...event,kind:'stop',upload:10n,download:10n});
  assert.equal((await f.absent(event,0)).closed,true);
  const next=await f.connect();
  assert.equal((await f.pool.query('SELECT entitlement_id FROM access_grants WHERE id=$1',[next.grant.id])).rows[0].entitlement_id,f.entitlement);
  await recordAccounting(f.pool,{...next.event,kind:'start',upload:0n,download:0n});
  assert.equal((await row(queued)).start_by.getTime(),q.start_by.getTime(),'a second session does not extend it further');
 }finally{await f.cleanup();}
});

test('an Interim overtaken by its Stop is ignored, and one beyond the Stop still needs review',{skip:!url},async()=>{
 const f=await fixture();
 try{
  const {grant,event}=await f.connect();
  await recordAccounting(f.pool,{...event,kind:'start',upload:0n,download:0n});
  await recordAccounting(f.pool,{...event,kind:'stop',upload:300n,download:700n});
  const before=await f.grantRow(grant.id);
  assert.equal((await recordAccounting(f.pool,{...event,kind:'interim',upload:200n,download:600n})).chargedBytes,'1000');
  assert.deepEqual(await f.grantRow(grant.id),before);
  assert.equal(before.accounting_anomaly,false);
  await recordAccounting(f.pool,{...event,kind:'interim',upload:301n,download:700n});
  assert.equal((await f.grantRow(grant.id)).accounting_anomaly,true);
 }finally{await f.cleanup();}
});
