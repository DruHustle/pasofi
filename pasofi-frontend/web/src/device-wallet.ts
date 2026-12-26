import type { CardWallets, Wallet } from './PaymentChoices';

/** The wallet this browser can pay with here, or null. Only offered where PasoFi is set up to take it. */
export function deviceWallet(wallets: CardWallets | undefined): Wallet | null {
  if (wallets?.web !== true) return null;
  try {
    const apple = (window as { ApplePaySession?: { canMakePayments(): boolean } }).ApplePaySession;
    if (apple) return apple.canMakePayments() ? 'apple' : null;
  } catch { return null; }
  // Google Pay needs a real browser: apps' built-in web views ("; wv") cannot open it.
  return /Android/.test(navigator.userAgent) && !/; wv\)/.test(navigator.userAgent) && 'PaymentRequest' in window ? 'google' : null;
}
