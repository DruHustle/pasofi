import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { test as base, expect, type Page, type Route } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { usageSnapshot } from './usage-fixture';
import {readFile} from 'node:fs/promises';
import { voucherField } from './voucher-field';

const apiOrigin = 'https://api.pamofi.test';
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const entitlementId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const capabilities = { demo: true, paymentMode: 'disabled', paymentCheckout: false, vouchers: true, receiptPairing: true, staffSales: false, deliverySms: false, networkAccess: false, mobileCookies: true };
const test = base.extend<{}, { configuredBaseURL: string }>({
  configuredBaseURL: [async ({}, use) => {
    const port = await new Promise<number>((resolve, reject) => { const socket = createServer(); socket.once('error', reject); socket.listen(0, '127.0.0.1', () => { const address = socket.address(); if (!address || typeof address === 'string') return reject(Error('No loopback address')); const port = address.port; socket.close(error => error ? reject(error) : resolve(port)); }); });
    const directory = fileURLToPath(new URL('../', import.meta.url));
    const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: directory, env: { ...process.env, VITE_PAMOFI_API_BASE_URL: apiOrigin }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; server.stdout.on('data', data => { output = (output + data).slice(-4000); }); server.stderr.on('data', data => { output = (output + data).slice(-4000); });
    const origin = `http://127.0.0.1:${port}`;
    try {
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt++) { if (server.exitCode !== null) throw Error(`Configured mobile preview exited: ${output}`); try { const response = await fetch(origin); if (response.ok) { ready = true; break; } } catch {} await new Promise(resolve => setTimeout(resolve, 100)); }
      if (!ready) throw Error(`Configured mobile preview was not ready: ${output}`);
      await use(origin);
    } finally { server.kill('SIGTERM'); await new Promise<void>(resolve => { if (server.exitCode !== null) return resolve(); const timer = setTimeout(() => { server.kill('SIGKILL'); resolve(); }, 3000); server.once('exit', () => { clearTimeout(timer); resolve(); }); }); }
  }, { scope: 'worker' }],
});
async function mock(page: Page, handle?: (route: Route, path: string, method: string, reply: (body: unknown, status?: number) => Promise<void>) => Promise<boolean>) {
  let publishedSites: { id: string; name: string }[] = [];
  let sitesReady!: () => void; const sitesRead = new Promise<void>(done => { sitesReady = done; });
  await page.route(`${apiOrigin}/api/**`, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const headers = { 'Access-Control-Allow-Origin': request.headers().origin || '*', 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Headers': 'Content-Type,Idempotency-Key', 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS' };
    const reply = (body: unknown, status = 200) => {
      if (path === '/api/sites' && status === 200 && body && typeof body === 'object' && 'sites' in body && Array.isArray(body.sites)) { publishedSites = body.sites; body = { purchaseContext: purchaseContext(publishedSites), ...body }; sitesReady(); }
      return route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(body && typeof body === 'object' && 'entitlements' in body ? { customerId, ...body } : body) });
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (await handle?.(route, path, request.method(), reply)) return;
    if (path === '/api/capabilities') return reply(capabilities);
    if (path === '/api/sites') return reply({ sites: [] });
    if (path === '/api/bundles') return reply({ products: [{ id: 'flex', price_minor: 100, currency: 'USD', byte_limit: '5000000000', validity_seconds: 604800 }] });
    if (path === '/api/session') return reply({ customerId });
    if (path === '/api/network/session') { await sitesRead; return reply({ customerId, session: null, purchaseContext: purchaseContext(publishedSites) }); }
    if (path === '/api/usage' && new URL(request.url()).searchParams.get('view') === 'activity') return reply(accountActivity(customerId));
    if (path === '/api/usage') return reply(usageSnapshot('0', { allowanceBytes: '0' }));
    if (path === '/api/access') return reply({ entitlements: [], hasMore: false, nextOffset: null });
    if (path === '/api/orders' && request.method() === 'GET') return reply({ customerId, orders: [] });
    return reply({ error: 'unexpected_request' }, 500);
  });
}
async function open(page: Page, origin: string) { await page.goto(origin); await page.getByRole('button', { name: 'Check usage', exact: true }).click(); }
async function openWifi(page: Page, origin: string) { await page.goto(origin); await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Connection', exact: true })).toBeVisible(); }
async function openVoucher(page: Page, origin: string) { await page.goto(origin); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click(); }
// Reach online checkout the way a customer does: Bundles, Choose, then Online payment when both ways to pay are offered.
async function openCheckout(page: Page, origin: string) {
  await page.goto(origin);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  const options = page.getByRole('navigation', { name: 'Payment options' });
  await expect(page.getByRole('heading', { name: /^(Checkout|Buy with an agent)$/ })).toBeVisible();
  if (await options.count()) await options.getByRole('button', { name: 'Online payment', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Checkout', exact: true })).toBeVisible();
}

test('hotspot preparation respects exhausted data and explains server-side eligibility changes', async ({ page, configuredBaseURL }) => {
  let used = '5000000000', attempts = 0;
  await mock(page, async (_route, path, _method, reply) => {
    if (path === '/api/capabilities') { await reply({ ...capabilities, networkAccess: true }); return true; }
    if (path === '/api/network/sites') { await reply({ accessPoints: [{ siteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', nasId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', siteName: 'Test site', name: 'Test hotspot', loginUrl: 'https://hotspot.example.test/login' }] }); return true; }
    if (path === '/api/usage') { await reply(usageSnapshot(used)); return true; }
    if (path === '/api/network/credentials') { attempts++; await reply({ error: 'no_usable_entitlement' }, 409); return true; }
    return false;
  });
  await openWifi(page, configuredBaseURL);
  const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
  await expect(page.getByText('You have no data left.', { exact: false })).toBeVisible();
  await expect(connect).toBeDisabled();
  expect(attempts).toBe(0);
  used = '0';
  await page.getByRole('button', { name: 'Check connection' }).click();
  await expect(connect).toBeEnabled();
  await connect.click();
  await expect(page.getByText('You have no bundle left that can connect.', { exact: false })).toBeVisible();
  expect(attempts).toBe(1);
});

test('native bridge argument logging stays disabled even in debug payment builds',async()=>{
  const configuration=await readFile(new URL('../capacitor.config.ts',import.meta.url),'utf8');
  expect(configuration).toMatch(/loggingBehavior:\s*'none'/);
});

test('an expired customer session clears the mobile EcoCash checkout form', async ({ page, configuredBaseURL }) => {
  const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const order = { id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', status: 'awaiting_payment', quote_expires_at: new Date(Date.now() + 900000).toISOString() };
  let customerSessionExpired = false;
  let checkoutRequests = 0;
  await mock(page, async (_route, path, method, reply) => {
    if (path === '/api/capabilities') { await reply({ ...capabilities, paymentCheckout: true, paymentMode: 'sandbox', ecocashCheckout: true }); return true; }
    if (path === '/api/sites') { await reply({ sites: [{ id: siteId, name: 'Synthetic EcoCash site' }] }); return true; }
    if (path === '/api/payments/methods') { await reply({ enabled: true, methods: [{ code: 'ECOCASH', name: 'EcoCash', currency: 'USD', minMinor: 50, maxMinor: 50000 }] }); return true; }
    if (path === '/api/orders' && method === 'POST') { await reply({ order }); return true; }
    if (path === `/api/orders/${orderId}/checkout`) {
      checkoutRequests++;
      await reply({ attemptId: orderId, state: 'pending', simulation: true, redirectUrl: null, ecocash: { provider: 'ecocash', payerHint: '653', awaitingApproval: true } });
      return true;
    }
    if (path === '/api/session' && customerSessionExpired) { await reply({ error: 'session_required' }, 401); return true; }
    return false;
  });
  await openCheckout(page, configuredBaseURL);
  const walletNumber = page.getByLabel('EcoCash number');
  await walletNumber.fill('077 304 7653');

  await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await expect(page.getByRole('heading', { name: 'Approve on your phone' })).toBeVisible();

  customerSessionExpired = true;
  await page.getByRole('button', { name: 'Check payment now' }).click();
  await expect(page.getByText('You are signed out. Sign in to see your bundles.', { exact: true })).toBeVisible();
  await expect(walletNumber).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'Approve on your phone' })).toHaveCount(0);
  expect(checkoutRequests).toBe(1);
});

for (const outcome of ['definite', 'unknown', 'mixed', 'declined'] as const) {
  test(`mobile card rejection ${outcome} keeps payment assurance tied to verified attempts`, async ({ page, configuredBaseURL }) => {
    const siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', orderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const order = { id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', status: 'awaiting_payment', quote_expires_at: new Date(Date.now() + 900000).toISOString() };
    let checkoutRequests = 0;
    await mock(page, async (_route, path, method, reply) => {
      if (path === '/api/capabilities') { await reply({ ...capabilities, demo: false, paymentCheckout: true, paymentMode: 'sandbox' }); return true; }
      if (path === '/api/sites') { await reply({ sites: [{ id: siteId, name: 'Synthetic card site' }] }); return true; }
      if (path === '/api/payments/methods') { await reply({ enabled: true, methods: [{ code: 'STRIPE_CARD', name: 'Card', currency: 'USD', minMinor: 50, maxMinor: 50000 }] }); return true; }
      if (path === '/api/orders' && method === 'POST') { await reply({ order }); return true; }
      if (path === `/api/orders/${orderId}/checkout`) {
        checkoutRequests++;
        await reply({ attemptId: orderId, state: outcome === 'unknown' ? 'unknown' : 'failed', failureCode: outcome === 'declined' ? 'card_declined' : 'amount_too_small', simulation: false, redirectUrl: null, stripe: null });
        return true;
      }
      if (path === `/api/orders/${orderId}/status`) {
        const attempts = [{ id: orderId, state: outcome === 'unknown' ? 'unknown' : 'failed', failureCode: outcome === 'declined' ? 'card_declined' : 'amount_too_small' }];
        if (outcome === 'mixed') attempts.push({ id: entitlementId, state: 'unknown', failureCode: 'amount_too_small' });
        await reply({ order, attempts, entitlementId: null, entitlementRevokedAt: null, fulfillmentState: 'unconfirmed', simulation: false });
        return true;
      }
      return false;
    });
    await openCheckout(page, configuredBaseURL);

    await page.getByRole('button', { name: /^Continue to pay/ }).click();
    if (outcome === 'unknown' || outcome === 'declined') await page.getByRole('button', { name: 'Check payment now' }).click();
    const assurance = page.getByText('This bundle costs too little to pay by card. Nothing was charged. Choose a larger one or pay cash with an agent.', { exact: true });
    const retry = page.getByRole('button', { name: 'Continue saved checkout' });
    if (outcome === 'definite' || outcome === 'declined') {
      await expect(page.getByText(outcome === 'definite' ? 'Payment not started' : 'Payment failed', { exact: true })).toBeVisible();
      if (outcome === 'definite') await expect(assurance).toBeVisible();
      else await expect(assurance).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Cancel this unpaid checkout' })).toHaveCount(0);
      await page.locator('form.form-grid').first().evaluate(form => (form as HTMLFormElement).requestSubmit());
      await page.getByRole('button', { name: 'Buy another bundle' }).click();
      await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeVisible();
      await expect(page.getByRole('combobox', { name: 'Bundle', exact: true })).toBeEnabled();
    } else {
      await expect(page.getByText(/^(We have not received this payment yet\.|Confirming your payment\.)/).first()).toBeVisible();
      await expect(assurance).toHaveCount(0);
      // A payment that may have been taken is neither sent again nor cancelled while it is being confirmed.
      if (outcome === 'unknown') { await expect(retry).toHaveCount(0); await expect(page.getByRole('button', { name: 'Cancel this unpaid checkout' })).toHaveCount(0); } else await expect(retry).toBeEnabled();
      await expect(page.getByRole('button', { name: 'Buy another bundle' })).toHaveCount(0);
      expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':purchase-details')).length)).toBe(1);
    }
    await expect(page.getByText('Ready to connect', { exact: true })).toHaveCount(0); await expect(page.locator('.feedback-success')).toHaveCount(0);
    expect(checkoutRequests).toBe(1);
  });
}

