import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {issueBenchVoucher,redeemVoucher} from '../dist/vouchers.js';
import {issueGrant} from '../dist/grants.js';

const url=process.env.PAMOFI_TEST_DATABASE_URL;
test('bench voucher redeems once and admits only its assigned site', {skip:!url}, async()=>{
 const pool=new pg.Pool({connectionString:url});
 const site=randomUUID(),other=randomUUID(),issue=randomUUID(),customer=randomUUID(),key=randomBytes(32);
 let grant;
 try {
  await pool.query("INSERT INTO sales_locations(id,name) VALUES ($1,'QA bench'),($2,'Other bench')",[site,other]);
  const [code,retry]=await Promise.all([issueBenchVoucher(pool,issue,site,key),issueBenchVoucher(pool,issue,site,key)]);
  assert.equal(code,retry);
  await assert.rejects(issueBenchVoucher(pool,issue,other,key),{code:'bench_issue_unavailable'});
  const first=await redeemVoucher(pool,customer,code);
  assert.equal((await redeemVoucher(pool,customer,code)).entitlementId,first.entitlementId);
  await assert.rejects(redeemVoucher(pool,randomUUID(),code),{code:'invalid_or_used'});
  await assert.rejects(issueGrant(pool,customer,other,randomUUID(),randomUUID(),'bench-other'),{code:'no_usable_entitlement'});
  grant=await issueGrant(pool,customer,site,randomUUID(),randomUUID(),'bench-ok');
  assert.equal(Number(grant.reserved_bytes),8*1024*1024);
  await assert.rejects(pool.query('UPDATE access_grants SET site_id=$1 WHERE id=$2',[other,grant.id]),/site mismatch/);
  const v=(await pool.query('SELECT sale_id,ecocash_credit_id FROM issued_vouchers WHERE bench_issue_id=$1',[issue])).rows[0];
  assert.deepEqual(v,{sale_id:null,ecocash_credit_id:null});
 } finally {
  if(grant)await pool.query('DELETE FROM access_grants WHERE id=$1',[grant.id]);
  await pool.query('DELETE FROM purchase_entitlements WHERE customer_id=$1',[customer]);
  await pool.query('DELETE FROM issued_vouchers WHERE bench_issue_id=$1',[issue]);
  await pool.query('DELETE FROM bench_voucher_issues WHERE id=$1',[issue]);
  await pool.query('DELETE FROM sales_locations WHERE id IN ($1,$2)',[site,other]);
  await pool.end();
 }
});
