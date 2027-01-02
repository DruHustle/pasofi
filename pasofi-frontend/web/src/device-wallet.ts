import { useEffect, useState } from 'react';
import { loadStripe } from '@stripe/stripe-js/pure';
import type { CardWallets, Wallet, WalletSetup } from './PaymentChoices';
import { stripeFormReachable } from './stripe-reachability';

/** The wallet this browser could open here, or null. Whether a card is in it only the wallet itself knows. */
function browserWallet(wallets: CardWallets | undefined): Wallet | null {
  if (wallets?.web !== true) return null;
  try {
    const apple = (window as { ApplePaySession?: { canMakePayments(): boolean } }).ApplePaySession;
    if (apple) return apple.canMakePayments() ? 'apple' : null;
  } catch { return null; }
  // Google Pay needs a real browser: apps' built-in web views ("; wv") cannot open it.
  return /Android/.test(navigator.userAgent) && !/; wv\)/.test(navigator.userAgent) && 'PaymentRequest' in window ? 'google' : null;
}

const answerWithinMs = 15_000;
// One answer serves the whole visit. A check that failed is not remembered, so the next checkout asks again.
const answers = new Map<Wallet, Promise<boolean>>();
function canPay(wallet: Wallet, setup: WalletSetup): Promise<boolean> {
  const known = answers.get(wallet);
  if (known) return known;
  const answer = ask(wallet, setup);
  answers.set(wallet, answer);
  answer.catch(() => answers.delete(wallet));
  return answer;
}
// The same Stripe element that shows the wallet's button on the payment form is asked here, out of sight.
async function ask(wallet: Wallet, setup: WalletSetup): Promise<boolean> {
  const client = await stripeFormReachable() ? await loadStripe(setup.publishableKey) : null;
  if (!client) throw Error('stripe_unavailable');
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;top:0;left:0;width:280px;height:0;overflow:hidden;visibility:hidden';
  host.inert = true;
  document.body.append(host);
  const element = client.elements({ mode: 'payment', amount: 100, currency: 'usd' })
    .create('expressCheckout', { paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'never', paypal: 'never', amazonPay: 'never', klarna: 'never' } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<boolean>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('no_answer')), answerWithinMs);
      element.on('ready', ({ availablePaymentMethods: ready }) => resolve(!!(wallet === 'apple' ? ready?.applePay : ready?.googlePay)));
      element.on('loaderror', () => reject(Error('no_answer')));
      element.mount(host);
    });
  } finally { clearTimeout(timer); element.destroy(); host.remove(); }
}

/** The wallet this browser can pay with here, or null. One without a card in it is never offered. */
export function useDeviceWallet(wallets: CardWallets | undefined): Wallet | null {
  const wallet = browserWallet(wallets), setup = wallets?.setup;
  const [ready, setReady] = useState<Wallet | null>(null);
  useEffect(() => {
    if (!wallet || !setup) return;
    let current = true;
    canPay(wallet, setup).then(yes => { if (current) setReady(yes ? wallet : null); }, () => { /* Card stays the way to pay. */ });
    return () => { current = false; };
  }, [wallet, setup?.publishableKey]);
  return ready === wallet ? wallet : null;
}