for(const platform of ['ios','android'])for(const outcome of ['completed','cancelled','failed','wallet missing','wallet missing on a first purchase']){
  test(`${platform} payment sheet ${outcome} preserves server-only fulfillment and memory-only client secret`,async({page,configuredBaseURL})=>{
    const siteId='dddddddd-dddd-4ddd-8ddd-dddddddddddd',orderId='ffffffff-ffff-4fff-8fff-ffffffffffff';
    const order={id:orderId,bundle_id:'flex',price_minor:100,currency:'USD',status:'awaiting_payment',quote_expires_at:new Date(Date.now()+900000).toISOString()};
    const clientSecret='pi_SyntheticPayment123_secret_SYNTHETIC';let checkoutCalls=0,verifiedStatusCalls=0;
    const walletMissing=outcome.startsWith('wallet missing');let customerCreated=outcome!=='wallet missing on a first purchase';
    await page.addInitScript(({platform,outcome,apiOrigin})=>{
      const runtime=window as any;runtime.CapacitorCustomPlatform={name:platform};runtime.paymentBridgeCalls=[];
      runtime.Capacitor={PluginHeaders:[{name:'PasoFiStripe',methods:[{name:'availability',rtype:'promise'},{name:'present',rtype:'promise'}]},
        {name:'PasoFiCustomerApi',methods:['availability','request','cancel'].map(name=>({name,rtype:'promise'}))}],
        nativePromise:async(plugin:string,method:string,options:Record<string,unknown>)=>{
          if(plugin==='PasoFiCustomerApi'){
            if(method==='availability')return {requestId:options.requestId,configured:true,origin:apiOrigin,protocol:1};
            if(method==='cancel')return {requestId:options.requestId};
            if(method!=='request')throw Error('unexpected customer API method');
            // Synthetic bridge transport reuses this test's routed API fixtures.
            // Production native transports never use browser fetch or its jar.
            const headers:Record<string,string>={};
            if(options.data!==undefined)headers['Content-Type']='application/json';
            if(typeof options.idempotencyKey==='string')headers['Idempotency-Key']=options.idempotencyKey;
            const response=await fetch(new URL(String(options.path),apiOrigin),{method:String(options.method),headers,
              body:typeof options.data==='string'?options.data:undefined,credentials:'include',mode:'cors',redirect:'error'});
            return {requestId:options.requestId,status:response.status,data:response.status===204?null:await response.json(),contentType:'application/json'};
          }
          if(plugin!=='PasoFiStripe')throw Error('unexpected native plugin');
          runtime.paymentBridgeCalls.push({method,keys:Object.keys(options).sort()});
          // A wallet that was ready when it was offered can be empty by the time its customer pays.
          const gone=outcome.startsWith('wallet missing')&&runtime.paymentBridgeCalls.filter((call:{method:string})=>call.method==='availability').length>1;
          if(method==='availability')return {applePay:platform==='ios'&&!gone,googlePay:platform==='android'&&!gone};
          return new Promise(resolve=>{runtime.finishPaymentSheet=()=>resolve({status:outcome});});
        }};
    },{platform,outcome,apiOrigin});
    await mock(page,async(route,path,method,reply)=>{
      if(path==='/api/capabilities'){await reply({...capabilities,paymentCheckout:true,paymentMode:'sandbox',nativeCustomerApiVersion:1});return true;}
      if(path==='/api/sites'){await reply({sites:[{id:siteId,name:'Synthetic payment site'}]});return true;}
      if(path==='/api/payments/methods'){await reply({enabled:true,methods:[{code:'STRIPE_CARD',name:'Card or mobile wallet',currency:'USD',minMinor:50,maxMinor:99999999}],...(walletMissing?{cardWallets:{web:false,appleApp:true,googleApp:true,setup:{publishableKey:['pk','test','SYNTHETIC'].join('_'),testMode:true,merchantCountryCode:'DE',applePayMerchantId:'merchant.onesa.pasofi',googlePay:true}}}:{})});return true;}
      // Buying needs no account: the customer is created by the first tap on Continue to pay.
      if(path==='/api/session'&&!customerCreated){customerCreated=method==='POST';await(customerCreated?reply({customerId,guest:true},201):reply({error:'not_authenticated'},401));return true;}
      if(path==='/api/orders'&&method==='POST'){await reply({order});return true;}
      if(path===`/api/orders/${orderId}/checkout`){checkoutCalls++;expect(route.request().postDataJSON()).toEqual({siteId,methodCode:'STRIPE_CARD'});await reply({attemptId:orderId,state:'pending',simulation:true,redirectUrl:null,stripe:{provider:'stripe',clientSecret,publishableKey:['pk','test','SYNTHETIC'].join('_'),testMode:true,merchantCountryCode:'GB',merchantDisplayName:'PasoFi',applePayMerchantId:'merchant.invalid.synthetic',googlePay:true}});return true;}
      if(path===`/api/orders/${orderId}/status`){verifiedStatusCalls++;await reply({order,attempts:[{id:orderId,state:'pending'}],entitlementId:null,entitlementRevokedAt:null,fulfillmentState:'unconfirmed',simulation:true});return true;}
      return false;
    });
    await openCheckout(page,configuredBaseURL);
    const statusReadsBeforeSheet=verifiedStatusCalls;
    if(walletMissing){
      // The wallet has nothing to pay with any more. The customer is told, and only their own tap opens the card sheet.
      const wallet=platform==='ios'?'Apple Pay':'Google Pay';
      await page.getByRole('radio',{name:wallet,exact:true}).check();
      await page.getByRole('button',{name:/^Continue to pay/}).click();
      await expect(page.getByText(`${wallet} is not ready on this device. You can pay by card here.`,{exact:true})).toBeVisible();
      const presented=()=>page.evaluate(()=>(window as any).paymentBridgeCalls.filter((call:{method:string})=>call.method==='present').length);
      expect(await presented()).toBe(0);
      await page.getByRole('button',{name:'Pay $1.00',exact:true}).click();
      await expect.poll(presented).toBe(1);
      return;
    }
    // One tap: the payment sheet opens by itself, with no second Pay or Continue button to choose from.
    await page.getByRole('button',{ name: /^Continue to pay/ }).click();
    await expect(page.getByText(platform === 'ios' ? 'Apple Pay or card' : 'Google Pay or card', { exact: true })).toBeVisible();
    await expect(page.getByRole('button',{name:'Continue saved checkout'})).toHaveCount(0);
    const confirming=page.getByRole('button',{name:'Confirming payment…',exact:true});
    await expect(confirming).toBeVisible();await expect(confirming).toBeDisabled();
    await expect.poll(()=>page.evaluate(()=>typeof (window as any).finishPaymentSheet)).toBe('function');
    await page.evaluate(()=>{document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('online'));});
    await expect(confirming).toBeVisible();await expect(confirming).toBeDisabled();
    await expect(page.getByText('Checking the configured PasoFi service…',{exact:true})).toHaveCount(0);
    await page.evaluate(()=>(window as any).finishPaymentSheet());
    if(outcome==='failed')await expect(page.getByText('Checking payment',{exact:true})).toBeVisible();
    await expect(page.getByText(outcome==='cancelled'?'Payment cancelled.':outcome==='failed'?'We could not tell whether this payment went through. Wait for the answer before you try again.':'Confirming your payment. Do not pay again.',{exact:true})).toBeVisible();
    // It asks to wait, so the same payment cannot be sent once more meanwhile.
    if(outcome==='failed')await expect(page.getByRole('button',{name:'Pay $1.00',exact:true})).toBeDisabled();
    if(outcome!=='cancelled')await expect.poll(()=>verifiedStatusCalls,{timeout:10_000}).toBeGreaterThan(statusReadsBeforeSheet);else expect(verifiedStatusCalls).toBe(statusReadsBeforeSheet);
    await expect(page.getByText('Ready to connect',{exact:true})).toHaveCount(0);await expect(page.locator('.feedback-success')).toHaveCount(0);expect(checkoutCalls).toBe(1);
    expect(await page.evaluate(()=>JSON.stringify(sessionStorage)+JSON.stringify(localStorage))).not.toContain(clientSecret);
    const calls=await page.evaluate(()=>(window as any).paymentBridgeCalls) as {method:string;keys:string[]}[];
    // React StrictMode may replay readiness reads. Only the user's explicit
    // action can open a payment sheet, and that action must occur exactly once.
    const readiness=calls.filter(call=>call.method==='availability'),presentations=calls.filter(call=>call.method==='present');
    expect(readiness.length).toBeGreaterThan(0);expect(presentations).toHaveLength(1);
    expect(calls).toHaveLength(readiness.length+1);expect(calls.at(-1)?.method).toBe('present');
    for(const call of readiness)expect(call.keys).not.toContain('clientSecret');
    expect(presentations[0].keys).toContain('clientSecret');
    if(outcome==='failed'){
      // Nor does the sheet open by itself when the customer looks elsewhere and comes back.
      await page.getByRole('navigation',{name:'Account navigation'}).getByRole('button',{name:'History',exact:true}).click();await expect(page.getByRole('button',{name:'Pay $1.00',exact:true})).toHaveCount(0);
      await page.getByRole('button',{name:/^Your checkout is saved/}).click();await expect(page.getByRole('button',{name:'Pay $1.00',exact:true})).toBeDisabled();
      await page.waitForTimeout(1_000);expect(await page.evaluate(()=>(window as any).paymentBridgeCalls.filter((call:{method:string})=>call.method==='present').length)).toBe(1);
    }
  });
}

