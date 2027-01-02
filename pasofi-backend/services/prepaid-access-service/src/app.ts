import {withEcoCashManualStates} from './ecocash-manual.js';
import {allowanceType,assertAllowanceContract,assertAllowanceSale,assertOwnedAllowanceContract,timeOnlySalesEnabled,allowanceFailure} from './allowances.js';
import { publicOrigins } from './public-origins.js';
import Fastify, { type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import pg from 'pg';
import type Stripe from 'stripe';
import { registerRadiusInternal } from './radius-internal.js';
import {phonesMode} from './grants.js';
import {registerCommerce} from './commerce.js';
import {registerCheckout,paymentConfiguration} from './checkout.js';
import {registerCustomerNetwork} from './network-lifecycle.js';
import {trustedProxyCidrs} from './proxy.js';
import {clientRateLimits,customerCookieName} from './client-rate-limits.js';
import {windowOf,withPhones} from './own-phone.js';
import {databasePoolMax} from './database-pool.js';
import {registerUsage} from './usage.js';
import {returnCodes} from './vouchers.js';
import {loadDeliveryKeys} from './delivery-crypto.js';
import type {UsageIdentity} from './usage-activity.js';
import {InvoiceError,invoiceDeliverySchema,normalizeInvoiceDelivery,saveOrderInvoiceIntent,assertOrderInvoiceIntent} from './invoices.js';
import {AgentCheckoutError,agentCheckoutSourceSchema,parseAgentCheckoutSource,agentCheckoutConfiguration,prepareAgentOrder,claimAgentOrder,assertAgentOrderReplay,withAgentCheckoutSources} from './agent-checkouts.js';
const { Pool } = pg;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function buildApp(demoStripeClient?: Stripe) {
  // A misspelt switch must stop the start, not quietly mean `off`.
  phonesMode();
  const app = Fastify({ logger: false, bodyLimit: 16384, trustProxy:trustedProxyCidrs() });
  // Default 10, plus the outbox dispatcher's own connection (server.ts), stays
  // within the runtime role's CONNECTION LIMIT 12.
  const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, max: databasePoolMax(10), connectionTimeoutMillis: 2000 }) : null;
  // pg emits an error when an idle pooled connection is dropped. Keep the
  // process alive so readiness can report the outage and later reconnect.
  pool?.on('error', () => { console.error('Prepaid database connection unavailable'); });
  const demo = process.env.APP_ENV === 'demo' && process.env.NODE_ENV === 'development';
  const deliveryKeys = loadDeliveryKeys();
  app.register(rateLimit, { global: false });
  // Register routes only after the plugin has installed its onRoute hook.
  // Otherwise route-level rateLimit settings are silently ignored.
  app.after(error=>{
  if(error)throw error;
  // Customers at one hotspot site share a public address: count each by its
  // own session (see client-rate-limits.ts), never the whole site at once.
  const limits=clientRateLimits(app,demo);
  // Account and internal authority responses must never be reused by a cache.
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  });
  const checkout=paymentConfiguration(demo),windowKey=windowOf(customerCookieName(demo));
  const stopCheckout=registerCheckout(app,pool,demo,customer,originAllowed,demoStripeClient);
  const customerSites=registerCommerce(app,pool,demo,customer,originAllowed,activityIdentity);
  registerCustomerNetwork(app,pool,demo,customer,originAllowed,customerSites,windowKey);
  registerUsage(app,pool,customer,activityIdentity,windowKey);
  app.addHook('onClose', async () => { await stopCheckout(); if (pool) await pool.end(); });
  registerRadiusInternal(app,pool,demo);
  app.get('/health/live', async () => ({ status: 'ok', service: 'prepaid-access' }));
  app.get('/health/ready', async (_request, reply) => {
    if (!pool) return reply.code(503).send({ status: 'not_ready' });
    try { await pool.query('SELECT 1'); return { status: 'ready' }; }
    catch { return reply.code(503).send({ status: 'not_ready' }); }
  });
  for(const version of [1,2] as const) app.get(`/v${version}/bundles`, async (_request, reply) => {
    if (!pool) return reply.code(503).send({ error: 'catalogue_unavailable' });
    try { const result = await pool.query("SELECT id, price_minor, currency, byte_limit::text, validity_seconds, allowance_type, phones FROM bundle_versions WHERE published = true AND (allowance_type='metered' OR $1::boolean) ORDER BY price_minor,id",[version===2&&timeOnlySalesEnabled()]); return { products: result.rows.map(row=>withPhones(row,version)), candidate: demo, ...(version===2?{contractVersion:2}:{}) }; }
    catch { return reply.code(503).send({ error: 'catalogue_unavailable' }); }
  });
  async function resolvedCustomer(request: FastifyRequest): Promise<{customerId:string;guest?:boolean} | null> {
    const secret = process.env.INTERNAL_IDENTITY_SECRET;
    const base = process.env.IDENTITY_URL;
    if (!secret || Buffer.byteLength(secret) < 32 || !base || (!demo && secret.startsWith('DEMO_ONLY_'))) throw new Error('identity unavailable');
    const parsed = new URL(base);
    if ((!demo && parsed.protocol !== 'https:') || (demo && !['http:','https:'].includes(parsed.protocol)) || parsed.username || parsed.password || parsed.pathname !== '/') throw new Error('identity unavailable');
    const token = await new SignJWT({ scope:'identity:resolve' }).setProtectedHeader({alg:'HS256'}).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('identity').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(secret));
    const response = await fetch(new URL('/internal/v1/session', parsed), { headers: { authorization: `Bearer ${token}`, cookie: request.headers.cookie ?? '' }, signal: AbortSignal.timeout(2000), redirect:'error' });
    if (response.status === 401) return null;
    if (!response.ok) throw new Error('identity unavailable');
    const data: unknown = await response.json();
    if (typeof data !== 'object' || data === null || !('customerId' in data) || typeof data.customerId !== 'string' || !uuid.test(data.customerId)) throw new Error('invalid identity response');
    return {customerId:data.customerId,...('guest' in data&&typeof data.guest==='boolean'?{guest:data.guest}:{})};
  }
  async function customer(request:FastifyRequest):Promise<string|null>{return (await resolvedCustomer(request))?.customerId??null;}
  async function activityIdentity(request:FastifyRequest):Promise<UsageIdentity|null>{
    const identity=await resolvedCustomer(request);if(!identity)return null;
    // An older or malformed identity response cannot silently grant account
    // history. Roll out identity first; allowance/recovery stays compatible.
    if(typeof identity.guest!=='boolean')throw Error('identity classification unavailable');
    return {customerId:identity.customerId,guest:identity.guest};
  }
  function originAllowed(request: FastifyRequest) { const origins = publicOrigins(process.env.PUBLIC_ORIGIN, process.env.PUBLIC_ORIGIN_ALIASES, demo); return typeof request.headers.origin === 'string' && origins?.has(request.headers.origin) === true; }
  for(const version of [1,2] as const) app.get<{Querystring:{requestKey?:string}}>(`/v${version}/orders`, {
    schema:{querystring:{type:'object',additionalProperties:false,properties:{
      requestKey:{type:'string',minLength:16,maxLength:128,pattern:'^[A-Za-z0-9_-]{16,128}$'}
    }}}
  }, async (request, reply) => {
    if (!pool) return reply.code(503).send({ error:'unavailable' });
    try {
      const id = await customer(request); if (!id) return reply.code(401).send({ error:'not_authenticated' });
      await assertOwnedAllowanceContract(pool,id,version);
      const {requestKey}=request.query;
      if(requestKey!==undefined){
        // Recover only this customer's original quote, even if its bundle or
        // checkout is now unavailable. A lookup never creates or retries payment.
        const rows=await pool.query('SELECT id,bundle_id,price_minor,currency,byte_limit::text,validity_seconds,allowance_type,phones,status,created_at,quote_expires_at,purchase_mode FROM purchase_orders WHERE customer_id=$1 AND idempotency_key=$2 LIMIT 1',[id,requestKey]);
        return {customerId:id,lookupKey:requestKey,orders:await withEcoCashManualStates(pool,await withAgentCheckoutSources(pool,rows.rows.map(row=>withPhones(row,version))))};
      }
      const rows = await pool.query('SELECT id,bundle_id,price_minor,currency,byte_limit::text,validity_seconds,allowance_type,phones,status,created_at,quote_expires_at,purchase_mode FROM purchase_orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 100',[id]);
      return { customerId:id,orders:await withEcoCashManualStates(pool,await withAgentCheckoutSources(pool,rows.rows.map(row=>withPhones(row,version)))) };
    } catch(error) { return allowanceFailure(reply,error)??reply.code(503).send({error:'unavailable'}); }
  });
  for(const version of [1,2] as const) app.get<{Querystring:{limit:number;offset:number}}>(`/v${version}/access`, {
    schema:{querystring:{type:'object',additionalProperties:false,properties:{
      limit:{type:'integer',minimum:1,maximum:100,default:100},
      offset:{type:'integer',minimum:0,maximum:1000000,default:0}
    }}}
  }, async (request, reply) => {
    if (!pool) return reply.code(503).send({ error:'unavailable' });
    try {
      const who = await resolvedCustomer(request); if (!who) return reply.code(401).send({error:'not_authenticated'});
      const id = who.customerId;
      await assertOwnedAllowanceContract(pool,id,version);
      const {limit,offset}=request.query;
      // Keep usable access visible even after a customer has more than a page
      // of old purchases. Active access precedes the FIFO queue; history follows.
      const rows = await pool.query(`SELECT id,bundle_id,allowance_type,byte_limit::text,consumed_bytes::text,validity_seconds,purchased_at,start_by,activated_at,revoked_at,phones
        FROM purchase_entitlements WHERE customer_id=$1
        ORDER BY CASE
          WHEN revoked_at IS NULL AND (allowance_type='time_only' OR consumed_bytes<byte_limit) AND activated_at IS NOT NULL
            AND activated_at+make_interval(secs=>validity_seconds)>now() THEN 0
          WHEN revoked_at IS NULL AND (allowance_type='time_only' OR consumed_bytes<byte_limit) AND activated_at IS NULL AND start_by>=now() THEN 1
          ELSE 2 END, purchased_at,id
        LIMIT $2 OFFSET $3`,[id,limit+1,offset]);
      const hasMore=rows.rows.length>limit,shown=rows.rows.slice(0,limit);
      const codes=await returnCodes(pool,{id,guest:who.guest===true},shown.map(row=>row.id),deliveryKeys);
      return { customerId:id,entitlements:shown.map(row=>({...withPhones(row,version),...(codes.has(row.id)?{returnCode:codes.get(row.id)}:{})})),hasMore,nextOffset:hasMore?offset+limit:null };
    } catch(error) { return allowanceFailure(reply,error)??reply.code(503).send({error:'unavailable'}); }
  });
  for(const version of [1,2] as const) app.post<{Body:{bundleId:string;mode?:'demo'|'checkout';invoiceDelivery?:unknown;agentCheckout?:unknown}}>(`/v${version}/orders`, {
    onRequest:limits.customer(30),
    schema:{body:{type:'object',required:['bundleId'],additionalProperties:false,properties:{
      bundleId:{type:'string',minLength:1,maxLength:40,pattern:'^[a-z][a-z0-9-]{0,39}$'},
      mode:{type:'string',enum:['demo','checkout'],default:'demo'},invoiceDelivery:invoiceDeliverySchema,agentCheckout:agentCheckoutSourceSchema,
    }}},
  }, async (request, reply) => {
    if (!demo&&request.body.mode!=='checkout') return reply.code(404).send({error:'not_found'});
    if (!pool) return reply.code(503).send({error:'unavailable'});
    if (!originAllowed(request)) return reply.code(403).send({error:'origin_rejected'});
    const key=request.headers['idempotency-key'];
    if(typeof key!=='string'||!/^[A-Za-z0-9_-]{16,128}$/.test(key))return reply.code(400).send({error:'invalid_idempotency_key'});
    try {
      const source=parseAgentCheckoutSource(request.body.agentCheckout);
      if(source&&request.body.mode!=='checkout')throw new AgentCheckoutError('invalid_agent_checkout',400);
      const id=await customer(request);if(!id)return reply.code(401).send({error:'not_authenticated'});
      const invoiceDelivery=normalizeInvoiceDelivery(request.body.invoiceDelivery),client=await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['order:'+id+':'+key]);
        const existing=await client.query('SELECT id,bundle_id,price_minor,currency,byte_limit::text,validity_seconds,allowance_type,phones,status,created_at,quote_expires_at,purchase_mode FROM purchase_orders WHERE customer_id=$1 AND idempotency_key=$2',[id,key]);
        if(existing.rowCount){
          assertAllowanceContract(existing.rows[0],version);
          if(existing.rows[0].bundle_id!==request.body.bundleId||existing.rows[0].purchase_mode!==(request.body.mode??'demo'))throw new InvoiceError('idempotency_conflict');
          await assertAgentOrderReplay(client,existing.rows[0].id,source);
          await assertOrderInvoiceIntent(client,existing.rows[0].id,invoiceDelivery);
          const orders=await withAgentCheckoutSources(client,existing.rows.map(row=>withPhones(row,version)));
          await client.query('COMMIT');return {order:orders[0]};
        }
        // A committed customer request remains recoverable after new checkout
        // is paused. This gate applies only after exact replay has been checked.
        if(request.body.mode==='checkout'&&!checkout.enabled){await client.query('ROLLBACK');return reply.code(404).send({error:'not_found'});}
        const selected=(await client.query('SELECT allowance_type FROM bundle_versions WHERE id=$1 AND published=true',[request.body.bundleId])).rows[0];
        if(!selected){await client.query('ROLLBACK');return reply.code(404).send({error:'bundle_unavailable'});}
        assertAllowanceSale(selected,version);
        const agent=source?await prepareAgentOrder(client,source,request.body.bundleId,agentCheckoutConfiguration(demo,checkout.enabled),request,demo,version):null;
        const created=agent
          ?await client.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,allowance_type,phones,status,quote_expires_at,purchase_mode) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'awaiting_payment',now()+interval '15 minutes','checkout') RETURNING id,bundle_id,price_minor,currency,byte_limit::text,validity_seconds,allowance_type,phones,status,created_at,quote_expires_at,purchase_mode",[randomUUID(),id,key,agent.bundle_id,agent.price_minor,agent.currency,agent.byte_limit,agent.validity_seconds,allowanceType(agent),agent.phones])
          :await client.query("INSERT INTO purchase_orders(id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,allowance_type,status,quote_expires_at,purchase_mode) SELECT $1,$2,$3,id,price_minor,currency,byte_limit,validity_seconds,allowance_type,'awaiting_payment',now()+interval '15 minutes',$5 FROM bundle_versions WHERE id=$4 AND published=true RETURNING id,bundle_id,price_minor,currency,byte_limit::text,validity_seconds,allowance_type,phones,status,created_at,quote_expires_at,purchase_mode",[randomUUID(),id,key,request.body.bundleId,request.body.mode??'demo']);
        if(!created.rowCount){await client.query('ROLLBACK');return reply.code(404).send({error:'bundle_unavailable'});}
        if(agent)await claimAgentOrder(client,agent.id,created.rows[0].id);
        await saveOrderInvoiceIntent(client,created.rows[0].id,invoiceDelivery);
        const orders=await withAgentCheckoutSources(client,created.rows.map(row=>withPhones(row,version)));
        await client.query('COMMIT');return reply.code(201).send({order:orders[0]});
      }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
    }catch(error){
      if(allowanceFailure(reply,error))return reply;
      const known=error instanceof AgentCheckoutError||error instanceof InvoiceError;
      return reply.code(error instanceof AgentCheckoutError?error.status:error instanceof InvoiceError?(error.code==='invalid_invoice_delivery'?400:error.code==='idempotency_conflict'?409:503):503).send({error:known?error.code:'unavailable'});
    }
  });
  for(const version of [1,2] as const) app.post<{Params:{id:string}}>(`/v${version}/orders/:id/demo-confirm`, {onRequest:limits.customer(30)}, async (request, reply) => {
    if (!demo) return reply.code(404).send({error:'not_found'});
    if (!pool) return reply.code(503).send({error:'unavailable'});
    if (!originAllowed(request)) return reply.code(403).send({error:'origin_rejected'});
    if (!uuid.test(request.params.id)) return reply.code(404).send({error:'not_found'});
    try {
      const customerId = await customer(request); if (!customerId) return reply.code(401).send({error:'not_authenticated'});
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query('SELECT *,quote_expires_at > now() AS quote_valid FROM purchase_orders WHERE id=$1 AND customer_id=$2 FOR UPDATE',[request.params.id,customerId]);
        if (!found.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({error:'not_found'}); }
        const order = found.rows[0];
        assertAllowanceContract(order,version);
        if(order.purchase_mode!=='demo'){await client.query('ROLLBACK');return reply.code(409).send({error:'wrong_order_mode'});}
        if (order.status === 'payment_confirmed') { await client.query('COMMIT'); return {status:'payment_confirmed',simulation:true}; }
        assertAllowanceSale(order,version);
        if (!order.quote_valid) { await client.query('ROLLBACK'); return reply.code(409).send({error:'quote_expired'}); }
        await client.query('INSERT INTO mock_payment_records (id,order_id,amount_minor,currency) VALUES ($1,$2,$3,$4)',[randomUUID(),order.id,order.price_minor,order.currency]);
        await client.query("INSERT INTO purchase_entitlements (id,order_id,customer_id,bundle_id,byte_limit,validity_seconds,allowance_type,start_by) VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '30 days')",[randomUUID(),order.id,customerId,order.bundle_id,order.byte_limit,order.validity_seconds,allowanceType(order)]);
        await client.query("UPDATE purchase_orders SET status='payment_confirmed' WHERE id=$1",[order.id]);
        await client.query('COMMIT'); return {status:'payment_confirmed',simulation:true};
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    } catch(error) { return allowanceFailure(reply,error)??reply.code(503).send({error:'unavailable'}); }
  });
  });
  return app;
}
