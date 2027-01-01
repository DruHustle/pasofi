import {createHash,createHmac,hkdfSync,randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {buildApp} from '../../dist/app.js';
import {loadDeliveryKeys} from '../../dist/delivery-crypto.js';
import {sellVoucher} from '../../dist/vouchers.js';
import {family} from './family.mjs';
import {cleanupInvoiceEvidence} from './invoices.mjs';

const identitySecret='test_identity_secret_at_least_32_bytes',networkSecret='test_network_secret_at_least_32_bytes';
export const origin='http://localhost:5173';
/** What identity computes from the hash it stores for a session. */
export const windowKeyOf=cookie=>createHmac('sha256',Buffer.from(hkdfSync('sha256',identitySecret,'','pasofi-windows',32))).update(createHash('sha256').update(cookie).digest()).digest('hex');

/** The running service with stand-ins for identity and the network service, and a family of phones in its ledger. */
export async function phonesService(url,{env:extra={}}={}){
 const f=await family(url),sessions=new Map(),asked=[],opened=[],customers=[f.id],agent=randomUUID(),admin=randomUUID(),site=f.sites[0][0];
 const staff={admin:{staffId:admin,role:'admin',siteIds:[]},agent:{staffId:agent,role:'agent',siteIds:[site]}};
 for(const person of Object.values(staff))Object.assign(person,{version:1,mfaVerified:true,mfaVerifiedAt:new Date().toISOString()});
 const network={answer:null};
 const server=createServer(async(req,res)=>{
  const answer=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  let text='';for await(const part of req)text+=part;
  const session=sessions.get(/pamofi_demo_session=([\w-]{43})/.exec(req.headers.cookie??'')?.[1]);
  if(req.url==='/internal/v1/session')return session?answer(200,{customerId:session.customer,guest:session.guest}):answer(401,{error:'not_authenticated'});
  if(req.url==='/internal/v1/guest-sessions/end-others')return answer(200,{ended:0});
  if(req.url==='/internal/v1/delivery/capabilities')return answer(200,{enabled:true,simulation:true});
  if(req.url==='/internal/v1/guest-sessions'){
   // Without the browser's cookie it only says whether this guest could be opened.
   if(!req.headers.cookie)return answer(401,{error:'not_authenticated'});
   const body=JSON.parse(text);opened.push(body);const value=randomBytes(32).toString('base64url');sessions.set(value,{customer:body.customerId,guest:true});
   return answer(200,{setCookie:`pamofi_demo_session=${value}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`});
  }
  if(req.url==='/internal/v1/staff/session'){const person=staff[/staff=(\w+)/.exec(req.headers.cookie??'')?.[1]];return person?answer(200,person):answer(401,{});}
  if(req.url.startsWith('/internal/v1/staff/users/')){const person=Object.values(staff).find(one=>one.staffId===req.url.split('/').at(-1));return person?answer(200,{...person,status:'approved'}):answer(404,{});}
  const version=/^\/internal\/v([12])\/network\/credentials$/.exec(req.url)?.[1];
  if(version){
   const body=JSON.parse(text);asked.push(body);if(network.answer)return network.answer(answer,body);
   return answer(200,{siteId:body.siteId,nasId:body.nasId??f.sites[0][1],username:`u-${body.replayCredentialId??body.requestKey}`,password:'synthetic',expiresAt:new Date(Date.now()+300000).toISOString(),loginUrl:'http://login.test/login',...(version==='2'?{accessContractVersion:2}:{})});
  }
  answer(404,{});
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=`http://127.0.0.1:${server.address().port}`;
 const env={DATABASE_URL:url,APP_ENV:'demo',NODE_ENV:'development',PUBLIC_ORIGIN:origin,IDENTITY_URL:address,INTERNAL_IDENTITY_SECRET:identitySecret,
  NETWORK_URL:address,NOTIFICATION_URL:address,INTERNAL_NETWORK_SECRET:networkSecret,PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',INTERNAL_RADIUS_ENABLED:'true',PAMOFI_COMMERCE_ENABLED:'true',
  VOUCHER_DELIVERY_ACTIVE_KEY_ID:'v1',VOUCHER_DELIVERY_KEYS_JSON:JSON.stringify({v1:Buffer.alloc(32,17).toString('base64')}),PAYMENT_RECONCILIATION_WORKER_ENABLED:'false',PAMOFI_PAYMENTS_ENABLED:'true',PAMOFI_PAYMENT_MODE:'mock',...extra};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 for(const [index,[site]] of f.sites.entries())await f.pool.query('INSERT INTO sales_locations(id,name,enabled) VALUES($1,$2,true)',[site,`Phones test ${index+1} ${site.slice(0,8)}`]);
 const app=buildApp();
 /** A browser window or app that holds this family's session. */
 const open=({guest=true,customer=f.id}={})=>{if(!customers.includes(customer))customers.push(customer);const value=randomBytes(32).toString('base64url');sessions.set(value,{customer,guest});return {value,cookie:`pamofi_demo_session=${value}`,windowKey:windowKeyOf(value)};};
 const get=(who,path)=>app.inject({method:'GET',url:path,headers:{cookie:who.cookie}});
 const post=(who,path,payload,headers={})=>app.inject({method:'POST',url:path,headers:{origin,cookie:who.cookie,...headers},payload});
 /** What a member of staff does on the website. */
 const call=(method,path,body,who='admin',key=randomUUID())=>app.inject({method,url:path,headers:{origin,cookie:`staff=${who}`,'idempotency-key':key},...(body===undefined?{}:{payload:body})});
 const ok=async work=>{const answer=await work;if(answer.statusCode!==200)throw new Error(`${answer.statusCode} ${answer.body}`);return answer.json();};
 return {...f,app,env,sessions,asked,opened,network,site,agent,admin,window:open,get,post,call,
  /** A voucher sold by SMS, without the counter's shift and stock. */
  async voucher(bundle='week'){
   await f.pool.query('INSERT INTO agent_inventory(agent_id,bundle_id,quantity) VALUES($1,$2,100) ON CONFLICT DO NOTHING',[agent,bundle]);
   return sellVoucher(f.pool,agent,site,bundle,randomUUID(),loadDeliveryKeys(),{allowanceVersion:2});
  },
  redeem:(who,code,extra={reopen:true})=>post(who,'/v2/vouchers/redeem',{code,...extra}),
  usage:who=>ok(get(who,'/v2/usage')),session:who=>ok(get(who,'/v1/network/session')),activity:who=>ok(get(who,'/v2/usage?view=activity')),access:who=>ok(get(who,'/v2/access')),
  credentials:(who,{at=0,requestKey=randomUUID(),version=2,nas=true}={})=>post(who,`/v${version}/network/credentials`,{siteId:f.sites[at][0],...(nas?{nasId:f.sites[at][1]}:{}),requestKey}),
  disconnect:(who,connection,extra={})=>post(who,'/v1/network/disconnect',{grantId:connection.grant.id,...extra}),
  async close(){
   await app.close();await new Promise(resolve=>server.close(resolve));
   const sales=(await f.pool.query('SELECT id FROM agent_sales WHERE agent_id=$1',[agent])).rows.map(row=>row.id),owners=[customers];
   await f.pool.query('DELETE FROM commerce_audit WHERE actor_id=ANY($1::uuid[])',[[agent,admin]]);
   await f.pool.query('DELETE FROM network_account_holds WHERE customer_id=ANY($1::uuid[])',owners);await f.pool.query('DELETE FROM access_grants WHERE customer_id=ANY($1::uuid[])',owners);
   for(const table of ['payment_reviews','verified_charges'])await f.pool.query(`DELETE FROM ${table} WHERE order_id IN (SELECT id FROM purchase_orders WHERE customer_id=ANY($1::uuid[]))`,owners);
   await f.pool.query('DELETE FROM purchase_entitlements WHERE customer_id=ANY($1::uuid[])',owners);await f.pool.query('DELETE FROM receipt_pairings WHERE customer_id=ANY($1::uuid[])',owners);
   await f.pool.query('DELETE FROM voucher_cards WHERE batch_id IN (SELECT id FROM voucher_card_batches WHERE actor_id=$1)',[admin]);await f.pool.query('DELETE FROM voucher_card_batches WHERE actor_id=$1',[admin]);
   await f.pool.query('DELETE FROM event_outbox WHERE aggregate_id=ANY($1::uuid[])',[sales]);
   await cleanupInvoiceEvidence(f.pool,{saleIds:sales,customerIds:customers});
   for(const [table,column] of [['agent_sale_deliveries','sale_id'],['issued_vouchers','sale_id'],['agent_sales','id']])await f.pool.query(`DELETE FROM ${table} WHERE ${column}=ANY($1::uuid[])`,[sales]);
   for(const table of ['agent_inventory','agent_stock','inventory_allocations','cash_shifts'])await f.pool.query(`DELETE FROM ${table} WHERE agent_id=$1`,[agent]);
   const orders=(await f.pool.query('SELECT id FROM purchase_orders WHERE customer_id=ANY($1::uuid[])',owners)).rows.map(row=>row.id);
   await cleanupInvoiceEvidence(f.pool,{orderIds:orders});for(const table of ['mock_provider_payments','mock_payment_records'])await f.pool.query(`DELETE FROM ${table} WHERE order_id=ANY($1::uuid[])`,[orders]);
   await f.pool.query('DELETE FROM provider_payment_attempts WHERE order_id=ANY($1::uuid[])',[orders]);await f.pool.query('DELETE FROM purchase_orders WHERE id=ANY($1::uuid[])',[orders]);
   await f.pool.query('DELETE FROM sales_locations WHERE id=ANY($1::uuid[])',[f.sites.map(([site])=>site)]);await f.close();
   for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }};
}