test('connected mobile account keeps paused vouchers inactive and still offers sign-in', async ({ page, configuredBaseURL }) => {
  const mutations: string[] = [];
  await mock(page, async (_route, path, method, reply) => {
    if (method !== 'GET') mutations.push(path);
    if (path === '/api/capabilities') {
      await reply({ ...capabilities, vouchers: false, receiptPairing: false });
      return true;
    }
    if (path === '/api/session') {
      await reply({ error: 'not_authenticated' }, 401);
      return true;
    }
    return false;
  });
  await open(page, configuredBaseURL);
  await expect(page.getByText('You are not signed in.', { exact: true })).toBeVisible();
  const redeem = page.getByRole('button', { name: 'Redeem a voucher', exact: true });
  await expect(redeem).toHaveCount(0, { timeout: 3000 });
  await expect(page.getByText('You can buy or redeem as a guest.', { exact: false })).toHaveCount(0);
  await expect(page.locator('.customer-session-notice').getByRole('link', { name: 'Continue to PasoFi account on the web', exact: true })).toHaveAttribute('href', 'https://pasofi.mobile.onesa.eu/#account');
  await expect(page.getByRole('main').getByText(/recover/i)).toHaveCount(0);
  await expect(page.getByLabel('Voucher code', { exact: true })).toHaveCount(0);
  expect(mutations).toEqual([]);
});

test('a configured HTTPS gateway still fails closed until native cookie access is qualified', async ({ page, configuredBaseURL }) => {
  const requested: string[] = [];
  await mock(page, async (_route, path, _method, reply) => { requested.push(path); if (path === '/api/capabilities') { await reply({ ...capabilities, mobileCookies: false }); return true; } return false; });
  await page.goto(configuredBaseURL); await page.getByRole('button', { name: 'My PasoFi', exact: true }).click(); await expect(page.getByText('Your account cannot be opened in this app yet', { exact: false })).toBeVisible(); await expect(page.getByRole('button', { name: 'Use a voucher' })).toHaveCount(0); expect(requested.length).toBeGreaterThan(0); // Only the public catalogue and capability reads; no session or account endpoint before qualification.
  expect([...new Set(requested)].every(path => ['/api/capabilities', '/api/bundles'].includes(path))).toBe(true); expect(requested).toContain('/api/capabilities'); await page.locator('.mobile-header').getByRole('button', { name: 'PasoFi home', exact: true }).click(); await expect(page.getByRole('button', { name: 'Browse bundles' })).toBeVisible(); await expect(page.getByRole('button', { name: /^Buy / })).toHaveCount(0);
});

