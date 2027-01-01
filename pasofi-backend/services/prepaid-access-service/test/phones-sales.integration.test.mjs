import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {SignJWT} from 'jose';
import {withSwitch} from './fixtures/family.mjs';
import {phonesService} from './fixtures/phones-service.mjs';
import {voucherSmsMessage} from '../dist/vouchers.js';

// The number of phones as a term of sale: every way to buy, what administrators may change, and
// the code that opens a bundle on the next phone. With the switch on unless a test says otherwise.
process.env.PASOFI_PHONES_PER_BUNDLE='on';
const url=process.env.PAMOFI_TEST_DATABASE_URL,deliverySecret='test_delivery_secret_at_least_32_bytes';
const withService=(name,work)=>test(name,{skip:!url},async()=>{const s=await phonesService(url,{env:{INTERNAL_DELIVERY_SECRET:deliverySecret,PAMOFI_SMS_DELIVERY_ENABLED:'true',OUTBOX_DISPATCH_ENABLED:'true',INTERNAL_EVENTS_SECRET:'test_events_secret_at_least_32_bytes_long'}});try{await work(s);}finally{await s.close();}});
const made=(answer,status=201)=>{assert.equal(answer.statusCode,status,answer.body);return answer.json();};
const offer=(s,phones,id='week',version=2)=>s.call('PATCH',`/v${version}/admin/bundles/${id}`,{phones,reason:'Trial of another number of phones'});
const sold=async(s,entitlement)=>(await s.pool.query('SELECT phones FROM purchase_entitlements WHERE id=$1',[entitlement])).rows[0].phones;
const redeem=async(s,who,code)=>made(await s.redeem(who,code),200).entitlementId;
/** A counter with a shift and stock. */
async function counter(s,bundles=['week'],quantity=10){
 made(await s.call('POST','/v1/staff/cash-shifts',{siteId:s.site,currency:'USD',openingMinor:0},'agent'));
 for(const bundleId of bundles)made(await s.call('POST','/v1/admin/inventory/allocations',{agentId:s.agent,bundleId,quantity,reason:'Stock for the trial of several phones'}));
}
const cash=(s,extra,bundleId='week',amountMinor=300)=>s.call('POST','/v1/staff/sales',{siteId:s.site,bundleId,payment:{method:'cash',confirmed:true,amountMinor,currency:'USD'},...extra},'agent');
const code=async(s,sale)=>made(await s.call('GET',`/v1/staff/sales/${sale.id}/receipt`,undefined,'agent'),200).receipt.voucher.code;

withService('every way to buy keeps the number it was sold with when the offer gets smaller',async s=>{
 await counter(s);
 const bought=[];
 try{
  // Each way ends in a function that finishes the purchase after the offer has changed.
  for(const guest of [true,false]){
   const who=s.window({guest}),{order}=made(await s.post(who,'/v2/orders',{bundleId:'week',mode:'checkout'},{'idempotency-key':randomUUID()}));assert.equal(order.phones,3);
   made(await s.post(who,`/v2/orders/${order.id}/checkout`,{siteId:s.site,methodCode:'MOCKPAY'},{'idempotency-key':randomUUID()}),200);
   bought.push([guest?'card as a guest':'card with an account',async()=>{made(await s.post(who,`/v1/orders/${order.id}/mock-payment`,{outcome:'success'}),200);return made(await s.get(who,`/v2/orders/${order.id}/status`),200).entitlementId;}]);
  }
  {const who=s.window({customer:randomUUID()}),{pairing}=made(await s.post(who,'/v2/receipt-pairings',{bundleId:'week',siteId:s.site},{'idempotency-key':randomUUID()}));assert.equal(pairing.quote.phones,3);
   bought.push(['a cash code',async()=>{
    const quote=made(await s.call('POST','/v2/staff/cash-references/lookup',{code:pairing.code,siteId:s.site},'agent'),200).quote;assert.equal(quote.phones,3,'the agent reads what the customer was offered');
    const {sale}=made(await cash(s,{delivery:'receipt',pairingCode:pairing.code}));return redeem(s,who,await code(s,sale));
   }]);}
  for(const [name,extra] of [['on paper',{delivery:'paper'}],['by SMS',{delivery:'sms',phone:'263771234567'}]]){
   const {sale}=made(await cash(s,extra));assert.equal(sale.phones??3,3);bought.push([name,async()=>redeem(s,s.window({customer:randomUUID()}),await code(s,sale))]);
  }
  {const {batch}=made(await s.call('POST','/v1/admin/voucher-cards/batches',{bundleId:'week',agentId:s.agent,quantity:2,reason:'Cards for the trial of several phones'}));assert.equal(batch.phones,3);
   const {cards}=made(await s.call('GET',`/v1/admin/voucher-cards/batches/${batch.id}/sheet`),200);
   for(const [index,card] of cards.entries()){
    if(!index)made(await cash(s,{delivery:'card',cardCode:card.code}));
    bought.push([index?'a card printed before and sold after':'a card sold before',async()=>{
     if(index){assert.equal(made(await s.call('POST','/v1/staff/voucher-cards/lookup',{code:card.code},'agent'),200).phones,3,'the card says so');made(await cash(s,{delivery:'card',cardCode:card.code}));}
     return redeem(s,s.window({customer:randomUUID()}),card.code);
    }]);
   }}
  {const {code}=await s.voucher('week');bought.push(['a voucher',()=>redeem(s,s.window({customer:randomUUID()}),code)]);}
  made(await offer(s,1),200);
  assert.equal(made(await s.get(s.window(),'/v2/bundles'),200).products.find(bundle=>bundle.id==='week').phones,1);
  for(const [name,finish] of bought)assert.equal(await sold(s,await finish()),3,name);
  // What is sold from now on has the new number, and a bigger offer later makes nothing smaller.
  const after=await s.voucher('week');made(await offer(s,5),200);
  assert.equal(await sold(s,await redeem(s,s.window({customer:randomUUID()}),after.code)),1,'sold for one phone');
 }finally{made(await offer(s,3),200);}
});

