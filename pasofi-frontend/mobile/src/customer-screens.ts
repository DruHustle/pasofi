import type MobileCustomer from './MobileCustomer';
// The account, voucher, checkout and connection screens come as one part of their own. Home is on the screen
// before it is read, which an old phone notices; it is ready by the time somebody taps.
// Its styles stay with the app's others: loaded later they would win over mobile.css.
import './policies.css';
import './customer-activity.css';
import './payment-choices.css';
import './ecocash-pay.css';
import './customer-premium.css';
import './customer-voucher.css';
import './code-scanner.css';
import './success-mark.css';
import './customer.css';

export type CustomerScreens = typeof MobileCustomer;
let loaded: CustomerScreens | null = null;
export const loadedCustomerScreens = () => loaded;
export async function loadCustomerScreens(): Promise<CustomerScreens> {
  return loaded ??= (await import('./MobileCustomer')).default;
}