test('qualified mobile API session and voucher redemption use credentialed HTTPS and remain disconnected', async ({ page, configuredBaseURL }, testInfo) => {
  let hasSession = false, redeemed = false;
  const networkRequests: string[] = [];
  await page.addInitScript(() => { const original = window.fetch; (window as any).apiTransport = []; window.fetch = (input, init) => { if (String(input).startsWith('https://api.pamofi.test')) (window as any).apiTransport.push({ credentials: init?.credentials, mode: init?.mode, redirect: init?.redirect }); return original(input, init); }; });
  await mock(page, async (route, path, method, reply) => {
    if (path.startsWith('/api/network/')) networkRequests.push(`${method} ${path}`);
    if (path === '/api/session') { if (method === 'POST') { expect(route.request().headers()['idempotency-key']).toMatch(/^[A-Za-z0-9_-]{43}$/); hasSession = true; } await reply(hasSession ? { customerId } : { error: 'not_authenticated' }, hasSession ? 200 : 401); return true; }
    if (path === '/api/vouchers/redeem') { expect(route.request().postDataJSON()).toEqual({ code: 'ABCDEFGH23456789', reopen: true }); redeemed = true; await reply({ entitlementId, replayed: false }); return true; }
    if (path === '/api/usage') { await reply(usageSnapshot('0', { allowanceBytes: redeemed ? '5000000000' : '0', queuedBytes: redeemed ? '5000000000' : '0', entitlementId })); return true; }
    if (path === '/api/access') { await reply({ entitlements: redeemed ? [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: new Date(Date.now() + 86400000).toISOString() }] : [], hasMore: false, nextOffset: null }); return true; }
    return false;
  });
  await page.setViewportSize({ width: 360, height: 850 }); await openVoucher(page, configuredBaseURL);
  const voucher = await voucherField(page);
  for (const invalid of ['  ----  ', 'ABCD-EFGH 2345', 'ABCD-EFGH-2345-6780']) {
    await voucher.fill(invalid);
    await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
    await expect(voucher).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Enter the 16 characters on your voucher.', { exact: false })).toBeVisible();
    expect(hasSession).toBe(false);
    expect(redeemed).toBe(false);
  }
  await voucher.fill('abcd-efgh 2345-6789');
  await expect(voucher).toHaveAttribute('aria-invalid', 'false');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  // One bundle that has not started says everything once: how much, when it starts, how long it lasts and until when it can start.
  await expect(page.getByTestId('usage-bundle-time')).toHaveText('Not started'); await expect(page.locator('.usage-note')).toHaveText(/^Starts when you first go online\. Lasts 7 days\. Start by .+\.$/); await expect(page.locator('[data-entitlement-id]')).toHaveCount(0);
  const sections = page.getByRole('navigation', { name: 'History sections' });
  await expect(sections.getByRole('button')).toHaveText(['Purchases', 'Usage']); await expect(sections.getByRole('button', { name: 'Usage', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('usage-remaining')).toHaveText('5.000 GB');
  // One unused bundle is said once, and the page keeps itself up to date.
  await expect(page.getByTestId('usage-queued')).toHaveCount(0); await expect(page.getByRole('button', { name: /^Refresh (bundles|data balance)$/ })).toHaveCount(0);
  // Usage is only about usage; the connection has its own screen, opened from Home.
  await expect(page.getByRole('main').getByRole('button', { name: /buy|browse|redeem|connect/i })).toHaveCount(0);
  await page.locator('.mobile-header').getByRole('button', { name: 'PasoFi home', exact: true }).click(); await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page.getByText('New hotspot connections are paused.', { exact: false })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Not connected' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check connection', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: /^(Connect to Wi-Fi|Connect now →|Retry connection)$/ })).toHaveCount(0);
  await expect(page.getByLabel(/^Hotspot (username|password)$/)).toHaveCount(0);
  expect(networkRequests).toEqual([]);
  const transports = await page.evaluate(() => (window as any).apiTransport); expect(transports.length).toBeGreaterThan(4); expect(transports.every((request: { credentials: string; mode: string; redirect: string }) => request.credentials === 'include' && request.mode === 'cors' && request.redirect === 'error')).toBe(true); expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('ABCDEFGH23456789'); expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true); await page.screenshot({ path: testInfo.outputPath('mobile-api-queued-360.png'), fullPage: true });
});

