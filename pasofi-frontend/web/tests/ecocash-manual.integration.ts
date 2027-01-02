import {test,expect,type Page} from '@playwright/test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomInt,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

// EcoCash Send Money through the real identity and prepaid services and their
// databases. Nobody sends money here: the wallet history is what the test says
// it is, exactly as a checker's word is in production.
const execute=promisify(execFile);
const identityDirectory=fileURLToPath(new URL('../../../pasofi-backend/services/identity-service/',import.meta.url));
type Person={staffId:string;email:string;password:string};
async function identityFixture<T>(args:string[]):Promise<T>{
 if(process.env.PAMOFI_TEST_CONFIRM_ISOLATED!=='1'||!process.env.PAMOFI_TEST_IDENTITY_DATABASE_URL)throw Error('Use the isolated full browser verification gate');
 const {stdout}=await execute(process.execPath,['test/fixtures/staff.mjs',...args],{cwd:identityDirectory,timeout:45000,
  env:{...process.env,APP_ENV:'demo',NODE_ENV:'development',PAMOFI_TEST_DATABASE_URL:process.env.PAMOFI_TEST_IDENTITY_DATABASE_URL}});
 return JSON.parse(stdout.trim());
}
async function login(page:Page,user:Person,baseURL:string){
 await page.goto(baseURL);await page.getByRole('button',{name:'Staff sign-in',exact:true}).click();
 await page.getByLabel('Email',{exact:true}).fill(user.email);await page.getByLabel('Password',{exact:true}).fill(user.password);
 await page.getByRole('button',{name:'Continue to verification'}).click();
 const {code}=await identityFixture<{code:string}>(['code',user.staffId]);
 await page.getByLabel('Authenticator code').fill(code);await page.getByRole('button',{name:'Verify authenticator'}).click();
}
const newCode=()=>`PP261226.${randomInt(1000,9999)}.P${randomInt(10000,99999)}`;
async function buy(page:Page,baseURL:string){
 await page.goto(new URL('/#checkout?bundle=flex',baseURL).href);
 await page.getByRole('radio', { name: 'EcoCash', exact: true }).check();
 const opened=page.waitForResponse(r=>/^\/api\/orders\/[0-9a-f-]+\/checkout$/.test(new URL(r.url()).pathname));
 await page.getByRole('button',{name:/^Continue to pay/}).click();
 const response=await opened;expect(response.status()).toBe(200);
 await expect(page.getByText(/^Send \$[0-9.]+ with EcoCash$/)).toBeVisible();
 return {orderId:new URL(response.url()).pathname.split('/')[3],payment:(await response.json()).ecocashManual};
}
async function sendCode(page:Page,text:string){
 await page.getByLabel('Approval code').fill(text);await page.getByRole('button',{name:'Send code'}).click();
 await expect(page.getByText('We are checking your payment.')).toBeVisible();
}

