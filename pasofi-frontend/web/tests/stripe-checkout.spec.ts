import {purchaseContext} from './customer-contract-fixture';
import {test,expect,type Page} from '@playwright/test';
import { confirmPayment } from './confirm-payment';
import {usageSnapshot} from './usage-fixture';

const customerId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',siteId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const orderId='ffffffff-ffff-4fff-8fff-ffffffffffff',attemptId='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const secret='pi_SyntheticPayment123_secret_SYNTHETIC';
async function fixture(page:Page,minimumRejection?:'failed'|'unknown'|'mixed',orderPrice?:number,lostOrder=false){
 let verified=false,owner=customerId,retired=false;const checkoutKeys:string[]=[];
 const bundleId=minimumRejection?'mini':'flex',priceMinor=minimumRejection?50:500;
 const order={id:orderId,bundle_id:bundleId,price_minor:orderPrice??priceMinor,currency:'USD',status:'awaiting_payment',quote_expires_at:new Date(Date.now()+900000).toISOString(),purchase_mode:'checkout'};
 await page.addInitScript(()=>{
  const runtime=window as any;runtime.stripeConfirmCount=0;runtime.stripeDecline=false;
  runtime.stripeWalletSubmits=0;
  runtime.Stripe=()=>({
   _registerWrapper(){},registerAppInfo(){},
   elements:()=>({
    submit:async()=>{runtime.stripeWalletSubmits++;return {};},
    create:(kind:string,options:Record<string,unknown>)=>{
     const express=kind==='expressCheckout';
     if(express)runtime.stripeExpressMethods=options.paymentMethods;
     else runtime.stripeWallets=options.wallets;
     const callbacks:Record<string,(event?:unknown)=>void>={};
     let node:HTMLElement;
     return {
      on:(name:string,callback:(event?:unknown)=>void)=>{callbacks[name]=callback;},
      mount:(target:HTMLElement)=>{
       if(express){
        const button=document.createElement('button');
        button.type='button';button.textContent='Apple Pay';
        button.addEventListener('click',()=>callbacks.confirm?.({paymentFailed:()=>{}}));
        node=button;
       }else{
        node=document.createElement('div');node.textContent='Synthetic secure card iframe';
       }
       target.append(node);
       queueMicrotask(()=>callbacks.ready?.(express?{availablePaymentMethods:{applePay:true}}:undefined));
      },
      destroy:()=>node?.remove(),
     };
    },
   }),
   confirmPayment:async()=>{runtime.stripeConfirmCount++;if(runtime.stripeLost)return {error:{type:'api_connection_error',message:'Synthetic lost reply'}};return runtime.stripeDecline?{error:{type:'card_error',message:'Your card was declined.'}}:{paymentIntent:{id:'pi_SyntheticPayment123',status:'succeeded'}};},
  });
 });
 await page.route('https://js.stripe.com/**',route=>route.fulfill({contentType:'application/javascript',body:''}));
 await page.route('**/api/**',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname;
  const json=(body:unknown,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
  if(path==='/api/capabilities')return json({demo:true,paymentMode:'sandbox',paymentCheckout:true,vouchers:true,receiptPairing:false,staffSales:false,deliverySms:false,networkAccess:false,mobileCookies:false});
  if(path==='/api/session')return json({customerId:owner});
  if(path==='/api/bundles')return json({products:retired?[]:[{id:bundleId,price_minor:priceMinor,currency:'USD',byte_limit:minimumRejection?'2000000000':'5000000000',validity_seconds:minimumRejection?259200:604800}]});
  if(path==='/api/sites')return json({sites:[{id:siteId,name:'Synthetic payment site'}],purchaseContext:purchaseContext([{id:siteId,name:'Synthetic payment site'}])});
  if(path==='/api/network/session')return json({customerId:owner,session:null,purchaseContext:purchaseContext([{id:siteId,name:'Synthetic payment site'}])});
  if(path==='/api/help')return json({articles:[]});
  if(path==='/api/recovery/status')return json({configured:false});
  if(path==='/api/usage')return json(usageSnapshot('0',{allowanceBytes:'0'}));
  if(path==='/api/access')return json({customerId:owner,entitlements:[],hasMore:false,nextOffset:null});
  if(path==='/api/payments/methods')return retired?json({error:'site_or_bundle_unavailable'},404):json({enabled:true,mode:'sandbox',simulation:true,methods:[{code:'STRIPE_CARD',name:'Card or mobile wallet',currency:'USD',minMinor:50,maxMinor:99999999}]});
  if(path==='/api/orders'&&lostOrder&&(request.method()==='GET'||!retired))return request.method()==='GET'?json({customerId:owner,lookupKey:url.searchParams.get('requestKey'),orders:[]}):route.abort('failed');
  if(path==='/api/orders')return json(request.method()==='POST'?{order}:{customerId:owner,lookupKey:url.searchParams.get('requestKey'),orders:[order]});
  if(path===`/api/orders/${orderId}/checkout`){
   checkoutKeys.push(request.headers()['idempotency-key']);expect(request.postDataJSON()).toEqual({siteId,methodCode:'STRIPE_CARD'});
   if(minimumRejection)return json({attemptId,state:minimumRejection==='failed'?'failed':'unknown',failureCode:'amount_too_small',redirectUrl:null,simulation:true,stripe:null});
   return json({attemptId,state:'pending',redirectUrl:null,simulation:true,stripe:{provider:'stripe',clientSecret:secret,publishableKey:['pk','test','SYNTHETIC'].join('_'),testMode:true,merchantCountryCode:'GB',merchantDisplayName:'PasoFi',applePayMerchantId:null,googlePay:false}});
  }
  if(path===`/api/orders/${orderId}/status`)return json({order:{...order,status:verified?'payment_confirmed':'awaiting_payment'},attempts:minimumRejection
   ?[{id:attemptId,state:minimumRejection==='unknown'?'unknown':'failed',failureCode:'amount_too_small'},...(minimumRejection==='mixed'?[{id:customerId,state:'unknown'}]:[])]
   :[{id:attemptId,state:verified?'succeeded':'pending'}],entitlementId:verified?'11111111-1111-4111-8111-111111111111':null,entitlementRevokedAt:null,fulfillmentState:verified?'fulfilled':'unconfirmed',simulation:true});
  return json({error:'unexpected_request'},500);
 });
 await page.goto('/#checkout?bundle='+bundleId);
 await page.getByRole('button',{name:/^Continue to pay/}).click();
 if(lostOrder)await expect(page.getByRole('button',{name:'Continue saved checkout'})).toBeVisible();
 if(!minimumRejection&&!orderPrice)await expect(page.getByRole('form',{name:'Secure payment'})).toBeVisible();
 return {order,checkoutKeys,slow:false,retire:()=>{retired=true;},verify:()=>{verified=true;},changeOwner:()=>{owner='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';}};
}