test('mobile private receipts lead to history when cash purchases are paused', async ({ page, configuredBaseURL }) => {
  const writes: string[] = [];
  await mock(page, async (_route, path, method, reply) => {
    if (method !== 'GET') writes.push(path);
    if (path !== '/api/capabilities') return false;
    await reply({ ...capabilities, staffSales: false, receiptPairing: false });
    return true;
  });
  await open(page, configuredBaseURL);
  // With cash paused there is no route into a cash pairing, from the account or from Bundles.
  await expect(page.getByRole('navigation', { name: 'Payment options' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Get a code for the agent' })).toHaveCount(0);
  await expect(page.getByText(/pay the exact cash amount|ask the agent for this published bundle/i)).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Bundles', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Buy / })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'History' })).toBeVisible();
  expect(writes).toEqual([]);
});

test('mobile shows a refused voucher as a problem', async ({ page, configuredBaseURL }) => {
  await mock(page, async (_route, path, _method, reply) => {
    if (path !== '/api/vouchers/redeem') return false;
    await reply({ error: 'card_not_activated' }, 409);
    return true;
  });
  await openVoucher(page, configuredBaseURL);
  await (await voucherField(page)).fill('ABCDEFGH23456789');
  await page.setViewportSize({ width: 360, height: 420 });
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  const refused = page.getByText('This card isn’t active yet.', { exact: false });
  await expect(refused).toHaveClass(/feedback-failed/);
  // The button is far below the message on a phone: the customer must still see why it failed.
  await expect(refused).toBeInViewport({ ratio: 1 });
});

test('mobile keeps a replayed redemption confirmed while bundle history recovers', async ({ page, configuredBaseURL }) => {
  let redemptionCalls = 0, failBundleRead = true;
  await mock(page, async (_route, path, _method, reply) => {
    if (path === '/api/vouchers/redeem') {
      redemptionCalls++;
      await reply({ entitlementId, replayed: true });
      return true;
    }
    if (path === '/api/access' && redemptionCalls) {
      if (failBundleRead) await reply({ error: 'service_unavailable' }, 503);
      else await reply({ entitlements: [{ id: entitlementId, bundle_id: 'flex', byte_limit: '5000000000', consumed_bytes: '0', validity_seconds: 604800, activated_at: null, revoked_at: null, start_by: new Date(Date.now() + 86400000).toISOString() }], hasMore: false, nextOffset: null });
      return true;
    }
    return false;
  });
  await openVoucher(page, configuredBaseURL);
  await (await voucherField(page)).fill('ABCDEFGH23456789');
  await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click();
  await expect(page.getByText('Your bundle list could not be refreshed.', { exact: false })).toBeVisible();
  const confirmed = page.getByText('This voucher was already redeemed into your account.', { exact: true });
  await expect(confirmed).toBeVisible();
  await expect(confirmed).not.toHaveClass(/feedback-problem/);
  failBundleRead = false;
  await page.getByRole('button', { name: 'Refresh bundles', exact: true }).click();
  await expect(page.getByText('Ready · time starts when you connect', { exact: true })).toBeVisible();
  await expect(page.getByText('Your bundle list could not be refreshed.', { exact: false })).toHaveCount(0);
  expect(redemptionCalls).toBe(1);
});

test('a gateway that cannot retain the mobile cookie never redeems a voucher', async ({ page, configuredBaseURL }) => {
  let redemptions = 0;
  await mock(page, async (_route, path, method, reply) => {
    if (path === '/api/session') { await reply(method === 'POST' ? { customerId } : { error: 'not_authenticated' }, method === 'POST' ? 201 : 401); return true; }
    if (path === '/api/vouchers/redeem') { redemptions++; await reply({ entitlementId, replayed: false }); return true; }
    return false;
  });
  await openVoucher(page, configuredBaseURL); await (await voucherField(page)).fill('ABCDEFGH23456789'); await page.getByRole('button', { name: 'Redeem voucher', exact: true }).click(); await expect(page.getByRole('button', { name: 'Redeem voucher', exact: true })).toBeEnabled(); await expect(page.getByText('This browser did not keep its cookie.', { exact: false })).toBeVisible(); expect(redemptions).toBe(0); await expect(page.getByText('Ready · time starts when you connect', { exact: true })).toHaveCount(0);
});

for (const initial of ['hidden details', 'lost response'] as const) {
  test(`expired mobile hotspot credentials recover after ${initial} only after authoritative rejection`, async ({ page, configuredBaseURL }) => {
    const siteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', nasId = '11111111-1111-4111-8111-111111111111', keys: string[] = [];
    await mock(page, async (route, path, _method, reply) => {
      if (path === '/api/capabilities') { await reply({ ...capabilities, networkAccess: true }); return true; }
      if (path === '/api/network/sites') { await reply({ accessPoints: [{ siteId, nasId, siteName: 'Test site', name: 'Test hotspot', loginUrl: 'https://hotspot.example.test/login' }] }); return true; }
      if (path === '/api/usage') { await reply(usageSnapshot('0', { queuedBytes: '5000000000', entitlementId })); return true; }
      if (path === '/api/network/credentials') {
        keys.push(route.request().postDataJSON().requestKey);
        if (keys.length === 1 && initial === 'lost response') await reply({ error: 'network_unavailable' }, 503);
        else if (keys.length === 2) await reply({ error: 'credential_expired' }, 409);
        else await reply({ siteId, nasId, username: 'private-hotspot-user', password: 'private-hotspot-password', expiresAt: new Date(Date.now() + 120_000).toISOString(), loginUrl: 'https://hotspot.example.test/login' });
        return true;
      }
      return false;
    });
    await openWifi(page, configuredBaseURL);
    const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
    await connect.click();
    if (initial === 'hidden details') {
      await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('private-hotspot-password');
      await page.getByRole('button', { name: 'Hide connection details' }).click();
    } else await expect(page.getByText('PasoFi did not answer.', { exact: false })).toBeVisible();
    await expect(connect).toBeEnabled();
    await connect.click();
    await expect(page.getByText('Your sign-in details expired. Connect again.', { exact: false })).toBeVisible();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    await expect(connect).toBeEnabled();
    await connect.click();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('private-hotspot-password');
    expect(keys).toHaveLength(3);
    expect(keys[2]).not.toBe(keys[0]);
  });
}

test('gateway failure preserves the useful offline preview and offers retry', async ({ page, configuredBaseURL }) => {
  await page.route(`${apiOrigin}/api/**`, route => route.abort('failed')); await open(page, configuredBaseURL); await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible(); await page.locator('.mobile-header').getByRole('button', { name: 'PasoFi home', exact: true }).click(); await page.getByRole('button', { name: 'Browse bundles' }).click();
  // A configured build never substitutes example prices for an unreachable live catalogue.
  await expect(page.getByRole('button', { name: 'Retry bundles' })).toBeVisible(); await expect(page.getByRole('button', { name: 'View Flex example bundle' })).toHaveCount(0);
});

test('mobile refuses to discard a saved quote when a provider payment attempt exists', async ({ page, configuredBaseURL }) => {
  const siteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', orderId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const orderKeys: string[] = []; let closures = 0;
  await mock(page, async (route, path, method, reply) => {
    if (path === '/api/capabilities') { await reply({ ...capabilities, paymentMode: 'mock', paymentCheckout: true }); return true; }
    if (path === '/api/sites') { await reply({ sites: [{ id: siteId, name: 'Configured test site' }] }); return true; }
    if (path === '/api/payments/methods') { await reply({ enabled: true, methods: [{ code: 'mock', name: 'Mock provider', currency: 'USD', minMinor: 1, maxMinor: 100000 }] }); return true; }
    if (path === '/api/orders' && method === 'POST') { orderKeys.push(route.request().headers()['idempotency-key']); await reply({ order: { id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', status: 'awaiting_payment', quote_expires_at: new Date(Date.now() - 60_000).toISOString() } }); return true; }
    if (path === `/api/orders/${orderId}/checkout`) { await reply({ attemptId: entitlementId, state: 'unknown', redirectUrl: null, simulation: true }); return true; }
    if (path === `/api/orders/${orderId}/expire-unused`) { closures++; expect(method).toBe('POST'); expect(route.request().postDataJSON()).toEqual({}); await reply({ error: 'payment_attempt_exists' }, 409); return true; }
    return false;
  });
  await openCheckout(page, configuredBaseURL); await page.getByRole('button', { name: /^Continue to pay/ }).click(); await expect(page.getByText('Test checkout. No real payment.', { exact: false })).toBeVisible(); await page.getByRole('button', { name: 'Cancel this unpaid checkout' }).click(); await expect(page.getByText('A payment for this order already exists. Check its status.', { exact: false })).toBeVisible(); expect(closures).toBe(1); expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':purchase-details')).length)).toBe(1); await expect(page.getByRole('combobox', { name: 'Purchase site', exact: true })).toHaveCount(0); await expect(page.locator('.purchase-location')).toHaveCount(0); await expect(page.getByRole('button', { name: 'Buy another bundle' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue saved checkout' }).click(); await expect(page.getByText('Test checkout. No real payment.', { exact: false })).toBeVisible(); expect(orderKeys).toHaveLength(2); expect(new Set(orderKeys).size).toBe(1);
});

test('native bottom navigation preserves an unresolved checkout and its safe retry', async ({ page, configuredBaseURL }) => {
  const siteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', orderId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const orderKeys: string[] = [];
  await mock(page, async (route, path, method, reply) => {
    if (path === '/api/session') { await reply({ customerId, guest: true, email: 'guest-must-not-display@example.test' }); return true; }
    if (path === '/api/capabilities') { await reply({ ...capabilities, paymentMode: 'mock', paymentCheckout: true }); return true; }
    if (path === '/api/sites') { await reply({ sites: [{ id: siteId, name: 'Configured test site' }] }); return true; }
    if (path === '/api/payments/methods') { await reply({ enabled: true, methods: [{ code: 'mock', name: 'Mock provider', currency: 'USD', minMinor: 1, maxMinor: 100000 }] }); return true; }
    if (path === '/api/recovery/status') { await reply({ configured: false }); return true; }
    if (path === '/api/orders' && method === 'POST') { orderKeys.push(route.request().headers()['idempotency-key']); await reply({ order: { id: orderId, bundle_id: 'flex', price_minor: 100, currency: 'USD', status: 'awaiting_payment', quote_expires_at: new Date(Date.now() + 60_000).toISOString() } }); return true; }
    if (path === `/api/orders/${orderId}/checkout`) {
      expect(route.request().postDataJSON()).toEqual({ siteId, methodCode: 'mock' });
      await reply({ attemptId: entitlementId, state: 'unknown', redirectUrl: null, simulation: true }); return true;
    }
    return false;
  });
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(configuredBaseURL);
  const main = page.getByRole('navigation', { name: 'Main navigation' });
  // Like the website: choose a live bundle, then pay in My PasoFi.
  await main.getByRole('button', { name: 'Bundles', exact: true }).click();
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Checkout', exact: true })).toBeVisible();

  await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await expect(page.getByText('Test checkout. No real payment.', { exact: false })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Account navigation' });
  await expect(nav.getByRole('button', { name: 'Bundles', exact: true })).toHaveAttribute('aria-current', 'page');
  await nav.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible();
  await nav.getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your account', exact: true })).toBeVisible();
  await expect(page.locator('.customer-profile-card')).toHaveCount(0);
  // The payment has not brought a bundle, so there is nothing to keep yet.
  await expect(page.getByRole('link', { name: 'Continue to PasoFi account on the web', exact: true })).toBeVisible();
  await expect(page.getByText('Sign up to keep what you bought here.', { exact: true })).toHaveCount(0);
  await expect(page.getByText('guest-must-not-display@example.test', { exact: true })).toHaveCount(0);
  await nav.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your internet. Your everyday.', exact: true })).toBeVisible();
  await main.getByRole('button', { name: 'Bundles', exact: true }).click();
  await page.getByRole('button', { name: 'Buy 5 GB for 7 days', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Checkout', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Purchase site', exact: true })).toHaveCount(0); await expect(page.locator('.purchase-location')).toHaveCount(0);
  expect(orderKeys).toHaveLength(1);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith(':purchase-details')).length)).toBe(1);
  // Returning from the app's screens remounts checkout, so the price is confirmed again.

  await page.getByRole('button', { name: 'Continue saved checkout' }).click();
  await expect(page.getByText('Test checkout. No real payment.', { exact: false })).toBeVisible();
  expect(orderKeys).toHaveLength(2);
  expect(new Set(orderKeys).size).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('qualified mobile balance refreshes automatically, pauses offline, and clears when its owner changes', async ({ page, context, configuredBaseURL }, testInfo) => {
  let used = '1000000000', reads = 0, changed = false;
  await page.clock.install(); await mock(page, async (_route, path, _method, reply) => {
    if (path !== '/api/usage') return false; reads++; await reply(usageSnapshot(used, { entitlementId, customerId: changed ? entitlementId : customerId })); return true;
  });
  await page.setViewportSize({ width: 320, height: 900 }); await open(page, configuredBaseURL); await expect(page.getByTestId('usage-remaining')).toHaveText('4.000 GB'); used = '2000000000'; await page.clock.runFor(5_000); await expect(page.getByTestId('usage-remaining')).toHaveText('3.000 GB'); await expect(page.getByTestId('usage-used')).toHaveText('2.000 GB');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true); await page.getByTestId('live-usage').screenshot({ path: testInfo.outputPath('mobile-live-usage-320.png') });
  await context.setOffline(true); await expect(page.getByText('Offline · last known balance')).toBeVisible(); const before = reads; used = '3000000000'; await page.clock.runFor(15_000); expect(reads).toBe(before); await expect(page.getByTestId('usage-remaining')).toHaveText('3.000 GB'); await context.setOffline(false); await expect(page.getByTestId('usage-remaining')).toHaveText('2.000 GB');
  changed = true; await page.clock.runFor(5_000); await expect(page.getByTestId('live-usage')).toHaveCount(0); await expect(page.getByText('You are signed out. Sign in to see your bundles.', { exact: true })).toBeVisible(); const stopped = reads; await page.clock.runFor(15_000); expect(reads).toBe(stopped);
});

test('mobile paid invoices stay compact and download over the configured credentialed gateway', async ({ page, configuredBaseURL }, testInfo) => {
  const invoiceId = '11111111-1111-4111-8111-111111111111', saleId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const invoice = { id: invoiceId, number: 'PF-000001', issuedAt: '2026-11-05T12:00:00Z', paidAt: '2026-11-05T12:00:00Z', currency: 'USD', totalMinor: 100, sourceType: 'cash', saleId, orderId: null, simulation: true, requestedChannel: 'email' };
  const transports: { method: string; path: string }[] = [];
  await mock(page, async (route, path, method, reply) => {
    transports.push({ method, path });
    if (path === '/api/capabilities') { await reply({ ...capabilities, invoices: true, invoiceEmail: false, invoiceSms: false }); return true; }
    // With data left the app has no reason to look for a bundle an agent sold while it was closed.
    if (path === '/api/usage' && !route.request().url().includes('view=activity')) { await reply(usageSnapshot('0')); return true; }
    if (path === '/api/customer/invoices') { await reply({ invoices: [invoice], hasMore: false, nextOffset: null }); return true; }
    if (path === `/api/customer/invoices/${invoiceId}/pdf`) {
      await route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': configuredBaseURL, 'Access-Control-Allow-Credentials': 'true' }, contentType: 'application/pdf', body: '%PDF-1.4\n%%EOF' }); return true;
    }
    return false;
  });
  await page.setViewportSize({ width: 320, height: 844 }); await open(page, configuredBaseURL);
  await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'History', exact: true }).click();
  const history = page.locator('details.invoice-history'); await expect(history).not.toHaveAttribute('open');
  expect((await history.boundingBox())!.height).toBeLessThan(55);
  expect(transports.filter(item => item.path === '/api/customer/invoices')).toHaveLength(0);
  await history.locator('summary').click(); await expect(history).toContainText('Email requested');
  await expect(history).not.toContainText('Email sent');
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await history.screenshot({ path: testInfo.outputPath(`mobile-invoices-${width}.png`) });
    await page.screenshot({ path: testInfo.outputPath(`mobile-invoices-page-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 320, height: 844 });
  const file = page.waitForEvent('download'); await history.getByRole('button', { name: 'Download invoice PF-000001' }).click();
  expect((await file).suggestedFilename()).toBe('PasoFi-PF-000001.pdf');
  expect(transports.filter(item => item.path.endsWith('/pdf'))).toEqual([{ method: 'GET', path: `/api/customer/invoices/${invoiceId}/pdf` }]);
});

test('native invoice export uses a cache file and system share only on click, then cleans its temporary files', async ({ page, configuredBaseURL }) => {
  const token = 'C'.repeat(43);
  await page.clock.install();
  await page.addInitScript(({ apiOrigin }) => {
    const state = window as any;
    state.androidBridge = {};
    state.invoiceNativeCalls = [];
    state.invoiceApiCalls = [];
    const expired = `${Date.now() - 700_000}-11111111-1111-4111-8111-111111111111-PasoFi-old.pdf`;
    const files = new Set([expired, 'unrelated-cache-file.txt']);
    state.Capacitor = {
      PluginHeaders: [
        { name: 'Filesystem', methods: ['readdir', 'writeFile', 'getUri', 'deleteFile'].map(name => ({ name, rtype: 'promise' })) },
        { name: 'Share', methods: ['canShare', 'share'].map(name => ({ name, rtype: 'promise' })) },
        { name: 'PasoFiCustomerApi', methods: ['availability', 'request', 'cancel'].map(name => ({ name, rtype: 'promise' })) },
      ],
      nativePromise: async (plugin: string, method: string, options: any) => {
        if (plugin === 'PasoFiCustomerApi') {
          if (method === 'availability') return { requestId: options.requestId, configured: true, origin: apiOrigin, protocol: 1 };
          if (method === 'cancel') return { requestId: options.requestId };
          if (method !== 'request') throw new Error('Unexpected customer API method');
          state.invoiceApiCalls.push({ method: options.method, path: options.path, responseType: options.responseType });
          // The synthetic native boundary reuses this test's routed PDF fixture.
          const headers: Record<string, string> = {};
          if (options.data !== undefined) headers['Content-Type'] = 'application/json';
          const response = await fetch(new URL(options.path, apiOrigin), { method: options.method, headers, body: options.data,
            credentials: 'include', mode: 'cors', redirect: 'error' });
          const data = response.ok && options.responseType === 'pdf'
            ? btoa(String.fromCharCode(...new Uint8Array(await response.arrayBuffer()))) : await response.json();
          return { requestId: options.requestId, status: response.status, data, contentType: response.headers.get('content-type') || '' };
        }
        state.invoiceNativeCalls.push({ plugin, method, options });
        if (plugin === 'Filesystem') {
          if (method === 'readdir') return { files: [...files].map(name => ({ name, type: 'file', size: 100, mtime: 0 })) };
          if (method === 'writeFile') { files.add(options.path.split('/').pop()); return { uri: `file:///cache/${options.path}` }; }
          if (method === 'getUri') return { uri: `file:///cache/${options.path}` };
          if (method === 'deleteFile') { files.delete(options.path.split('/').pop()); return {}; }
        }
        if (plugin === 'Share' && method === 'canShare') return { value: true };
        if (plugin === 'Share' && method === 'share') return { activityType: 'example.save' };
        throw new Error('Unexpected native call');
      },
    };
  }, { apiOrigin });
  await mock(page, async (route, path, method) => {
    if (path === '/api/invoice-downloads') {
      expect(method).toBe('POST'); expect(route.request().postDataJSON()).toEqual({ token });
      await route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': configuredBaseURL, 'Access-Control-Allow-Credentials': 'true' }, contentType: 'application/pdf', body: '%PDF-1.4\n%%EOF' }); return true;
    }
    return false;
  });
  await page.goto(`${configuredBaseURL}/#invoice=${token}`);
  const link = page.getByRole('region', { name: 'Private invoice link' }); await expect(link).toBeVisible();
  await expect(page).not.toHaveURL(/invoice=/);
  expect(await page.evaluate(() => (window as any).invoiceNativeCalls.filter((call: any) => call.method === 'writeFile' || call.method === 'share'))).toEqual([]);
  // Home reads the public catalogue and sales status at launch, like the website; only the export is examined here.
  await expect.poll(() => page.evaluate(() => ['/api/bundles', '/api/capabilities'].every(path => (window as any).invoiceApiCalls.some((call: any) => call.path === path)))).toBe(true);
  await page.evaluate(() => { (window as any).invoiceApiCalls = []; });
  await link.getByRole('button', { name: 'Save or share PDF', exact: true }).click();
  await expect(link).toContainText('PDF opened.');
  expect(await page.evaluate(() => (window as any).invoiceApiCalls)).toEqual([{ method: 'POST', path: '/api/invoice-downloads', responseType: 'pdf' }]);
  const calls = await page.evaluate(() => (window as any).invoiceNativeCalls);
  const write = calls.find((call: any) => call.method === 'writeFile');
  expect(write.options.directory).toBe('CACHE'); expect(write.options.path).toMatch(/^pasofi-invoice-exports\/\d+-[0-9a-f-]+-PasoFi-paid-invoice\.pdf$/);
  expect(write.options.data).toMatch(/^JVBERi0/); expect(write.options.encoding).toBeUndefined();
  const share = calls.find((call: any) => call.method === 'share'); expect(share.options.files).toEqual([`file:///cache/${write.options.path}`]);
  expect(JSON.stringify(share.options)).not.toContain(token);
  expect(calls.filter((call: any) => call.method === 'deleteFile').every((call: any) => !call.options.path.includes('unrelated-cache-file'))).toBe(true);
  expect(calls.filter((call: any) => call.method === 'deleteFile' && call.options.path === write.options.path)).toHaveLength(0);
  await page.clock.fastForward(600_001);
  await expect.poll(() => page.evaluate(path => (window as any).invoiceNativeCalls.filter((call: any) => call.method === 'deleteFile' && call.options.path === path).length, write.options.path)).toBe(1);
});

