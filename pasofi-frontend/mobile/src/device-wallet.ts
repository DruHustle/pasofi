import { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import type { CardWallets, Wallet } from './PaymentChoices';
import { paymentSheet } from './payment-sheet';

/** The wallet this phone can pay with now, or null. The phone is asked first: a wallet without a card in it is never offered. */
export function useDeviceWallet(wallets: CardWallets | undefined): Wallet | null {
  const platform = Capacitor.getPlatform(), setup = wallets?.setup;
  const wallet = platform === 'ios' && wallets?.appleApp === true ? 'apple' : platform === 'android' && wallets?.googleApp === true ? 'google' : null;
  const [ready, setReady] = useState<Wallet | null>(null);
  useEffect(() => {
    if (!wallet || !setup || !Capacitor.isPluginAvailable('PasoFiStripe')) return;
    let current = true;
    paymentSheet.availability(setup).then(answer => { if (current) setReady((wallet === 'apple' ? answer.applePay : answer.googlePay) ? wallet : null); }, () => { /* Card stays the way to pay. */ });
    // A wallet is never taken away again after the customer chose it: the next answer comes before the next offer.
    return () => { current = false; setReady(null); };
  }, [wallet, setup?.publishableKey]);
  return ready === wallet ? wallet : null;
}