test('Stripe completion cannot grant access until the server verifies the saved order',async({page})=>{
 const f=await fixture(page);
 expect(await page.evaluate(()=>(window as any).stripeWallets)).toEqual({applePay:'never',googlePay:'never',link:'never'});
 expect(await page.evaluate(()=>(window as any).stripeExpressMethods)).toMatchObject({applePay:'auto',googlePay:'auto',link:'never'});
 await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();
 await expect(page.getByText('Confirming your payment. This page updates by itself; do not pay again.',{exact:true})).toBeVisible();
 await expect(page.getByRole('form',{name:'Secure payment'})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Check payment now'})).toBeEnabled();
 await expect(page.getByText('Ready to connect',{exact:true})).toHaveCount(0);
 expect(await page.evaluate(()=>JSON.stringify(sessionStorage)+JSON.stringify(localStorage))).not.toContain(secret);
 f.verify();await confirmPayment(page);
 await expect(page.getByText('Simulated payment received.',{exact:false})).toBeVisible();
 expect(f.checkoutKeys).toHaveLength(1);expect(await page.evaluate(()=>(window as any).stripeConfirmCount)).toBe(1);
});

test('a confirmed minimum-charge rejection explains that no payment started and allows another bundle',async({page})=>{
 const f=await fixture(page,'failed');
 await expect(page.getByText('This bundle is below the card payment minimum. No payment was created. Choose a larger bundle or pay cash with an authorized agent.',{exact:true})).toBeVisible();
 await expect(page.getByText('Payment not started',{exact:true})).toBeVisible();
 await expect(page.getByRole('form',{name:'Secure payment'})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Continue saved checkout'})).toHaveCount(0);
 await page.getByRole('button',{name:'Buy another bundle'}).click();
 await expect(page.getByRole('combobox',{name:'Bundle',exact:true})).toBeEnabled();
 expect(f.checkoutKeys).toHaveLength(1);
 expect(await page.evaluate(()=>(window as any).stripeConfirmCount)).toBe(0);
 expect(await page.evaluate(()=>Object.keys(sessionStorage).filter(key=>key.startsWith('pamofi.operation:')))).toEqual([]);
});

for(const state of ['unknown','mixed'] as const)test(`${state} payment status retains safe retry without claiming no payment was created`,async({page})=>{
 const f=await fixture(page,state);
 await page.getByRole('button',{name:'Check payment now'}).click();
 await expect(page.getByText('We have not received this payment yet.',{exact:true})).toBeVisible();
 await expect(page.getByText('No payment was created.',{exact:false})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Buy another bundle'})).toHaveCount(0);
 await page.getByRole('button',{name:'Continue saved checkout'}).click();
 await expect.poll(()=>f.checkoutKeys.length).toBe(2);
 expect(new Set(f.checkoutKeys).size).toBe(1);
 expect(await page.evaluate(()=>Object.keys(sessionStorage).some(key=>key.endsWith(':purchase-details')))).toBe(true);
});

test('card decline and reload preserve the original checkout key without persisting its client secret',async({page})=>{
 const f=await fixture(page);await page.evaluate(()=>{(window as any).stripeDecline=true;});
 await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();await expect(page.getByText('Your card was declined.',{exact:true})).toBeVisible();
 expect(await page.evaluate(()=>JSON.stringify(sessionStorage)+JSON.stringify(localStorage))).not.toContain(secret);
 await page.reload();await page.getByRole('button',{name:'Continue saved checkout'}).click();
 await expect(page.getByRole('form',{name:'Secure payment'})).toBeVisible();expect(f.checkoutKeys).toHaveLength(2);expect(new Set(f.checkoutKeys).size).toBe(1);
});

test('a changed customer session cannot confirm a previously prepared Stripe payment',async({page})=>{
 const f=await fixture(page);f.changeOwner();await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();
 await expect(page.getByRole('form',{name:'Secure payment'})).toHaveCount(0);
 expect(await page.evaluate(()=>(window as any).stripeConfirmCount)).toBe(0);
});

test('a wallet is separate from the card and still requires server verification',async({page})=>{
 const f=await fixture(page);
 await expect(page.getByRole('heading',{name:'Or pay by card'})).toBeVisible();
 await page.getByRole('button',{name:'Apple Pay',exact:true}).click();
 await expect(page.getByText('Confirming your payment. This page updates by itself; do not pay again.',{exact:true})).toBeVisible();
 await expect(page.getByText('Ready to connect',{exact:true})).toHaveCount(0);
 expect(await page.evaluate(()=>(window as any).stripeWalletSubmits)).toBe(1);
 expect(await page.evaluate(()=>(window as any).stripeConfirmCount)).toBe(1);
 f.verify();await confirmPayment(page);
 await expect(page.getByText('Simulated payment received.',{exact:false})).toBeVisible();
 expect(f.checkoutKeys).toHaveLength(1);
});

test('checkout can recover its original Stripe attempt after the offer is retired',async({page})=>{
 const f=await fixture(page);f.retire();
 await page.reload();

 await page.getByRole('button',{name:'Continue saved checkout'}).click();
 await expect(page.getByRole('form',{name:'Secure payment'})).toBeVisible();
 expect(f.checkoutKeys).toHaveLength(2);expect(new Set(f.checkoutKeys).size).toBe(1);
});

for (const outcome of ['failed', 'reversed', 'pending_review'] as const) {
 test(`verified ${outcome} blocks resubmission of the displayed checkout`, async ({ page }) => {
  const f = await fixture(page);
  await page.route(`**/api/orders/${orderId}/status`, route => route.fulfill({ json: {
   order: f.order, attempts: [{ id: attemptId, state: outcome === 'pending_review' ? 'review' : outcome }],
   entitlementId: null, entitlementRevokedAt: null, simulation: true,
   fulfillmentState: outcome === 'pending_review' ? 'pending_review' : 'unconfirmed',
  }}));
  await page.getByRole('button', { name: 'Check payment now' }).click();
  await expect(page.getByText(outcome === 'pending_review' ? 'Being reviewed' : 'Payment failed', { exact: true })).toBeVisible();
  const retry = page.getByRole('button', { name: 'Continue saved checkout' });
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancel this unpaid checkout' })).toHaveCount(0);
  // The remaining form must stay inert even if something submits it.
  await page.locator('form.form-grid').first().evaluate(form => (form as HTMLFormElement).requestSubmit());
  const review = page.getByRole('button', { name: 'Buy another bundle' });
  if (outcome === 'pending_review') {
   await expect(review).toHaveCount(0);
   expect(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.endsWith(':purchase-details')))).toBe(true);
  } else {
   await review.click();
   await expect(page.getByRole('button', { name: /^Continue to pay/ })).toBeVisible();
   expect(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.endsWith(':purchase-details')))).toBe(false);
  }
  expect(f.checkoutKeys).toHaveLength(1);
 });
}