for (const pendingContext of ['different', 'unknown'] as const) {
  test('mobile retries the chosen same-site router and blocks a pending ' + pendingContext + ' router', async ({ page, configuredBaseURL }) => {
    const siteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', firstNas = '11111111-1111-4111-8111-111111111111', secondNas = '22222222-2222-4222-8222-222222222222';
    const points = [{ siteId, nasId: firstNas, siteName: 'Test site', name: 'Router A', loginUrl: 'https://first.example.test/login' }, { siteId, nasId: secondNas, siteName: 'Test site', name: 'Router B', loginUrl: 'https://second.example.test/login' }];
    const requests: { siteId: string; nasId: string; requestKey: string }[] = [];
    let pendingElsewhere = false;
    await mock(page, async (route, path, _method, reply) => {
      if (path === '/api/capabilities') { await reply({ ...capabilities, networkAccess: true }); return true; }
      if (path === '/api/network/sites') { await reply({ sites: [], accessPoints: points }); return true; }
      if (path === '/api/usage') {
        const snapshot = usageSnapshot('0', { queuedBytes: '5000000000', entitlementId });
        if (pendingElsewhere) { snapshot.connectivity = 'pending'; snapshot.session = { grantId: entitlementId, entitlementId, siteId, nasId: pendingContext === 'unknown' ? null : firstNas, state: 'pending', connected: false, issuedAt: new Date().toISOString(), deadline: new Date(Date.now() + 120_000).toISOString(), lastAccountingAt: null, reservedBytes: '5000000000', chargedBytes: '0', reservationOutstandingBytes: '5000000000', disconnectRequested: false, accountingStale: false, accountingAnomaly: false }; }
        await reply(snapshot); return true;
      }
      if (path === '/api/network/credentials') {
        requests.push(route.request().postDataJSON());
        await reply(requests.length === 1 ? { error: 'network_unavailable' } : { siteId, nasId: secondNas, username: 'mobile-router-b-user', password: 'mobile-router-b-password', expiresAt: new Date(Date.now() + 120_000).toISOString(), loginUrl: points[1].loginUrl }, requests.length === 1 ? 503 : 200); return true;
      }
      return false;
    });
    await openWifi(page, configuredBaseURL);
    const choice = page.getByRole('combobox', { name: 'Where are you?' });
    const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true });
    await expect(choice).toHaveValue(''); await expect(connect).toBeDisabled();
    await choice.selectOption(secondNas); await connect.click(); await expect(page.getByText('PasoFi did not answer.', { exact: false })).toBeVisible();
    await expect(choice).toHaveValue(secondNas); await connect.click(); await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('mobile-router-b-password');
    expect(requests).toHaveLength(2); expect(requests[0]).toEqual(requests[1]); expect(requests[0]).toEqual({ siteId, nasId: secondNas, requestKey: expect.any(String) });
    pendingElsewhere = true;
    await page.getByRole('button', { name: 'Check connection', exact: true }).click(); await expect(page.getByRole('status').filter({ hasText: 'Finish connecting' })).toBeVisible();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
    await expect(choice).toHaveCount(0); await expect(connect).toHaveCount(0); await expect(page.getByRole('button', { name: 'Retry connection' })).toHaveCount(0); await expect(page.getByRole('button', { name: 'Disconnect' })).toBeEnabled(); expect(requests).toHaveLength(2);
  });
}

