import { hotspotPortal } from './api';

// Card checkout runs in Stripe's hosted form, loaded from js.stripe.com. On the
// hotspot portal that host sits outside the walled garden once the free welcome
// time ends, so check the form can load before an order exists. A script that
// loads here sets window.Stripe, which @stripe/stripe-js reuses instead of
// loading its own copy, so a successful check costs nothing extra.
// Keep this URL in step with @stripe/stripe-js (STRIPE_JS_URL in dist/pure.mjs);
// tests/launch-gaps.spec.ts fails when they differ.
export const stripeScriptUrl = 'https://js.stripe.com/endive/stripe.js';
// Long enough for a slow phone connection. A failure is never remembered, so the
// next tap tries again instead of repeating an answer that may be out of date.
const checkTimeoutMs = 8_000, marker = 'data-pasofi-stripe-check';
let pending: Promise<boolean> | null = null, prepared = false;

const stripeLoaded = () => typeof (window as { Stripe?: unknown }).Stripe === 'function';

/** Resolves true once Stripe.js has loaded, false if it cannot load within a few seconds. */
export function stripeFormReachable(): Promise<boolean> {
  if (stripeLoaded()) return Promise.resolve(true);
  if (pending) return pending;
  pending = check().finally(() => { pending = null; });
  return pending;
}

/** Downloads Stripe.js early once card payment is selected. It does not run until the customer continues. */
export function prepareStripeForm() {
  if (prepared || stripeLoaded()) return;
  prepared = true;
  const link = document.createElement('link');
  link.rel = 'preload'; link.as = 'script'; link.href = stripeScriptUrl;
  link.addEventListener('error', () => { link.remove(); prepared = false; }, { once: true });
  document.head.append(link);
}

function check() {
  return new Promise<boolean>(resolve => {
    let script = document.querySelector<HTMLScriptElement>(`script[${marker}]`);
    if (!script) {
      const added = document.createElement('script');
      added.src = stripeScriptUrl;
      added.setAttribute(marker, '');
      // Only a loading or loaded script stays in the page. A failed one is
      // removed so a later check, or the Stripe loader itself, starts afresh.
      added.addEventListener('error', () => added.remove(), { once: true });
      added.addEventListener('load', () => { if (!stripeLoaded()) added.remove(); }, { once: true });
      (document.head ?? document.body).append(added);
      script = added;
    }
    const target = script;
    const finish = (loaded: boolean) => {
      clearTimeout(timer);
      target.removeEventListener('load', loadedOrNot);
      target.removeEventListener('error', failed);
      resolve(loaded);
    };
    const loadedOrNot = () => finish(stripeLoaded());
    const failed = () => finish(false);
    // A blocked host can hang instead of failing. The script keeps loading in
    // the background, and a later check succeeds at once if it arrives.
    const timer = setTimeout(() => finish(stripeLoaded()), checkTimeoutMs);
    target.addEventListener('load', loadedOrNot);
    target.addEventListener('error', failed);
  });
}

const cardNeedsInternet = 'Card payment needs internet access. Pay during your free welcome time, switch to mobile data, or buy a voucher from a PasoFi agent.';

/** Shown instead of starting a card checkout whose payment form cannot load. */
export function cardFormUnavailableMessage(savedCheckout: boolean) {
  const reason = hotspotPortal ? cardNeedsInternet
    : 'The secure card form couldn’t load. Check your internet connection and try again, or buy a voucher from a PasoFi agent.';
  return `${reason} ${savedCheckout ? 'Your saved checkout is unchanged.' : 'No order was created and nothing was charged.'}`;
}

/** Shown when a saved checkout's payment form cannot load. */
export function savedCheckoutFormMessage(fallback: string) {
  return hotspotPortal ? `${cardNeedsInternet} Your saved checkout is unchanged and nothing was charged.` : fallback;
}
