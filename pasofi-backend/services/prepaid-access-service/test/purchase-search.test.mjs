import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parsePurchaseSearch} from '../dist/purchase-search.js';

const none={reference:null,invoiceNumber:null,cardLabel:null,cardNumber:null,email:null};
test('a purchase search accepts the numbers people read out, however they type them',()=>{
 for(const typed of ['7K3Q-014','7k3q-014',' 7K3Q 014 ','7K3Q014','7K3Q-14'])assert.deepEqual(parsePurchaseSearch(typed),{...none,cardLabel:'7K3Q',cardNumber:14},typed);
 for(const typed of ['PFI-0000000123','pfi-123','PFI 123','123'])assert.equal(parsePurchaseSearch(typed).invoiceNumber,'PFI-0000000123',typed);
 // Digits alone can be an invoice or a card whose label has no letters.
 assert.deepEqual(parsePurchaseSearch('2345-014'),{...none,invoiceNumber:'PFI-0002345014',cardLabel:'2345',cardNumber:14});
 assert.equal(parsePurchaseSearch('PFI-12345678901').invoiceNumber,'PFI-12345678901');
 const reference='0A11E000-0000-4000-8000-00000000000A';
 assert.deepEqual(parsePurchaseSearch(` ${reference} `),{...none,reference:reference.toLowerCase()});
 assert.deepEqual(parsePurchaseSearch('Buyer.Name@Example.invalid'),{...none,email:'buyer.name@example.invalid'});
});
test('a purchase search refuses text that names no purchase',()=>{
 for(const typed of ['',' ','mini','Test site','PFI-','PFI-0','0','ABCD-EFGH-JKLM-NPQR','7K3Q','7K3Q-0145','buyer@','@example.invalid',"' OR 1=1"])assert.equal(parsePurchaseSearch(typed),null,typed);
});
