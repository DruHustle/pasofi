import { Capacitor } from '@capacitor/core';
import type { CardWallets, Wallet } from './PaymentChoices';

/** The wallet this phone's app can pay with, or null. Only offered where PasoFi is set up to take it. */
export function deviceWallet(wallets: CardWallets | undefined): Wallet | null {
  const platform = Capacitor.getPlatform();
  return platform === 'ios' && wallets?.appleApp === true ? 'apple' : platform === 'android' && wallets?.googleApp === true ? 'google' : null;
}
