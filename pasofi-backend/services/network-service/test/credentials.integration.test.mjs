import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { issueRadiusCredential } from '../dist/credentials.js';
const url=process.env.PASOFI_TEST_NETWORK_DATABASE_URL;
test('credential retries return one encrypted, NAS-bound secret without extending expiry',{skip:!url},async()=>{
 const pool=new pg.Pool({connectionString:url,max:10}), customerId=randomUUID(),nasId=randomUUID(),otherNas=randomUUID(),requestKey=randomUUID(),site=randomUUID();
 const key={version:1,key:randomBytes(32)},input={customerId,nasId,requestKey};
 try{
  await pool.query('INSERT INTO radius_nas(id,site_id,client_name,enabled) VALUES($1,$2,$3,true),($4,$2,$5,true)',[nasId,site,`a_${nasId.replaceAll('-','')}`,otherNas,`b_${otherNas.replaceAll('-','')}`]);
  const rows=await Promise.all(Array.from({length:8},()=>issueRadiusCredential(pool,input,key)));
  assert.equal(new Set(rows.map(r=>r.username)).size,1);assert.equal(new Set(rows.map(r=>r.password)).size,1);assert.equal(new Set(rows.map(r=>r.expiresAt.getTime())).size,1);
  assert.match(rows[0].password,/^[A-Za-z0-9_-]{43}$/);
  const saved=await pool.query('SELECT id,secret_hash,encrypted_secret,secret_key_version FROM radius_credentials WHERE customer_id=$1',[customerId]);
  assert.equal(saved.rowCount,1);assert.equal(saved.rows[0].secret_key_version,1);
  assert.deepEqual(saved.rows[0].secret_hash,createHash('sha256').update(rows[0].password).digest());
  assert.equal(saved.rows[0].encrypted_secret.includes(Buffer.from(rows[0].password)),false);
  // Recreate the ciphertext format issued by the previous binary and replay its original delivery.
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key.key,nonce);
  cipher.setAAD(Buffer.from(`pamofi-radius-credential:${saved.rows[0].id}:${customerId}:${nasId}:${key.version}`));
  const ciphertext=Buffer.concat([cipher.update(rows[0].password,'utf8'),cipher.final()]);
  await pool.query('UPDATE radius_credentials SET encrypted_secret=$1 WHERE id=$2',[Buffer.concat([nonce,cipher.getAuthTag(),ciphertext]),saved.rows[0].id]);
  const restored=await issueRadiusCredential(pool,input,key);assert.deepEqual(restored,rows[0]);
  await assert.rejects(issueRadiusCredential(pool,{...input,nasId:otherNas},key),{code:'idempotency_conflict'});
  await assert.rejects(issueRadiusCredential(pool,input,{version:2,key:key.key}),{code:'credential_key_unavailable'});
  await assert.rejects(issueRadiusCredential(pool,input,{version:1,key:randomBytes(32)}),{code:'credential_unavailable'});
  await pool.query('UPDATE radius_nas SET enabled=false WHERE id=$1',[nasId]);
  await assert.rejects(issueRadiusCredential(pool,input,key),{code:'credential_expired'});
  await assert.rejects(issueRadiusCredential(pool,{...input,requestKey:randomUUID()},key),{code:'nas_unavailable'});
  await pool.query('UPDATE radius_nas SET enabled=true WHERE id=$1',[nasId]);
  await pool.query("UPDATE radius_credentials SET expires_at=now()-interval '1 second' WHERE customer_id=$1",[customerId]);
  await assert.rejects(issueRadiusCredential(pool,input,key),{code:'credential_expired'});
 }finally{await pool.query('DELETE FROM radius_credentials WHERE customer_id=$1',[customerId]);await pool.query('DELETE FROM radius_nas WHERE id=ANY($1::uuid[])',[[nasId,otherNas]]);await pool.end();}
});