test('a submitted payment confirms by itself and leads straight to connecting',async({page})=>{
 const f=await fixture(page);
 await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();
 await expect(page.getByText('Confirming your payment. This page updates by itself; do not pay again.',{exact:true})).toBeVisible();
 f.verify();
 // No tap: the page reads the authoritative order until the payment is confirmed.
 await expect(page.getByText('Ready to connect',{exact:true})).toBeVisible({timeout:15_000});
 await expect(page.getByRole('combobox',{name:'Bundle',exact:true})).toHaveCount(0);
 await page.getByRole('button',{name:'View my bundle',exact:true}).click();
 await expect(page.getByRole('heading',{name:'Your usage',exact:true})).toBeVisible();
 expect(f.checkoutKeys).toHaveLength(1);
});

test('status reads stop while the page is offline and do not start before a payment is submitted',async({page,context})=>{
 let reads=0;const f=await fixture(page);
 page.on('request',request=>{if(request.url().endsWith(`/api/orders/${orderId}/status`))reads++;});
 await page.waitForTimeout(6_000);expect(reads).toBe(0);
 await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();await expect.poll(()=>reads).toBeGreaterThan(0);
 await context.setOffline(true);const before=reads;await page.waitForTimeout(6_000);expect(reads).toBe(before);
 expect(f.checkoutKeys).toHaveLength(1);
});

