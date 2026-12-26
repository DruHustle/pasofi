import {useEffect,useRef,useState} from 'react';
import {loadStripe} from '@stripe/stripe-js/pure';
import type {Stripe,StripeElements,StripeExpressCheckoutElement,StripeExpressCheckoutElementConfirmEvent,StripePaymentElement} from '@stripe/stripe-js';
import {savedCheckoutFormMessage,stripeFormReachable} from './stripe-reachability';
import type {Wallet} from './PaymentChoices';
import {notePurchase} from './purchase-notes';

export type StripePayment={provider:'stripe';clientSecret:string;publishableKey:string;testMode:boolean;
 merchantCountryCode:string;merchantDisplayName:string;applePayMerchantId:string|null;googlePay:boolean};
export type StripeCheckoutProps={payment:StripePayment;
 // The wallet the customer chose, if any. The card form stays as the other way.
 wallet:Wallet|null;owner:string;amount:string;disabled:boolean;
 verify:()=>Promise<string>;onBusy:(busy:boolean)=>void;onSubmitted:()=>Promise<void>;
 // The payment may have gone through although its reply was lost.
 onUncertain:()=>void;
 // While this can take the payment, the page offers no second way to continue.
 onReady:(ready:boolean)=>void};

const uncertain='The payment response could not be confirmed. Check the saved order before trying again.';
export default function StripeCheckout({payment,wallet:chosen,owner,amount,disabled,verify,onBusy,onSubmitted,onUncertain,onReady}:StripeCheckoutProps){
 const host=useRef<HTMLDivElement>(null),walletHost=useRef<HTMLDivElement>(null);
 const mounted=useRef(false),generation=useRef(0),operation=useRef<object|null>(null);
 const stripe=useRef<Stripe|null>(null),elements=useRef<StripeElements|null>(null);
 const [ready,setReady]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const [walletsAvailable,setWalletsAvailable]=useState(false),[walletMissing,setWalletMissing]=useState(false);
 const confirmWallet=useRef<(event:StripeExpressCheckoutElementConfirmEvent)=>void>(()=>{});
 confirmWallet.current=event=>{void pay(event);};
 useEffect(()=>{
  mounted.current=true;generation.current+=1;let current=true,element:StripePaymentElement|undefined,wallets:StripeExpressCheckoutElement|undefined;
  setReady(false);setMessage('');setWalletsAvailable(false);setWalletMissing(false);
  // The bounded check stops a blocked host from leaving the form loading forever.
  void stripeFormReachable().then(loaded=>{
   if(!loaded)throw Error('stripe_unavailable');
   return loadStripe(payment.publishableKey);
  }).then(client=>{
   if(!current||!host.current)return;
   if(!client)throw Error('stripe_unavailable');
   stripe.current=client;
   elements.current=client.elements({clientSecret:payment.clientSecret,appearance:{theme:'stripe',variables:{colorPrimary:'#146e60'}}});
   element=elements.current.create('payment',{layout:'tabs',wallets:{applePay:'never',googlePay:'never',link:'never'}});
   element.on('ready',()=>{if(current)setReady(true);});
   element.on('loaderror',()=>{if(current)setMessage(savedCheckoutFormMessage('The secure payment form could not load. Retry this saved checkout.'));});
   element.mount(host.current);
   if(walletHost.current){
    wallets=elements.current.create('expressCheckout',{paymentMethods:{applePay:'auto',googlePay:'auto',link:'never',paypal:'never',amazonPay:'never',klarna:'never'}});
    wallets.on('ready',event=>{
     const offered=event.availablePaymentMethods;
     if(current){setWalletsAvailable(!!(offered?.applePay||offered?.googlePay));setWalletMissing(!!chosen&&!(chosen==='apple'?offered?.applePay:offered?.googlePay));}
    });
    wallets.on('loaderror',()=>{if(current){setWalletsAvailable(false);setWalletMissing(!!chosen);}});
    wallets.on('confirm',event=>confirmWallet.current(event));
    wallets.mount(walletHost.current);
   }
  }).catch(()=>{if(current)setMessage(savedCheckoutFormMessage('The secure payment form is unavailable. Retry this saved checkout.'));});
  return()=>{current=false;mounted.current=false;wallets?.destroy();element?.destroy();elements.current=null;stripe.current=null;};
 },[payment.clientSecret,payment.publishableKey,owner]);
 useEffect(()=>{onReady(ready);return()=>onReady(false);},[ready]);
 async function pay(wallet?:StripeExpressCheckoutElementConfirmEvent){
  if(operation.current||busy||disabled||(!wallet&&!ready)||!stripe.current||!elements.current){wallet?.paymentFailed({reason:'fail'});return;}
  let sent=false;const revision=generation.current,client=stripe.current,form=elements.current,token={};operation.current=token;
  const current=()=>mounted.current&&generation.current===revision;
  setBusy(true);onBusy(true);setMessage('');
  try{
   const id=await verify();
   if(!current()||id!==owner){wallet?.paymentFailed({reason:'fail'});return;}
   if(wallet){
    const submission=await form.submit();
    if(submission.error||!current()){
     wallet.paymentFailed({reason:'fail'});
     if(current())setMessage(submission.error?.message??'The wallet payment could not be completed.');
     return;
    }
   }
   // Stripe owns card collection, wallet authorization and 3DS.
   // Client completion never grants access; read the authoritative order next.
   // The form talks to Stripe alone, so a sign-in in another tab is told here.
   notePurchase('/api/orders','POST');
   sent=true;const result=await client.confirmPayment({elements:form,redirect:'if_required'}).finally(()=>notePurchase('/api/orders','POST','unknown'));
   if(!current())return;
   if(result.error){
    wallet?.paymentFailed({reason:'fail'});
    if(result.error.type==='card_error'||result.error.type==='validation_error'){setMessage(result.error.message??'The payment was not completed. Please check the secure form.');return;}
    setMessage(uncertain);onUncertain();return;
   }
   setMessage('Payment submitted. Checking the verified order status…');
   await onSubmitted();
  }catch{wallet?.paymentFailed({reason:'fail'});if(current()){setMessage(uncertain);if(sent)onUncertain();}}
  finally{if(operation.current===token){operation.current=null;if(mounted.current)setBusy(false);onBusy(false);}}
 }
 return <form className="form-grid stripe-checkout" onSubmit={event=>{event.preventDefault();void pay();}} aria-label="Secure payment">
  {payment.testMode&&<p role="status">Stripe test payment · no real money is collected.</p>}
  <div ref={walletHost} aria-label="Digital wallets" style={walletsAvailable?undefined:{visibility:'hidden',height:0,overflow:'hidden'}} inert={!walletsAvailable||busy||disabled}/>
  {walletMissing&&<p role="status">{chosen==='apple'?'Apple Pay':'Google Pay'} is not ready on this device. You can pay by card here.</p>}
  <h4>{walletsAvailable?'Or pay by card':'Pay by card'}</h4>
  <div ref={host}/>{!ready&&!message&&<p role="status">Loading secure payment form…</p>}
  <button className="primary" disabled={busy||disabled||!ready}>{busy?'Confirming payment…':`Pay ${amount}`}</button>
  {message&&<p role="status">{message}</p>}
 </form>;
}