test('mobile hides credentials returned for another router and keeps the selected request intact', async ({ page, configuredBaseURL }) => {
  const siteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', firstNas = '11111111-1111-4111-8111-111111111111', secondNas = '22222222-2222-4222-8222-222222222222';
  const points = [{ siteId, nasId: firstNas, siteName: 'Test site', name: 'Router A', loginUrl: 'https://first.example.test/login' }, { siteId, nasId: secondNas, siteName: 'Test site', name: 'Router B', loginUrl: 'https://second.example.test/login' }];
  const requests: { siteId: string; nasId: string; requestKey: string }[] = [];
  await mock(page, async (route, path, _method, reply) => {
    if (path === '/api/capabilities') { await reply({ ...capabilities, networkAccess: true }); return true; }
    if (path === '/api/network/sites') { await reply({ accessPoints: points }); return true; }
    if (path === '/api/usage') { await reply(usageSnapshot('0', { queuedBytes: '5000000000', entitlementId })); return true; }
    if (path === '/api/network/credentials') { requests.push(route.request().postDataJSON()); await reply({ siteId, nasId: firstNas, username: 'wrong-user', password: 'wrong-password', expiresAt: new Date(Date.now() + 120_000).toISOString(), loginUrl: points[1].loginUrl }); return true; }
    return false;
  });
  await openWifi(page, configuredBaseURL); await page.getByRole('combobox', { name: 'Where are you?' }).selectOption(secondNas);
  const connect = page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }); await connect.click();
  await expect(page.getByText('We could not connect you yet. Tap Connect to Wi-Fi to try again.', { exact: true })).toBeVisible(); await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
  await connect.click(); await expect(connect).toBeEnabled(); expect(requests).toHaveLength(2); expect(requests[0]).toEqual(requests[1]);
  await expect(page.getByRole('link', { name: /registered hotspot sign-in/ })).toHaveCount(0);
});

const preparedRequestStorage = 'pamofi.networkRequest.v1';
const recoverySiteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const recoveryNasId = '22222222-2222-4222-8222-222222222222';
type RecoveryRequest = { siteId: string; nasId: string; requestKey: string };
async function mockNetworkRecovery(page: Page) {
  const points = [{ siteId: recoverySiteId, nasId: '11111111-1111-4111-8111-111111111111', siteName: 'Test site', name: 'Router A', loginUrl: 'https://first.example.test/login' }, { siteId: recoverySiteId, nasId: recoveryNasId, siteName: 'Test site', name: 'Router B', loginUrl: 'https://second.example.test/login' }];
  const state = { owner: customerId, pending: false, networkEnabled: true, points, requests: [] as RecoveryRequest[], expiresAt: new Date(Date.now() + 120_000).toISOString() };
  await mock(page, async (route, path, _method, reply) => {
    if (path === '/api/capabilities') { await reply({ ...capabilities, networkAccess: state.networkEnabled }); return true; }
    if (path === '/api/session') { await reply({ customerId: state.owner }); return true; }
    if (path === '/api/access') { await reply({ customerId: state.owner, entitlements: [], hasMore: false, nextOffset: null }); return true; }
    if (path === '/api/network/sites') { await reply({ accessPoints: state.points }); return true; }
    if (path === '/api/usage') {
      const snapshot = usageSnapshot('0', { customerId: state.owner, queuedBytes: '5000000000', entitlementId });
      if (state.pending) {
        snapshot.connectivity = 'pending';
        snapshot.session = { grantId: entitlementId, entitlementId, siteId: recoverySiteId, nasId: recoveryNasId, state: 'pending', connected: false, issuedAt: new Date().toISOString(), deadline: new Date(Date.now() + 86400_000).toISOString(), lastAccountingAt: null, reservedBytes: '5000000000', chargedBytes: '0', reservationOutstandingBytes: '5000000000', disconnectRequested: false, accountingStale: false, accountingAnomaly: false };
      }
      await reply(snapshot); return true;
    }
    if (path === '/api/network/credentials') {
      const input = route.request().postDataJSON() as RecoveryRequest; state.requests.push(input);
      // A pending server reservation allows only its original browser key/NAS.
      if (state.pending && JSON.stringify(input) !== JSON.stringify(state.requests[0])) { await reply({ error: 'network_unavailable' }, 503); return true; }
      const point = state.points.find(item => item.nasId === input.nasId);
      await reply({ ...input, username: 'test-only-hotspot-user', password: 'test-only-hotspot-password', expiresAt: state.expiresAt, loginUrl: point!.loginUrl });
      return true;
    }
    return false;
  });
  return state;
}
async function prepareRecoveryRequest(page: Page) {
  await page.getByRole('combobox', { name: 'Where are you?' }).selectOption(recoveryNasId);
  await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
}
for (const transition of ['page reload', 'workspace remount'] as const) {
  test('mobile pending hotspot preparation survives ' + transition + ' with its original router request', async ({ page, configuredBaseURL }) => {
    const state = await mockNetworkRecovery(page); await openWifi(page, configuredBaseURL); await prepareRecoveryRequest(page);
    state.pending = true; await page.getByRole('button', { name: 'Check connection', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Finish connecting' })).toBeVisible();
    if (transition === 'page reload') await page.reload();
    else await page.getByRole('navigation', { name: 'Account navigation' }).getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Connection', exact: true })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Where are you?' })).toHaveValue(recoveryNasId);
    const retry = page.getByRole('button', { name: 'Retry connection', exact: true }); await expect(retry).toBeEnabled(); await retry.click();
    await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
    expect(state.requests).toHaveLength(2); expect(state.requests[1]).toEqual(state.requests[0]);
    const stored = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!), preparedRequestStorage);
    expect(stored).toEqual({ customerId, siteId: recoverySiteId, nasId: recoveryNasId, key: state.requests[0].requestKey, preparedAt: expect.any(Number) });
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toMatch(/test-only-hotspot-(user|password)/);
  });
}