withService('administrators set the number with a reason, and it stands in the record',async s=>{
 const audit=async()=>(await s.pool.query("SELECT reason,details FROM commerce_audit WHERE actor_id=$1 AND action='bundle.phones' ORDER BY created_at",[s.admin])).rows;
 try{
  const reason='Families asked for one more phone';
  for(const phones of [0,6,2.5,'3',null,true])assert.deepEqual([phones,made(await s.call('PATCH','/v2/admin/bundles/week',{phones,reason}),400).error],[phones,'invalid_phones']);
  for(const body of [{phones:4},{phones:4,reason:'short'},{phones:4,reason,price:1}])assert.equal(made(await s.call('PATCH','/v2/admin/bundles/week',body),400).error,'phones_and_reason_required');
  assert.equal((await s.call('PATCH','/v2/admin/bundles/week',{phones:4,reason},'agent')).statusCode,403);assert.equal((await s.call('PATCH','/v2/admin/bundles/nope',{phones:4,reason})).statusCode,404);
  assert.deepEqual(await audit(),[]);
  assert.deepEqual(made(await s.call('PATCH','/v2/admin/bundles/week',{phones:4,reason}),200),{product:{id:'week',published:true,phones:4}});
  assert.deepEqual(await audit(),[{reason,details:{bundleId:'week',from:3,to:4}}]);
  // Administrators can read and set it before the switch is on; customers see nothing of it.
  await withSwitch('off',async()=>{
   assert.equal(made(await s.call('GET','/v2/admin/bundles'),200).products.find(bundle=>bundle.id==='week').phones,4);
   made(await offer(s,3),200);assert.ok(made(await s.get(s.window(),'/v2/bundles'),200).products.every(bundle=>!('phones' in bundle)));
  });
 }finally{made(await offer(s,3),200);}
});

withService('a new bundle is for one phone unless the administrator says more',async s=>{
 const ids=[],create=(extra,key)=>{const id=`phones-${randomUUID().slice(0,8)}`;ids.push(id);return [id,{id,priceMinor:100,currency:'USD',byteLimit:'1000000000',validitySeconds:86400,published:false,reason:'Trial bundle for several phones',...extra},key??randomUUID()];};
 const phones=async id=>(await s.pool.query('SELECT phones FROM bundle_versions WHERE id=$1',[id])).rows[0]?.phones;
 try{
  const [one,plain,key]=create({});made(await s.call('POST','/v2/admin/bundles',plain,'admin',key));assert.equal(await phones(one),1);
  const [two,four,again]=create({phones:4});const created=made(await s.call('POST','/v2/admin/bundles',four,'admin',again));assert.equal(await phones(two),4);assert.equal((created.product??created.bundle).phones,4);
  // The same request again is answered, one with another number is not the same.
  assert.ok((await s.call('POST','/v2/admin/bundles',four,'admin',again)).statusCode<300);assert.equal((await s.call('POST','/v2/admin/bundles',{...four,phones:5},'admin',again)).statusCode,409);
  for(const value of [0,6,'2'])assert.equal(made(await s.call('POST','/v2/admin/bundles',create({phones:value})[1]),400).error,'invalid_phones');
 }finally{await s.pool.query('DELETE FROM bundle_versions WHERE id=ANY($1::text[])',[ids]);}
});

