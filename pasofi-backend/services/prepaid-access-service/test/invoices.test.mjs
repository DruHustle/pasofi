import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {PDFDocument,PDFArray,PDFName,decodePDFRawStream} from 'pdf-lib';
import {renderInvoicePdf} from '../dist/invoice-pdf.js';
import {normalizeInvoiceDelivery,invoiceDeliveryDetails,invoiceTokenHash,issueCashInvoice} from '../dist/invoices.js';
import {seal} from '../dist/delivery-crypto.js';

export const sampleInvoice={schemaVersion:1,number:'PFI-0000000042',issuedAt:'2026-11-06T12:30:00.000Z',paidAt:'2026-11-06T12:29:55.000Z',
 operator:{name:'Example PasoFi Merchant',brand:'Pasofi',address:'1 Example Street',supportPhone:'+263 771 000 000'},
 source:{type:'cash',id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',siteName:'Sample location'},
 line:{bundleId:'month-100gb-v2',description:'Prepaid Wi-Fi data',quantity:1,byteLimit:'100000000000',validitySeconds:2592000,unitAmountMinor:1000,totalMinor:1000},
 payment:{method:'cash',evidence:'agent_attestation',reference:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',provider:null},currency:'USD',totalMinor:1000,simulation:false,notice:'Not a ZIMRA fiscal tax invoice.'};
function renderedText(doc){
 const page=doc.getPages()[0],fontMaps=new Map();
 const fonts=doc.context.lookup(page.node.Resources().get(PDFName.of('Font')));
 for(const[name,reference]of fonts.entries()){
  const font=doc.context.lookup(reference),mapping=doc.context.lookup(font.get(PDFName.of('ToUnicode')));
  const cmap=Buffer.from(decodePDFRawStream(mapping).decode()).toString(),characters=new Map();
  for(const match of cmap.matchAll(/^<([0-9A-Fa-f]+)>\s+<([0-9A-Fa-f]+)>$/gm))characters.set(match[1].toUpperCase(),match[2].match(/.{4}/g).map(value=>String.fromCharCode(parseInt(value,16))).join(''));
  fontMaps.set(name.toString().slice(1),characters);
 }
 const contents=doc.context.lookup(page.node.Contents()),streams=contents instanceof PDFArray?contents.asArray().map(ref=>doc.context.lookup(ref)):[contents];
 const content=streams.map(stream=>Buffer.from(decodePDFRawStream(stream).decode()).toString()).join('\n');
 let current,words=[];
 for(const match of content.matchAll(/\/([^\s]+) [\d.]+ Tf|<([0-9A-Fa-f]+)> Tj/g)){
  if(match[1])current=fontMaps.get(match[1]);
  else words.push(match[2].match(/.{4}/g).map(code=>current?.get(code.toUpperCase())??'?').join(''));
 }
 return {words:words.join(' '),content};
}
test('invoice contacts are optional, bounded and normalized without allowing header injection',()=>{
 assert.deepEqual(normalizeInvoiceDelivery(undefined),{channel:'download'});
 assert.deepEqual(normalizeInvoiceDelivery({channel:'email',recipient:' person+receipt@EXAMPLE.COM '}),{channel:'email',recipient:'person+receipt@example.com'});
 for(const recipient of ['+263 771 000 000','0771000000','263771000000'])assert.deepEqual(normalizeInvoiceDelivery({channel:'sms',recipient}),{channel:'sms',recipient:'263771000000'});
 for(const input of [null,[],{},'email',{channel:'email',recipient:'x@example.com\r\nBcc:y@example.com'},{channel:'email',recipient:'x..y@example.com'},{channel:'email',recipient:'x@localhost'},{channel:'sms',recipient:'+15551234567'},{channel:'download',recipient:'person@example.com'},{channel:'email',recipient:'person@example.com',cc:'other@example.com'}])assert.throws(()=>normalizeInvoiceDelivery(input),{code:'invalid_invoice_delivery'});
});
test('PDF stores the invoice number, exact payment and allowance with fiscal and credential boundaries',async()=>{
 const bytes=await renderInvoicePdf(sampleInvoice),doc=await PDFDocument.load(bytes);
 // Recorded from the pinned schema-1 renderer before time-only support. The
 // immutable historical document must not change when schema 2 is introduced.
 assert.equal(createHash('sha256').update(bytes).digest('hex'),'79886c5ea6fcdac6de5f3e824e5ca7acb428eb997e93c6d6d76b5d8b7ea81bd4');
 assert.equal(bytes.subarray(0,5).toString(),'%PDF-');assert.equal(doc.getPageCount(),1);assert.equal(doc.getTitle(),'PFI-0000000042 - Pasofi paid invoice');
 assert.equal(doc.getCreationDate().toISOString(),sampleInvoice.issuedAt);
 const {words,content}=renderedText(doc);
 for(const expected of ['PAID INVOICE','PFI-0000000042','Example PasoFi Merchant','1 Example Street','USD 10.00','100 GB - 30 days','Cash received and confirmed','Not a ZIMRA fiscal tax invoice.'])assert.ok(words.includes(expected),expected);
 assert.ok(!words.includes('VAT 0'));assert.ok(!content.includes('/JavaScript'));assert.ok(bytes.length<100000);
 const simulated=await renderInvoicePdf({...sampleInvoice,simulation:true,source:{...sampleInvoice.source,siteName:'Long unicode location 名'.repeat(4)}});assert.equal((await PDFDocument.load(simulated)).getPageCount(),1);
});
test('schema-2 invoices describe exact unlimited durations and prices without fabricated data caps',async()=>{
 const offers=[['30m',1800,50,'30 minutes'],['1h',3600,75,'1 hour'],['5h',18000,150,'5 hours'],['day',86400,200,'1 day'],['week',604800,600,'7 days'],['month',2592000,1500,'30 days']];
 for(const [name,seconds,price,duration] of offers){
  const snapshot={...sampleInvoice,schemaVersion:2,totalMinor:price,line:{...sampleInvoice.line,bundleId:`unlimited-${name}-v1`,allowanceType:'time_only',byteLimit:null,validitySeconds:seconds,unitAmountMinor:price,totalMinor:price}};
  const document=await PDFDocument.load(await renderInvoicePdf(snapshot),{updateMetadata:false}),{words}=renderedText(document);
  assert.equal(document.getPageCount(),1);assert.equal(document.getProducer(),'Pasofi invoice renderer v2');
  assert.ok(words.includes(`Unlimited data - ${duration} after activation`),words);
  assert.ok(words.includes(`USD ${(price/100).toFixed(2)}`),words);
  assert.ok(!/\b(?:GB|null|undefined)\b/.test(words),words);
  assert.equal(snapshot.line.byteLimit,null,'rendering must not mutate the stored allowance');
 }
});
test('invoice renderer fails closed on inconsistent schemas, modes, nulls and invalid durations',async()=>{
 const timed={...sampleInvoice,schemaVersion:2,line:{...sampleInvoice.line,allowanceType:'time_only',byteLimit:null,validitySeconds:3600}};
 const invalid=[
  {...sampleInvoice,line:{...sampleInvoice.line,byteLimit:null}},
  {...sampleInvoice,line:{...sampleInvoice.line,allowanceType:'time_only'}},
  {...sampleInvoice,line:{...sampleInvoice.line,byteLimit:'0'}},
  {...sampleInvoice,line:{...sampleInvoice.line,byteLimit:'NaN'}},
  {...timed,line:{...timed.line,allowanceType:undefined}},
  {...timed,line:{...timed.line,allowanceType:'metered'}},
  {...timed,line:{...timed.line,byteLimit:'1000000000'}},
  {...timed,schemaVersion:3},
  ...[0,-1,0.5,NaN,Infinity,'3600'].map(validitySeconds=>({...timed,line:{...timed.line,validitySeconds}})),
 ];
 for(const snapshot of invalid)await assert.rejects(renderInvoicePdf(snapshot),/invalid_invoice_allowance/);
});
test('cash invoice snapshots preserve legacy metered shape and immutable time-only terms on retry',async()=>{
 const keys={activeId:'invoice-test',keys:{'invoice-test':randomBytes(32)}};
 for(const allowance of [{allowance_type:'metered',byte_limit:'2000000000',bundle_id:'flex-2gb-v1',price_minor:50,validity_seconds:259200},{allowance_type:'time_only',byte_limit:null,bundle_id:'unlimited-1h-v1',price_minor:75,validity_seconds:3600}]){
  const sale={id:randomUUID(),agent_id:randomUUID(),site_id:randomUUID(),paired_customer_id:null,site_name:'Synthetic location',cash_confirmed_at:new Date(sampleInvoice.paidAt),currency:'USD',simulation:true,...allowance};
  let stored=null,insertions=0,deliveryInsertions=0;
  const client={async query(sql,values=[]){
   if(sql.startsWith('SELECT s.*'))return {rows:[sale]};
   if(sql.startsWith('SELECT id,number FROM paid_invoices'))return {rows:stored?[{id:stored.id,number:stored.snapshot.number}]:[]};
   if(sql.includes("nextval('paid_invoice_number_seq')"))return {rows:[{serial:'42',issued_at:new Date(sampleInvoice.issuedAt)}]};
   if(sql.startsWith('INSERT INTO paid_invoices')){insertions++;stored={id:values[0],snapshot:JSON.parse(values[13])};return {rows:[]};}
   if(sql.startsWith('INSERT INTO invoice_deliveries')){deliveryInsertions++;return {rows:[]};}
   throw Error(`Unexpected invoice operation: ${sql}`);
  }};
  const issued=await issueCashInvoice(client,sale.id,undefined,keys),snapshot=structuredClone(stored.snapshot);
  assert.equal(snapshot.schemaVersion,allowance.allowance_type==='time_only'?2:1);
  assert.deepEqual(snapshot.line,{bundleId:allowance.bundle_id,description:'Prepaid Wi-Fi data',quantity:1,validitySeconds:allowance.validity_seconds,unitAmountMinor:allowance.price_minor,totalMinor:allowance.price_minor,...(allowance.allowance_type==='time_only'?{allowanceType:'time_only'}:{}),byteLimit:allowance.byte_limit});
  assert.equal(snapshot.totalMinor,allowance.price_minor);assert.equal(snapshot.payment.evidence,'agent_attestation');
  assert.deepEqual(await issueCashInvoice(client,sale.id,undefined,keys),issued);
  assert.deepEqual(stored.snapshot,snapshot);assert.equal(insertions,1);assert.equal(deliveryInsertions,1);
 }
});
test('internal SMS details decrypt only the scoped token and reject expiry or corruption',()=>{
 const keys={activeId:'invoice-test',keys:{'invoice-test':randomBytes(32)}},id=randomUUID(),token=randomBytes(32).toString('base64url');
 const encrypted=seal(JSON.stringify({recipient:'263771000000',token}),keys,`invoice:${id}`);
 const env={VOUCHER_DELIVERY_ACTIVE_KEY_ID:keys.activeId,VOUCHER_DELIVERY_KEYS_JSON:JSON.stringify({[keys.activeId]:keys.keys[keys.activeId].toString('base64')}),PUBLIC_ORIGIN:'https://pasofi.example'};
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));Object.assign(process.env,env);
 try{
  const row={id,number:'PFI-42',simulation:false,channel:'sms',key_id:encrypted.keyId,payload_iv:encrypted.iv,payload_cipher:encrypted.cipher,payload_tag:encrypted.tag,download_token_hash:invoiceTokenHash(token),token_expires_at:new Date(Date.now()+10000)};
  const result=invoiceDeliveryDetails(row,false);assert.equal(result.link,`https://pasofi.example/#invoice=${token}`);assert.equal(result.to,'263771000000');assert.equal(result.filename,'PFI-42.pdf');assert.equal(result.expiresAt,row.token_expires_at.toISOString());
  assert.throws(()=>invoiceDeliveryDetails({...row,token_expires_at:new Date(0)},false),{code:'invoice_link_expired'});
  assert.throws(()=>invoiceDeliveryDetails({...row,download_token_hash:randomBytes(32)},false),{code:'invoice_delivery_unavailable'});
  assert.deepEqual(invoiceDeliveryDetails({...row,channel:'download'},false),{invoiceId:id,invoiceNumber:'PFI-42',simulation:false,filename:'PFI-42.pdf',contentType:'application/pdf',channel:'none'});
 }finally{for(const[key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});

test('only approved runtime data identifies a legal invoice seller',async()=>{
 const {invoiceIssuer}=await import('../dist/invoices.js');
 const approved={name:'Example Seller Ltd',address:'2 Example Avenue',taxId:'EXAMPLE-001'};
 assert.equal(invoiceIssuer(JSON.stringify(approved),false).taxId,'EXAMPLE-001');
 assert.equal(invoiceIssuer(JSON.stringify(approved),false).issuerConfirmed,true);
 assert.deepEqual(invoiceIssuer(undefined,false),{name:'PasoFi',brand:'PasoFi',address:'',supportPhone:'',issuerConfirmed:true});
 assert.equal(invoiceIssuer(JSON.stringify({name:'Example Seller Ltd'}),false).issuerConfirmed,true);
 assert.equal(invoiceIssuer('malformed',false).issuerConfirmed,false);
 assert.equal(invoiceIssuer(JSON.stringify(approved),true).name,'Example PasoFi Merchant');
});

test('the PDF names the number of phones only when the invoice holds one',async()=>{
 const withLine=line=>({...sampleInvoice,line:{...sampleInvoice.line,...line}}),words=async line=>renderedText(await PDFDocument.load(await renderInvoicePdf(withLine(line)))).words;
 assert.match(await words({phones:5}),/ - 5 phones at once/);assert.doesNotMatch(await words({}),/phones at once/);
 for(const phones of [0,1,6,2.5,'3',null])await assert.rejects(renderInvoicePdf(withLine({phones})),/invalid_invoice_allowance/,String(phones));
});
