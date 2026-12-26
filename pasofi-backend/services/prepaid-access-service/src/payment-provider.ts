// Pesepay remains a historical ledger identity, not a selectable checkout.
// EcoCash joins this settlement interface switched off; its adapter fulfils only
// on provider-reported terms matching the order (see ecocash-checkout.ts).
// ecocash_manual is EcoCash Send Money confirmed by staff (see ecocash-manual.ts).
export type PaymentProvider='mock'|'pesepay'|'stripe'|'stripe_test'|'ecocash'|'ecocash_test'|'ecocash_manual'|'ecocash_manual_test';
export const SETTLEMENT_PROVIDERS:readonly PaymentProvider[]=['mock','pesepay','stripe','stripe_test','ecocash','ecocash_test','ecocash_manual','ecocash_manual_test'];
export const SIMULATED_PROVIDERS:readonly PaymentProvider[]=['mock','stripe_test','ecocash_test','ecocash_manual_test'];
export type MethodEligibility={method:unknown;merchantEnabledCodes:Set<string>;siteQualifiedCodes:Set<string>};
export type PaymentInput={attemptId:string;orderId:string;customerId:string;siteId:string;amountMinor:number;currency:string;methodCode:string;eligibility:MethodEligibility};
export type PaymentTerms={referenceNumber:string;amountMinor:number;currency:string;attemptId?:string;orderId?:string;customerId?:string;siteId?:string;methodCode?:string;verifyPriorReversal?:boolean};
export type PaymentIdentity=Omit<PaymentTerms,'referenceNumber'>&{attemptId:string};
export type VerifiedStatus={state:'verified_success'|'pending'|'failed'|'reversed'|'unknown';providerStatus:string|null;refundedMinor?:number};
export type InitiationResult={state:'initiated';referenceNumber:string;redirectUrl:string}|{state:'unknown';referenceNumber?:string}
 |{state:'failed';referenceNumber?:never;failure?:{code:'amount_too_small';providerRequestId:string}}
 // The creation request was never sent, so no payment can exist.
 |{state:'not_created';referenceNumber?:never};
export interface PaymentAdapter {
 readonly provider:PaymentProvider;
 // Only providers with an independently documented idempotency retention may
 // opt in. The persisted attempt ID, never a browser-supplied key, is replayed.
 readonly initiationReplaySeconds?:number;
 initiate(input:PaymentInput):Promise<InitiationResult>;
 check(terms:PaymentTerms):Promise<VerifiedStatus>;
 // Looks for the payment an ambiguous initiation may have created. Returns its
 // reference, or null only when the provider's complete listing for the period
 // proves there is none. Anything less must throw.
 findInitiated?(identity:PaymentIdentity,from:Date,to:Date):Promise<string|null>;
 // Cancels an intent that never received money. Returns 'in_progress' whenever
 // the provider cannot prove that; the caller must then keep the order open.
 // Automatic (non-customer) closures pass includeRequiresAction:false so a
 // customer who is part-way through authentication is never cut off.
 cancelUnpaid?(terms:PaymentTerms,options?:UnpaidCancelOptions):Promise<'canceled'|'in_progress'>;
 // Periodic housekeeping that only this provider needs.
 maintain?():Promise<void>;
}
export type UnpaidCancelOptions={includeRequiresAction?:boolean};
export function parseMinorUnits(value:unknown):number|null {
 if(typeof value!=='number'&&typeof value!=='string')return null;
 const str=String(value);if(!/^\d{1,9}(?:\.\d{1,2})?$/.test(str))return null;
 const [whole,frac='']=str.split('.'),result=Number(whole)*100+Number(frac.padEnd(2,'0'));
 return Number.isSafeInteger(result)?result:null;
}
export function eligibleMethod(method:unknown,currency:string,amountMinor:number,enabledCodes:Set<string>,qualifiedCodes:Set<string>):boolean {
 if(!method||typeof method!=='object'||Array.isArray(method))return false;
 const m=method as Record<string,unknown>,low=parseMinorUnits(m.minimumAmount),high=parseMinorUnits(m.maximumAmount);
 return m.active===true&&typeof m.code==='string'&&enabledCodes.has(m.code)&&qualifiedCodes.has(m.code)&&Array.isArray(m.currencies)&&m.currencies.includes(currency)&&low!==null&&high!==null&&amountMinor>=low&&amountMinor<=high;
}