test('the issuance lock binds a selected site to its registered NAS and safe login context',{skip:!url},async()=>{
 const pool=new pg.Pool({connectionString:url}),customerId=randomUUID(),otherCustomer=randomUUID(),nasId=randomUUID(),siteId=randomUUID(),otherSite=randomUUID(),requestKey=randomUUID();
 const key={version:1,key:randomBytes(32)},input={customerId,nasId,siteId,requestKey};
 try {
  await pool.query("INSERT INTO radius_nas(id,site_id,client_name,enabled,login_url) VALUES($1,$2,$3,true,'https://selected.example.test/login')",[nasId,siteId,`selected_${nasId.replaceAll('-','')}`]);
  await assert.rejects(issueRadiusCredential(pool,{...input,siteId:otherSite},key),{code:'nas_unavailable'});
  assert.equal((await pool.query('SELECT count(*)::int AS total FROM radius_credentials WHERE customer_id=$1',[customerId])).rows[0].total,0);
  const selected=await issueRadiusCredential(pool,input,key);
  assert.equal(selected.siteId,siteId);assert.equal(selected.nasId,nasId);assert.equal(selected.loginUrl,'https://selected.example.test/login');
  const replayCredentialId=(await pool.query('SELECT id FROM radius_credentials WHERE customer_id=$1 AND request_key=$2',[customerId,requestKey])).rows[0].id;
  assert.deepEqual(await issueRadiusCredential(pool,{...input,replayCredentialId},key),selected);
  for(const changed of [{customerId:otherCustomer},{requestKey:randomUUID()},{replayCredentialId:randomUUID()}])await assert.rejects(issueRadiusCredential(pool,{...input,replayCredentialId,...changed},key),{code:'credential_not_replayable'});
  await assert.rejects(issueRadiusCredential(pool,{...input,siteId:otherSite},key),{code:'nas_unavailable'});
  await pool.query('UPDATE radius_nas SET site_id=$2 WHERE id=$1',[nasId,otherSite]);
  await assert.rejects(issueRadiusCredential(pool,input,key),{code:'nas_unavailable'});
  await assert.rejects(issueRadiusCredential(pool,{...input,requestKey:randomUUID()},key),{code:'nas_unavailable'});
  assert.equal((await pool.query('SELECT count(*)::int AS total FROM radius_credentials WHERE customer_id=$1',[customerId])).rows[0].total,1);
 } finally {await pool.query('DELETE FROM radius_credentials WHERE customer_id=ANY($1::uuid[])',[[customerId,otherCustomer]]);await pool.query('DELETE FROM radius_nas WHERE id=$1',[nasId]);await pool.end();}
});

test('credential capability is immutable, version-bound and cannot silently upgrade an existing retry key',{skip:!url},async()=>{
 const pool=new pg.Pool({connectionString:url,max:5}),customerId=randomUUID(),nasId=randomUUID(),siteId=randomUUID(),requestKey=randomUUID();
 const key={version:1,key:randomBytes(32)},legacy={customerId,nasId,requestKey};
 try{
  await pool.query('INSERT INTO radius_nas(id,site_id,client_name,enabled) VALUES($1,$2,$3,true)',[nasId,siteId,`contract_${nasId.replaceAll('-','')}`]);
  const first=await issueRadiusCredential(pool,legacy,key);
  assert.equal(Object.hasOwn(first,'accessContractVersion'),false,'the v1 response remains unchanged');
  await assert.rejects(issueRadiusCredential(pool,{...legacy,accessContractVersion:2},key),{code:'credential_contract_conflict'});
  assert.deepEqual(await issueRadiusCredential(pool,legacy,key),first);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM radius_credentials WHERE customer_id=$1',[customerId])).rows[0].n,1);
  const upgraded={customerId,nasId,requestKey:randomUUID(),accessContractVersion:2};
  const delivered=await issueRadiusCredential(pool,upgraded,key);
  assert.equal(delivered.accessContractVersion,2);
  const stored=(await pool.query('SELECT id,access_contract_version FROM radius_credentials WHERE customer_id=$1 AND request_key=$2',[customerId,upgraded.requestKey])).rows[0];
  assert.equal(stored.access_contract_version,2);
  const replays=await Promise.all(Array.from({length:4},()=>issueRadiusCredential(pool,{...upgraded,replayCredentialId:stored.id},key)));
  assert.ok(replays.every(item=>item.username===delivered.username&&item.password===delivered.password&&item.expiresAt.getTime()===delivered.expiresAt.getTime()&&item.accessContractVersion===2));
  await assert.rejects(issueRadiusCredential(pool,{...upgraded,accessContractVersion:1},key),{code:'credential_contract_conflict'});
  await assert.rejects(pool.query('UPDATE radius_credentials SET access_contract_version=1 WHERE id=$1',[stored.id]),{code:'23514',constraint:'radius_credential_contract_immutable'});
  await pool.query("UPDATE radius_credentials SET expires_at=clock_timestamp()-interval '1 second' WHERE customer_id=$1 AND request_key=$2",[customerId,requestKey]);
  await assert.rejects(issueRadiusCredential(pool,{...legacy,accessContractVersion:2},key),{code:'credential_expired'},'a definitively expired old credential permits explicit fresh-key recovery');
 }finally{await pool.query('DELETE FROM radius_credentials WHERE customer_id=$1',[customerId]);await pool.query('DELETE FROM radius_nas WHERE id=$1',[nasId]);await pool.end();}
});