test('a finished hotspot grant clears its prepared password and request key', async ({ page, configuredBaseURL }) => {
  const state = await mockNetworkRecovery(page);
  await openWifi(page, configuredBaseURL);
  await prepareRecoveryRequest(page);
  state.pending = true;
  const refresh = page.getByRole('button', { name: 'Check connection', exact: true });
  await refresh.click();
  await expect(page.getByRole('status').filter({ hasText: 'Finish connecting' })).toBeVisible();
  state.pending = false;
  await refresh.click();
  await expect(page.getByRole('status').filter({ hasText: 'Not connected' })).toBeVisible();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(key => sessionStorage.getItem(key), preparedRequestStorage)).toBeNull();
  expect(state.requests).toHaveLength(1);
});

for (const invalid of ['malformed', 'no time', 'saved by an earlier version', 'different owner', 'invalid key', 'extra credential'] as const) {
  test('mobile invalid saved hotspot preparation: ' + invalid, async ({ page, configuredBaseURL }) => {
    const state = await mockNetworkRecovery(page); state.pending = true;
    const saved: Record<string, unknown> = { customerId, siteId: recoverySiteId, nasId: recoveryNasId, key: '44444444-4444-4444-8444-444444444444', preparedAt: Date.now() };
    if (invalid === 'no time') saved.preparedAt = null;
    if (invalid === 'saved by an earlier version') { delete saved.preparedAt; saved.expiresAt = Date.now() + 120_000; }
    if (invalid === 'different owner') saved.customerId = '99999999-9999-4999-8999-999999999999';
    if (invalid === 'invalid key') saved.key = 'invalid';
    if (invalid === 'extra credential') saved.password = 'test-only-forbidden-field';
    await page.addInitScript(({ key, value }) => sessionStorage.setItem(key, value), { key: preparedRequestStorage, value: invalid === 'malformed' ? '{invalid-json' : JSON.stringify(saved) });
    await openWifi(page, configuredBaseURL);
    await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Retry connection', exact: true })).toHaveCount(0);
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), preparedRequestStorage)).toBeNull();
    expect(state.requests).toHaveLength(0);
  });
}
for (const [age, preparedAt] of [['an hour ago', -3_600_000], ['on a phone whose clock was ahead', 3_600_000]] as const) test('a hotspot preparation saved ' + age + ' stays until the service says it is over', async ({ page, configuredBaseURL }) => {
  const state = await mockNetworkRecovery(page); state.pending = true; const key = '44444444-4444-4444-8444-444444444444';
  state.requests.push({ siteId: recoverySiteId, nasId: recoveryNasId, requestKey: key });
  await page.addInitScript(({ key, value }) => sessionStorage.setItem(key, value), { key: preparedRequestStorage, value: JSON.stringify({ customerId, siteId: recoverySiteId, nasId: recoveryNasId, key, preparedAt: Date.now() + preparedAt }) });
  await openWifi(page, configuredBaseURL);
  await page.getByRole('button', { name: 'Retry connection', exact: true }).click();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
  expect(state.requests).toHaveLength(2); expect(state.requests[1]).toEqual(state.requests[0]);
});
for (const change of ['removed router', 'changed site', 'paused network'] as const) {
  test('mobile restored hotspot preparation respects a ' + change, async ({ page, configuredBaseURL }) => {
    const state = await mockNetworkRecovery(page); await openWifi(page, configuredBaseURL); await prepareRecoveryRequest(page);
    state.pending = true;
    if (change === 'removed router') state.points = state.points.filter(point => point.nasId !== recoveryNasId);
    if (change === 'changed site') state.points = state.points.map(point => point.nasId === recoveryNasId ? { ...point, siteId: '99999999-9999-4999-8999-999999999999' } : point);
    if (change === 'paused network') state.networkEnabled = false;
    await page.reload(); await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Connection', exact: true })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Finish connecting' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry connection', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toHaveCount(0);
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), preparedRequestStorage)).toBeNull();
    expect(state.requests).toHaveLength(1);
  });
}
for (const change of ['signed_out', 'recovered'] as const) {
  test('mobile saved hotspot preparation is cleared after ' + change + ' and cannot follow another customer', async ({ page, configuredBaseURL }) => {
    const state = await mockNetworkRecovery(page); await openWifi(page, configuredBaseURL); await prepareRecoveryRequest(page);
    const firstKey = state.requests[0].requestKey;
    state.owner = '99999999-9999-4999-8999-999999999999';
    await page.evaluate(change => { const channel = new BroadcastChannel('pamofi.session'); channel.postMessage(change); channel.close(); }, change);
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), preparedRequestStorage)).toBeNull();
    // The session-change listener remounts the customer workspace and clears
    // its selected router. The refresh message is intentionally transient:
    // the new capabilities request immediately replaces the old account view.
    const hotspot = page.getByRole('combobox', { name: 'Where are you?' });
    await expect(hotspot).toBeVisible();
    await expect(hotspot).toHaveValue('');
    await prepareRecoveryRequest(page);
    expect(state.requests).toHaveLength(2); expect(state.requests[1].requestKey).not.toBe(firstKey);
    expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!).customerId, preparedRequestStorage)).toBe(state.owner);
  });
}
test('mobile hotspot preparation handles unavailable tab storage without issuing a replacement for a pending session', async ({ page, configuredBaseURL }) => {
  await page.addInitScript(() => { Object.defineProperty(window, 'sessionStorage', { configurable: true, get() { throw new DOMException('Storage unavailable', 'SecurityError'); } }); });
  const state = await mockNetworkRecovery(page); await openWifi(page, configuredBaseURL); await prepareRecoveryRequest(page);
  await page.getByRole('button', { name: 'Hide connection details' }).click();
  state.pending = true; await page.getByRole('button', { name: 'Check connection', exact: true }).click();
  await page.getByRole('button', { name: 'Retry connection', exact: true }).click();
  await expect(page.getByLabel('Hotspot password', { exact: true })).toHaveValue('test-only-hotspot-password');
  expect(state.requests).toHaveLength(2); expect(state.requests[1]).toEqual(state.requests[0]);
  await page.reload(); await page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Connection', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry connection', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Connect to Wi-Fi', exact: true })).toHaveCount(0);
  expect(state.requests).toHaveLength(2);
});

test('a mobile guest who already redeemed a voucher can view their bundles without a recovery key', async ({ page, configuredBaseURL }) => {
  const writes: string[] = [];
  await mock(page, async (_route, path, method, reply) => {
    if (method !== 'GET' && path !== '/api/session') writes.push(path); // A guest session may renew itself.
    if (path !== '/api/session') return false;
    await reply({ customerId, guest: true });
    return true;
  });
  await openVoucher(page, configuredBaseURL);
  // The closed policy text below still names what the service records.
  await expect(page.getByRole('main').getByText(/recover|account reference/i).filter({ visible: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'View my bundles', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your usage', exact: true })).toBeVisible();
  await expect(page.getByTestId('usage-remaining')).toBeVisible();
  expect(writes).toEqual([]);
});