test('a price that changed since it was shown stops before any payment is prepared',async({page})=>{
 const f=await fixture(page,undefined,700);
 await expect(page.getByText('The price of this bundle is now $7.00. Nothing has been charged.',{exact:false})).toBeVisible();
 await expect(page.getByRole('form',{name:'Secure payment'})).toHaveCount(0);expect(f.checkoutKeys).toHaveLength(0);
 await expect(page.getByRole('button',{name:'Cancel this unpaid checkout'})).toBeEnabled();
 // Continuing is a second, informed choice at the new price.
 await page.getByRole('button',{name:'Continue saved checkout'}).click();
 await expect(page.getByRole('button',{name:'Pay $7.00',exact:true})).toBeVisible();expect(f.checkoutKeys).toHaveLength(1);
});

const confirming='Confirming your payment. This page updates by itself; do not pay again.';
const statusUrl=`**/api/orders/${orderId}/status`;
const unpaid=(order:object)=>({order,attempts:[{id:attemptId,state:'pending'}],entitlementId:null,entitlementRevokedAt:null,fulfillmentState:'unconfirmed',simulation:true});
const paid=(order:object)=>({order:{...order,status:'payment_confirmed'},attempts:[{id:attemptId,state:'succeeded'}],entitlementId:'11111111-1111-4111-8111-111111111111',entitlementRevokedAt:null,fulfillmentState:'fulfilled',simulation:true});

