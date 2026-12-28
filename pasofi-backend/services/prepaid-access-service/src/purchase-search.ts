import type {Pool} from 'pg';
import {loadDeliveryKeys} from './delivery-crypto.js';
import {decryptDelivery,normalizeInvoiceDelivery} from './invoices.js';

// What staff can type to find a purchase: the reference of its sale, order or
// invoice, the invoice number, the number printed on a voucher card or the
// email address that received the invoice.
export type PurchaseSearch={reference:string|null;invoiceNumber:string|null;cardLabel:string|null;cardNumber:number|null;email:string|null};
// A search can hold a buyer's address, so it travels in the request body and
// never in a web address, which hosts and proxies write to their logs.
export const purchaseSearchBody={type:'object',required:['search'],additionalProperties:false,properties:{search:{type:'string',minLength:1,maxLength:254},limit:{type:'integer',minimum:1,maximum:100,default:25},offset:{type:'integer',minimum:0,maximum:1000000,default:0}}} as const;
export type PurchaseSearchBody={search:string;limit:number;offset:number};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Addresses are stored encrypted, so only the newest invoices can be compared.
const emailSearchLimit=5000;

export function parsePurchaseSearch(value:string):PurchaseSearch|null{
 const text=value.trim(),none={reference:null,invoiceNumber:null,cardLabel:null,cardNumber:null,email:null};
 if(uuid.test(text))return {...none,reference:text.toLowerCase()};
 if(text.includes('@')){
  try{const address=normalizeInvoiceDelivery({channel:'email',recipient:text});return address.channel==='email'?{...none,email:address.recipient.toLowerCase()}:null;}
  catch{return null;}
 }
 // People copy numbers without the prefix, the dash or the leading zeros. A
 // plain number can be an invoice or a card, so it looks for both.
 const compact=text.toUpperCase().replace(/[-\s]/g,''),invoice=/^(?:PFI)?0*([1-9][0-9]{0,18})$/.exec(compact),card=/^([A-HJ-NP-Z2-9]{4})([0-9]{1,3})$/.exec(compact);
 if(!invoice&&!card)return null;
 return {...none,invoiceNumber:invoice?`PFI-${invoice[1]!.padStart(10,'0')}`:null,cardLabel:card?card[1]!:null,cardNumber:card?Number(card[2]):null};
}

// Resolves a search to records only. The calling list still applies its own
// role and site limits, so a match outside them stays invisible.
export async function findPurchases(pool:Pool,search:PurchaseSearch){
 const {rows}=await pool.query<{invoice_id:string|null;sale_id:string|null}>(`
  SELECT id AS invoice_id,sale_id FROM paid_invoices WHERE id=$1 OR sale_id=$1 OR order_id=$1 OR number=$2
  UNION SELECT i.id,c.sale_id FROM voucher_cards c JOIN voucher_card_batches b ON b.id=c.batch_id LEFT JOIN paid_invoices i ON i.sale_id=c.sale_id
   WHERE b.label=$3 AND c.number=$4 AND c.sale_id IS NOT NULL`,[search.reference,search.invoiceNumber,search.cardLabel,search.cardNumber]);
 let incomplete=false;
 if(search.email){
  const keys=loadDeliveryKeys();if(!keys)throw Error('delivery_key_unavailable');
  const sent=(await pool.query(`SELECT d.*,i.sale_id FROM invoice_deliveries d JOIN paid_invoices i ON i.id=d.invoice_id
   WHERE d.channel='email' ORDER BY i.issued_at DESC,i.id DESC LIMIT $1`,[emailSearchLimit+1])).rows;
  incomplete=sent.length>emailSearchLimit;
  for(const row of sent.slice(0,emailSearchLimit)){
   try{const delivery=decryptDelivery(row,keys,`invoice:${row.invoice_id}`);if(delivery.channel==='email'&&delivery.recipient.toLowerCase()===search.email)rows.push(row);}
   catch{incomplete=true;}
  }
 }
 const ids=(values:(string|null)[])=>[...new Set(values.filter((value):value is string=>!!value))];
 // A sale without an invoice is still found by its own reference.
 return {saleIds:ids([search.reference,...rows.map(row=>row.sale_id)]),invoiceIds:ids(rows.map(row=>row.invoice_id)),incomplete};
}
