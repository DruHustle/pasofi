import { registerPlugin } from '@capacitor/core';
import type { WalletSetup } from './PaymentChoices';

/** The phone's own payment sheet. Card details stay in it; only an availability or a result comes back. */
export const paymentSheet = registerPlugin<{
  availability: (options: WalletSetup) => Promise<{ applePay: boolean; googlePay: boolean }>;
  present: (options: WalletSetup & { clientSecret: string; merchantDisplayName: string }) => Promise<{ status: 'completed' | 'cancelled' | 'failed' }>;
}>('PasoFiStripe');
