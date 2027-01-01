import {createHash,randomUUID} from 'node:crypto';
import pg from 'pg';
import {issueGrant,recordAccounting,reconcileGrant} from '../../dist/grants.js';
import {rejoin,whyRefused} from '../../dist/rejoin.js';
import {resolveNetworkReview} from '../../dist/network-admin.js';
import {cleanupInvoiceEvidence} from './invoices.mjs';

export const GB=1000000000n;
export const key=text=>createHash('sha256').update(text).digest('hex');
/** One setting of the switch for some work, whatever the whole run uses. */
export async function withSwitch(mode,work){
 const before=process.env.PASOFI_PHONES_PER_BUNDLE;process.env.PASOFI_PHONES_PER_BUNDLE=mode;
 try{return await work();}finally{if(before===undefined)delete process.env.PASOFI_PHONES_PER_BUNDLE;else process.env.PASOFI_PHONES_PER_BUNDLE=before;}
}
/** 'in', or the word and number with which the ledger refuses a sign-in. */
export const answerOf=work=>work.then(()=>'in',error=>error.code+(error.phones?`=${error.phones}`:''));

/** One customer with several phones at two sites. Every phone is known by a name. */
export async function family(url,{sites=[[randomUUID(),randomUUID()],[randomUUID(),randomUUID()]],max=12}={}){
 const pool=new pg.Pool({connectionString:url,max}),id=randomUUID(),orders=[],known={};
 // No bytes: a bundle without a data limit. `ago`: bought that many seconds ago.
 const buy=async(phones,{bytes=5n*GB,seconds=604800,ago=0,bundle='mini'}={})=>{
  const order=randomUUID(),entitlement=randomUUID(),mode=bytes===null?'time_only':'metered',amount=bytes===null?null:String(bytes);orders.push(order);
  await pool.query(`INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at,allowance_type,phones)
   VALUES($1,$2,$3,$4,50,'USD',$5,$6,'payment_confirmed',now()+interval '15 minutes',$7,$8)`,[order,id,randomUUID(),bundle,amount,seconds,mode,phones]);
  await pool.query(`INSERT INTO purchase_entitlements(id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,purchased_at,start_by,allowance_type)
   VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()-make_interval(secs=>$7),now()+interval '30 days',$8)`,[entitlement,order,id,bundle,amount,seconds,ago,mode]);
  return entitlement;
 };
 const phone=(name,at=0)=>known[`${name}@${at}`]??={keys:[],phoneKey:key(id+name),at};
 // Like the network service, a phone's request key is remembered only when it was let in.
 const connected=(grant,requestKey,sessionId,device)=>{
  if(!device.keys.includes(requestKey))device.keys.push(requestKey);
  const [siteId,nasId]=sites[device.at];
  return device.last={grant,requestKey,event:{grantId:grant.id,siteId,nasId,generation:grant.generation,sessionId}};
 };
 const version=row=>row?2:1;
 /** Signs in with details from PasoFi's pages. */
 const join=async(name,{at=0,windowKey,timeOnly=false}={})=>{
  const device=phone(name,at),requestKey=randomUUID(),sessionId=`s-${requestKey}`;
  return connected(await issueGrant(pool,id,...sites[at],requestKey,sessionId,version(timeOnly),[...device.keys],{phoneKey:device.phoneKey,windowKey}),requestKey,sessionId,device);
 };
 /** Asks by its Wi-Fi address. Answers a connection, or the word for the router's page. */
 const ask=async(name,{at=0,tap=false,take,windowKey,standing=async()=>true,timeOnly=false}={})=>{
  const device=phone(name,at),requestKey=randomUUID(),sessionId=`s-${requestKey}`;
  const answer=await rejoin(pool,{customerId:id,siteId:sites[at][0],nasId:sites[at][1],requestKey,sessionId,tap,contractVersion:version(timeOnly),priorKeys:[...device.keys],phoneKey:device.phoneKey,windowKey,take},standing);
  return answer.refused?answer.refused+(answer.refused==='phones'?`=${answer.phones}`:''):connected(answer.grant,requestKey,sessionId,device);
 };
 /** What the router's page says after a refused sign-in. */
 const why=async(name,{at=0,windowKey}={})=>{
  const device=phone(name,at),answer=await whyRefused(pool,{customerId:id,siteId:sites[at][0],nasId:sites[at][1],requestKey:randomUUID(),sessionId:`s-${randomUUID()}`,contractVersion:1,priorKeys:[...device.keys],phoneKey:device.phoneKey,windowKey});
  return answer.refused+(answer.refused==='phones'?`=${answer.phones}`:'');
 };
 const packet=(connection,kind,download=0n,extra={})=>recordAccounting(pool,{...connection.event,kind,upload:0n,download,...extra});
 const online=async(names,options)=>{const all=[];for(const name of names){const connection=await join(name,options);await packet(connection,'start');all.push(connection);}return all;};
 /** What clean-up reports after it asked the router. `fenced`: the sign-in details ended that long ago. */
 const router=async(connection,absent=true,{fenced=130000}={})=>{
  const now=(await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
  return reconcileGrant(pool,{...connection.event,observationId:randomUUID(),observedAt:new Date(now).toISOString(),credentialRevokedAt:new Date(now-fenced).toISOString(),absent});
 };
 const row=async connection=>(await pool.query('SELECT * FROM access_grants WHERE id=$1',[connection.grant.id])).rows[0];
 /** This connection reported last so many seconds ago. */
 const silentFor=(connection,seconds)=>pool.query("UPDATE access_grants SET issued_at=LEAST(issued_at,now()-interval '1 hour'),accounting_started_at=now()-interval '1 hour',last_accounting_at=now()-make_interval(secs=>$2) WHERE id=$1",[connection.grant.id,seconds]);
 /** Closed without its Stop, as clean-up does after the router no longer knew it. */
 const closedEarly=connection=>pool.query("UPDATE access_grants SET state='closed',closed_at=now(),absent_verified_at=now() WHERE id=$1",[connection.grant.id]);
 const settle=async(connection,download)=>{
  const {version:expectedVersion}=(await pool.query('SELECT review_version::text AS version FROM access_grants WHERE id=$1',[connection.grant.id])).rows[0];
  return resolveNetworkReview(pool,connection.grant.id,randomUUID(),randomUUID(),{expectedVersion,finalUpload:'0',finalDownload:String(download),reason:'Checked the final counters',evidenceReference:'fixture-router-observation'}).then(()=>'settled',error=>error.code);
 };
 const open=async()=>(await pool.query("SELECT count(*)::int AS n FROM access_grants WHERE customer_id=$1 AND state<>'closed'",[id])).rows[0].n;
 const held=async()=>(await pool.query('SELECT reason FROM network_account_holds WHERE customer_id=$1',[id])).rows[0]?.reason??null;
 const used=async entitlement=>BigInt((await pool.query('SELECT consumed_bytes::text AS used FROM purchase_entitlements WHERE id=$1',[entitlement])).rows[0].used);
 const close=async()=>{
  for(const table of ['network_account_holds','network_operator_resolutions','access_grants'])await pool.query(table==='network_operator_resolutions'
   ?'DELETE FROM network_operator_resolutions WHERE grant_id IN (SELECT id FROM access_grants WHERE customer_id=$1)':`DELETE FROM ${table} WHERE customer_id=$1`,[id]);
  await pool.query('DELETE FROM purchase_entitlements WHERE customer_id=$1',[id]);
  await cleanupInvoiceEvidence(pool,{orderIds:orders});await pool.query('DELETE FROM purchase_orders WHERE customer_id=$1',[id]);await pool.end();
 };
 return {pool,id,sites,orders,buy,phone,join,ask,why,packet,online,router,row,silentFor,closedEarly,settle,open,held,used,close};
}
