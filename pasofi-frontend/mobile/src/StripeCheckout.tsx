import {useEffect,useRef,useState} from 'react';
import {Capacitor,registerPlugin} from '@capacitor/core';
import type {Wallet} from './PaymentChoices';
import {notePurchase} from './purchase-notes';

export type StripePayment={provider:'stripe';clientSecret:string;publishableKey:string;testMode:boolean;
 merchantCountryCode:string;merchantDisplayName:string;applePayMerchantId:string|null;googlePay:boolean};
export type StripeCheckoutProps={payment:StripePayment;
 // The wallet the customer chose, if any. The payment sheet always takes cards too.
 wallet:Wallet|null;owner:string;amount:string;disabled:boolean;
 // This payment may have gone through, so it is not sent again until that is known.
 undecided:boolean;
 verify:()=>Promise<string>;onBusy:(busy:boolean)=>void;onSubmitted:()=>Promise<void>;
 // The payment may have gone through although its reply was lost.
 onUncertain:()=>void;
 // While this can take the payment, the page offers no second way to continue.
 onReady:(ready:boolean)=>void};
type WalletOptions=Omit<StripePayment,'provider'|'clientSecret'|'merchantDisplayName'>;
const native=registerPlugin<{availability:(options:WalletOptions)=>Promise<{applePay:boolean;googlePay:boolean}>;
 present:(options:Omit<StripePayment,'provider'>)=>Promise<{status:'completed'|'cancelled'|'failed'}>}>('PasoFiStripe');

const uncertain='The payment response could not be confirmed. Check the saved order before trying again.';
export default function StripeCheckout({payment,wallet,owner,amount,disabled,undecided,verify,onBusy,onSubmitted,onUncertain,onReady}:StripeCheckoutProps){
 const opened=useRef(false),mounted=useRef(false),generation=useRef(0),operation=useRef<object|null>(null);
 const [ready,setReady]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const [wallets,setWallets]=useState({applePay:false,googlePay:false});
 useEffect(()=>{
  mounted.current=true;generation.current+=1;let current=true;setReady(false);setMessage('');setWallets({applePay:false,googlePay:false});
  if(!Capacitor.isNativePlatform()||!Capacitor.isPluginAvailable('PasoFiStripe'))setMessage('Secure app payments are available in the installed PasoFi app. Your saved order is unchanged.');
  else{
   const {publishableKey,testMode,merchantCountryCode,applePayMerchantId,googlePay}=payment;
   void native.availability({publishableKey,testMode,merchantCountryCode,applePayMerchantId,googlePay}).then(result=>{
    if(current){setWallets(result);setReady(true);}
   }).catch(()=>{if(current)setMessage('Secure payment options are unavailable. Retry this saved checkout.');});
  }
  return()=>{current=false;mounted.current=false;};
 },[payment.clientSecret,payment.publishableKey,payment.testMode,payment.merchantCountryCode,payment.merchantDisplayName,payment.applePayMerchantId,payment.googlePay,owner]);
 const walletMissing=ready&&wallet!==null&&!(wallet==='apple'?wallets.applePay:wallets.googlePay);
 useEffect(()=>{onReady(ready);return()=>onReady(false);},[ready]);
 // The customer has just chosen to pay. Open the payment sheet once without asking
 // again; nothing is charged until they confirm in the sheet itself. When the wallet
 // they chose cannot open here, they are told first and decide to pay by card.
 useEffect(()=>{if(undecided)opened.current=true;if(!ready||disabled||walletMissing||opened.current)return;opened.current=true;void pay();},[ready,disabled,undecided,walletMissing]);
 async function pay(){
  if(operation.current||busy||disabled||undecided||!ready)return;
  let sent=false;const revision=generation.current,token={};operation.current=token;
  const current=()=>mounted.current&&generation.current===revision;
  const {provider:_,...options}=payment;
  setBusy(true);onBusy(true);setMessage('');
  try{
   const id=await verify();if(!current()||id!==owner)return;
   // The payment sheet talks to Stripe alone, so a sign-in is told here.
   const answered=notePurchase('/api/orders','POST');
   sent=true;const result=await native.present(options).finally(answered);
   if(!current())return;
   if(result.status==='cancelled'){setMessage('Payment cancelled. You can retry the same saved checkout.');return;}
   if(result.status!=='completed'){setMessage(uncertain);onUncertain();return;}
   setMessage('Payment submitted. Checking the verified order status…');await onSubmitted();
  }catch{if(current()){setMessage(uncertain);if(sent)onUncertain();}}
  finally{if(operation.current===token){operation.current=null;if(mounted.current)setBusy(false);onBusy(false);}}
 }
 return <section className="form-grid stripe-checkout" aria-label="Secure app payment">
  <h4>Pay securely</h4>
  {payment.testMode&&<p role="status">Stripe test payment · no real money is collected.</p>}
  {ready&&(wallets.applePay||wallets.googlePay)&&<p>{[wallets.applePay&&'Apple Pay',wallets.googlePay&&'Google Pay','card'].filter(Boolean).join(' or ')}</p>}
  {walletMissing&&<p role="status">{wallet==='apple'?'Apple Pay':'Google Pay'} is not ready on this device. You can pay by card here.</p>}
  <button className="primary" disabled={busy||disabled||undecided||!ready} onClick={pay}>{busy?'Confirming payment…':`Pay ${amount}`}</button>
  {message&&<p role="status">{message}</p>}
 </section>;
}