test('reopening a card checkout that was never paid does not claim a payment is being confirmed',async({page})=>{
 const f=await fixture(page);await page.reload();
 await expect(page.getByText('Not paid yet',{exact:true})).toBeVisible();
 await expect(page.getByText('We have not received a payment for this order.',{exact:false})).toBeVisible();
 await expect(page.getByText(confirming,{exact:true})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Continue saved checkout'})).toHaveClass(/primary/);
 // It may still have been paid just before it was reopened, so it is checked without a tap.
 f.verify();await expect(page.getByText('Ready to connect',{exact:true})).toBeVisible({timeout:15_000});
 expect(f.checkoutKeys).toHaveLength(1);
});

test('a payment whose reply was lost is checked automatically and never called unpaid',async({page})=>{
 const f=await fixture(page);await page.evaluate(()=>{(window as any).stripeLost=true;});
 await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();
 await expect(page.getByText('Checking payment',{exact:true})).toBeVisible();
 await expect(page.getByText('We could not tell whether this payment went through.',{exact:false})).toBeVisible();
 await expect(page.getByText('Not paid yet',{exact:true})).toHaveCount(0);
 f.verify();await expect(page.getByText('Ready to connect',{exact:true})).toBeVisible({timeout:15_000});
 expect(f.checkoutKeys).toHaveLength(1);expect(await page.evaluate(()=>(window as any).stripeConfirmCount)).toBe(1);
});

test('a customer who paid and comes back online much later is checked straight away',async({page,context})=>{
 await page.clock.install();const f=await fixture(page);
 await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();
 await expect(page.getByText(confirming,{exact:true})).toBeVisible();
 await context.setOffline(true);await page.clock.fastForward('20:00');
 f.verify();await context.setOffline(false);await page.clock.runFor(5_000);
 await expect(page.getByText('Ready to connect',{exact:true})).toBeVisible();expect(f.checkoutKeys).toHaveLength(1);
});

test('repeated failed checks are shown, and checking recovers by itself',async({page})=>{
 const f=await fixture(page);await page.clock.install();
 await page.route(statusUrl,route=>route.fulfill({status:503,json:{error:'service_unavailable'}}));
 await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();
 const notice=page.getByText('PasoFi can’t check this payment right now and will keep trying.',{exact:false});
 await expect(async()=>{await page.clock.runFor(5_000);await expect(notice).toBeVisible({timeout:200});}).toPass({timeout:20_000});
 await page.unroute(statusUrl);f.verify();
 await expect(async()=>{await page.clock.runFor(10_000);await expect(page.getByText('Ready to connect',{exact:true})).toBeVisible({timeout:200});}).toPass({timeout:20_000});
});

test('a slow earlier check cannot replace a confirmed payment',async({page})=>{
 const f=await fixture(page);let release=()=>{},held=false;const hold=new Promise<void>(resolve=>{release=resolve;});
 await page.route(statusUrl,async route=>{
  // The first automatic read after the submission is the slow one.
  if(f.slow&&!held){held=true;await hold;await route.fulfill({json:unpaid(f.order)});return;}
  await route.fulfill({json:f.slow?paid(f.order):unpaid(f.order)});
 });
 await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();
 await expect(page.getByText(confirming,{exact:true})).toBeVisible();
 // The check made by the submission itself holds this button until it has finished.
 await expect(page.getByRole('button',{name:'Check payment now'})).toBeEnabled();
 f.slow=true;await expect.poll(()=>held,{timeout:15_000}).toBe(true);
 await page.getByRole('button',{name:'Check payment now'}).click();
 await expect(page.getByText('Ready to connect',{exact:true})).toBeVisible();
 const late=page.waitForResponse(response=>response.url().endsWith(`/api/orders/${orderId}/status`));
 release();await late;await page.waitForTimeout(300);
 await expect(page.getByText('Ready to connect',{exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'Continue saved checkout'})).toHaveCount(0);
});

test('a saved checkout shows its price before paying when the bundle list is unavailable',async({page})=>{
 const f=await fixture(page,undefined,700,true);f.retire();await page.reload();
 await page.getByRole('button',{name:'Continue saved checkout'}).click();
 await expect(page.getByText('This checkout is for $7.00.',{exact:false})).toBeVisible();expect(f.checkoutKeys).toHaveLength(0);
 await page.getByRole('button',{name:'Continue saved checkout'}).click();
 await expect(page.getByRole('button',{name:'Pay $7.00',exact:true})).toBeVisible();expect(f.checkoutKeys).toHaveLength(1);
});

test('after paying without an account, connecting comes first and signing up for the hotspot is right under it',async({page})=>{
 const f=await fixture(page);
 await page.route('**/api/session',route=>route.fulfill({json:{customerId,guest:true}}));
 await page.route('**/api/onesa/availability',route=>route.fulfill({json:{origin:new URL(route.request().url()).origin,signup:true}}));
 await page.getByRole('button',{name:'Pay $5.00',exact:true}).click();
 const reminder=page.locator('.customer-recovery-reminder');
 await expect(page.getByText('Confirming your payment. This page updates by itself; do not pay again.',{exact:true})).toBeVisible();
 await expect(reminder).toHaveCount(0);
 f.verify();
 await expect(reminder.getByText('Sign up now, so this bundle also works at the hotspot when your free minutes are over.',{exact:true})).toBeVisible({timeout:15_000});
 await expect(reminder).toHaveCount(1);
 expect(await reminder.evaluate(element=>element.previousElementSibling?.textContent)).toBe('View my bundle');
});