test('real services add the bundle only after a checker finds the EcoCash payment, once per code',async({browser,baseURL})=>{
 test.setTimeout(180000);
 const base=baseURL!,admin=await identityFixture<Person>(['create']),agent=await identityFixture<Person>(['create-agent',process.env.PAMOFI_TEST_AGENT_STRIPE_SITE_ID!]);
 const contexts=await Promise.all([0,1,2,3].map(()=>browser.newContext())),[adminPage,agentPage,first,second]=await Promise.all(contexts.map(context=>context.newPage()));
 try{
  await login(adminPage,admin,base);await expect(adminPage.getByRole('heading',{name:'Administration',exact:true})).toBeVisible();
  const {orderId,payment}=await buy(first,base),price=(payment.amountMinor/100).toFixed(2),code=newCode(),wrong=newCode();
  expect(payment).toMatchObject({state:'awaiting_code',number:'0771234567',name:'PasoFi Test Wallet',open:true});
  await expect(first.getByText('EcoCash must show the name PasoFi Test Wallet before you enter your PIN.')).toBeVisible();
  await sendCode(first,wrong);

  await adminPage.getByRole('button',{name:'EcoCash payments',exact:true}).click();
  const card=(value:string)=>adminPage.getByRole('listitem').filter({hasText:value});
  await card(wrong).getByRole('button',{name:'Not found',exact:true}).click();await adminPage.getByLabel('No payment with this code').check();await adminPage.getByRole('button',{name:'Tell the customer'}).click();
  await expect(adminPage.getByText(`The customer has been told that ${wrong} was not accepted.`)).toBeVisible();
  await first.getByRole('button',{name:'Check payment now'}).click();await expect(first.getByText('No payment was found with this code.')).toBeVisible();
  // The customer pastes the whole message; only its code is sent.
  const request=first.waitForRequest(r=>r.url().endsWith('/ecocash-code'));await sendCode(first,`You sent USD ${price}. Approval Code: ${code}. New wallet balance: USD 3.10`);expect((await request).postDataJSON()).toEqual({code});

  // Neither a customer, a selling agent nor a stranger can decide or see payments.
  await login(agentPage,agent,base);await expect(agentPage.locator('.admin-page-head h3')).toHaveText('Sell');
  const list=new URL('/api/staff/ecocash-payments',base).href,confirm=(id:string)=>new URL(`/api/staff/ecocash-payments/${id}/confirm`,base).href;
  expect((await agentPage.request.get(list)).status()).toBe(403);expect((await first.request.get(list)).status()).toBe(401);
  const listed=await (await adminPage.request.get(list)).json(),waiting=listed.payments.find((item:{code:string})=>item.code===code);expect(waiting).toBeTruthy();
  const post=(page:Page,url:string,data:unknown)=>page.request.post(url,{headers:{origin:base,'Idempotency-Key':randomUUID()},data});
  const decision={submission:waiting.submission,receivedMinor:payment.amountMinor,confirmed:true};
  expect((await post(agentPage,confirm(waiting.id),decision)).status()).toBe(403);expect((await post(first,confirm(waiting.id),decision)).status()).toBe(401);
  const other=await buy(second,base);expect((await post(second,new URL(`/api/orders/${orderId}/ecocash-code`,base).href,{code:newCode()})).status()).toBe(404);
  const access=async(page:Page)=>(await (await page.request.get(new URL('/api/access',base).href)).json()).entitlements;
  expect(await access(first)).toHaveLength(0);

  await adminPage.getByRole('button',{name:'Refresh payments'}).click();await card(code).getByRole('button',{name:'Found it',exact:true}).click();
  await adminPage.getByLabel('Amount in the EcoCash history (USD)').fill(price);await adminPage.getByRole('button',{name:'Confirm payment'}).click();
  await expect(adminPage.getByText(`${code} is confirmed. The customer has the bundle.`)).toBeVisible();
  await first.getByRole('button',{name:'Check payment now'}).click();await expect(first.getByText(/payment received\. Your bundle’s time starts/i)).toBeVisible();
  expect(await access(first)).toHaveLength(1);

  // The same code, typed with a look-alike letter, never pays twice.
  await sendCode(second,code.replace(/0/g,'O'));await adminPage.getByRole('button',{name:'Refresh payments'}).click();
  await expect(adminPage.getByText('This code has already paid for another bundle.',{exact:false}).first()).toBeVisible();
  const again=(await (await adminPage.request.get(list)).json()).payments.find((item:{orderId:string})=>item.orderId===other.orderId);expect(again.codeUsed).toBe(true);
  const reused=await post(adminPage,confirm(again.id),{submission:again.submission,receivedMinor:payment.amountMinor,confirmed:true});
  expect(reused.status()).toBe(409);expect(await reused.json()).toEqual({error:'ecocash_code_used'});expect(await access(second)).toHaveLength(0);

  // Reversing withdraws the bundle from the customer.
  await adminPage.getByRole('button',{name:'Checked',exact:true}).click();await card(code).filter({hasText:'Confirmed'}).getByRole('button',{name:'Reverse',exact:true}).click();
  await adminPage.getByLabel('I have already sent the money back with EcoCash').check();await adminPage.getByLabel('Note').fill('Returned in the isolated browser test');await adminPage.getByRole('button',{name:'Reverse payment'}).click();
  await expect(adminPage.getByText(`${code} is reversed. Its bundle no longer works.`)).toBeVisible();
  expect((await access(first)).filter((item:{revoked_at:string|null})=>!item.revoked_at)).toHaveLength(0);
 }finally{await Promise.all(contexts.map(context=>context.close()));}
});