withService('a guest sees one code for the way back and for the next phone, as long as it opens the bundle',async s=>{
 const who=s.window(),codes=async(window=who)=>(await s.access(window)).entitlements.map(item=>[item.phones,item.returnCode]),first=await s.voucher('week');
 await redeem(s,who,first.code);assert.deepEqual(await codes(),[[3,first.code]]);
 const answer=await s.get(who,'/v2/access');assert.equal(answer.headers['cache-control'],'no-store');
 // The installed apps read the older address of the same answer.
 assert.equal(made(await s.get(who,'/v1/access'),200).entitlements[0].returnCode,first.code);
 assert.deepEqual(await codes(s.window({guest:false})),[[3,undefined]],'an account signs in instead');
 // Without the switch each bundle has its own code, also in an account, and nothing says how many phones.
 const plainly=(mode,window,expected)=>withSwitch(mode,async()=>{const list=(await s.access(window)).entitlements;assert.ok(list.every(item=>!('phones' in item)));assert.deepEqual(list.map(item=>item.returnCode).sort(),[...expected].sort(),mode);});
 for(const mode of ['off','learn'])for(const window of [who,s.window({guest:false})])await plainly(mode,window,[first.code]);
 // A newer voucher: only its code opens this guest, so the window shows that one for both.
 const second=await s.voucher('flex');await redeem(s,who,second.code);
 assert.deepEqual((await codes()).sort(),[[2,second.code],[3,second.code]]);
 // A bundle for one phone counts like the others: only the newest code is taken, and it opens all of them.
 const mini=await s.voucher('mini');await redeem(s,who,mini.code);assert.deepEqual((await codes()).sort(),[[1,mini.code],[2,mini.code],[3,mini.code]]);
 const next=await s.redeem(s.window({customer:randomUUID()}),mini.code);assert.deepEqual([next.statusCode,next.json().customerId],[200,s.id],next.body);
 // Something was also bought without a code. No code opens this guest then.
 await s.buy(3);assert.deepEqual((await codes()).map(([,shown])=>shown),[undefined,undefined,undefined,undefined]);
 for(const mode of ['off','learn'])await plainly(mode,who,[first.code,second.code,mini.code,undefined]);
});

withService('the code of a bundle for one phone stays the way back to it with every value of the switch',async s=>{
 const who=s.window(),mini=await s.voucher('mini');await redeem(s,who,mini.code);
 for(const mode of ['off','learn','on'])await withSwitch(mode,async()=>{
  const [item]=(await s.access(who)).entitlements;assert.deepEqual([item.phones,item.returnCode],[mode==='on'?1:undefined,mini.code],mode);
  const back=await s.redeem(s.window({customer:randomUUID()}),item.returnCode);assert.deepEqual([back.statusCode,back.json().customerId],[200,s.id],back.body);
 });
});

withService('an older code no longer opens a newer bundle, and says so; without the switch it does',async s=>{
 const holder=s.window(),[older,newer]=[await s.voucher('week'),await s.voucher('week')];
 await redeem(s,holder,older.code);
 const opens=async code=>{const answer=await s.redeem(s.window({customer:randomUUID()}),code);return [answer.statusCode,answer.json().error,answer.json().newerCode,answer.json().customerId===s.id];};
 assert.deepEqual(await opens(older.code),[200,undefined,undefined,true]);assert.deepEqual(s.opened.at(-1),{customerId:s.id,phones:3},'identity allows more openings for more phones');
 await redeem(s,holder,newer.code);const before=s.opened.length;
 assert.deepEqual(await opens(older.code),[409,'voucher_needs_help',true,false]);assert.equal(s.opened.length,before);
 assert.deepEqual(await opens(newer.code),[200,undefined,undefined,true]);
 for(const mode of ['off','learn'])await withSwitch(mode,async()=>{assert.deepEqual(await opens(older.code),[200,undefined,undefined,true],mode);assert.deepEqual(s.opened.at(-1),{customerId:s.id});});
 // The newer bundle is finished: the older code is good again.
 await s.pool.query("UPDATE purchase_entitlements SET activated_at=now()-interval '10 days' WHERE customer_id=$1 AND source_voucher_id=(SELECT id FROM issued_vouchers WHERE sale_id=$2)",[s.id,newer.saleId]);
 assert.deepEqual(await opens(older.code),[200,undefined,undefined,true]);
});

test('the SMS says how many phones the code works on and stays one SMS',()=>{
 const code='ABCD-EFGH-JKLM-NPQR',today=(bundle,demo)=>voucherSmsMessage(bundle,code,demo,1);
 assert.equal(voucherSmsMessage('three-week-v1',code,false,5),`PasoFi THREE WEEK voucher: ${code}. Redeem on PasoFi Wi-Fi. Same code on up to 5 phones. Keep this code private.`);
 for(const bundle of ['mini','flex','week','fortnight','three-week-v1','month-80gb-v1','unlimited-week-v1','unlimited-month-v1'])for(const demo of [false,true]){
  const message=voucherSmsMessage(bundle,code,demo,5);assert.ok(message.length<=160&&/^[\x20-\x7e]+$/.test(message),`${message.length} characters`);
  assert.equal(/voucher: ([A-Z2-9-]+)\./.exec(message)[1],code);assert.ok(!today(bundle,demo).includes('phones'));
  for(const mode of ['off','learn']){process.env.PASOFI_PHONES_PER_BUNDLE=mode;assert.equal(voucherSmsMessage(bundle,code,demo,5),today(bundle,demo),mode);}
  process.env.PASOFI_PHONES_PER_BUNDLE='on';
 }
});
withService('the notification service gets this text for a sale by SMS',async s=>{
 await counter(s,['week','mini']);
 const token=await new SignJWT({scope:'delivery:read'}).setProtectedHeader({alg:'HS256'}).setIssuer('notification').setSubject('notification').setAudience('prepaid-access').setIssuedAt().setExpirationTime('30s').sign(new TextEncoder().encode(deliverySecret));
 for(const [bundle,amount,words] of [['week',300,'Same code on up to 3 phones. '],['mini',50,'']]){
  const {sale}=made(await cash(s,{delivery:'sms',phone:'263771234567'},bundle,amount));
  const delivery=made(await s.app.inject({url:`/internal/v1/deliveries/${sale.id}`,headers:{authorization:`Bearer ${token}`}}),200);
  assert.equal(delivery.message,`PasoFi ${bundle.toUpperCase()} voucher: ${await code(s,sale)}. Redeem on PasoFi Wi-Fi. ${words}Keep this code private.`);
 }
});

withService('the invoice names the number only when the bundle has more than one phone and was sold so',async s=>{
 await counter(s,['week','mini']);
 const line=async sale=>(await s.pool.query('SELECT snapshot->\'line\' AS line FROM paid_invoices WHERE sale_id=$1',[sale.id])).rows[0].line;
 const early=made(await withSwitch('off',()=>cash(s,{delivery:'paper'}))),week=made(await cash(s,{delivery:'paper'})),mini=made(await cash(s,{delivery:'paper'},'mini',50));
 assert.deepEqual([(await line(week.sale)).phones,'phones' in await line(mini.sale),'phones' in await line(early.sale)],[3,false,false]);
 for(const {invoice} of [early,week,mini]){const pdf=await s.call('GET',`/v1/staff/invoices/${invoice.id}/pdf`,undefined,'agent');assert.equal(pdf.statusCode,200);assert.match(pdf.rawPayload.toString('ascii',0,8),/^%PDF-/);}
 // Issued before the change: nothing about it changes.
 const before=(await s.call('GET',`/v1/staff/invoices/${early.invoice.id}/pdf`,undefined,'agent')).rawPayload,after=await withSwitch('off',async()=>(await s.call('GET',`/v1/staff/invoices/${early.invoice.id}/pdf`,undefined,'agent')).rawPayload);
 assert.ok(before.equals(after));
});

withService('staff see how many phones a customer may use and how many are online',async s=>{
 await counter(s);const who=s.window(),{sale}=made(await cash(s,{delivery:'paper'}));await redeem(s,who,await code(s,sale));
 const first=await s.join('a',{windowKey:who.windowKey}),second=await s.join('b');for(const phone of [first,second])await s.packet(phone,'start');
 const listed=made(await s.call('GET','/v1/staff/sales',undefined,'agent'),200).sales.find(item=>item.id===sale.id);assert.deepEqual([listed.phones,listed.phonesOnline],[3,2]);
 const connections=made(await s.call('GET','/v1/admin/network/connections'),200).connections.filter(item=>item.siteName?.startsWith('Phones test 1'));
 assert.deepEqual(connections.map(item=>[item.phonesAllowed,item.phonesOnline]),[[3,2],[3,2]]);
 await withSwitch('off',async()=>{
  const plain=made(await s.call('GET','/v1/staff/sales',undefined,'agent'),200).sales.find(item=>item.id===sale.id);assert.ok(!('phones' in plain)&&!('phonesOnline' in plain));
  assert.ok(made(await s.call('GET','/v1/admin/network/connections'),200).connections.every(item=>!('phonesAllowed' in item)));
 });
});
