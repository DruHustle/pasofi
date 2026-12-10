// Plain-language bundle wording, shared by every customer screen. Kept free of
// browser and API imports so unit tests can load it directly.
import { allowanceDataLabel, type AllowanceTerms, type CamelAllowanceTerms } from './allowance-contract.ts';

/** Bundle validity in words: "1 day", "3 days", "12 hours" — never fractional raw days. */
export function bundleDuration(seconds: number) {
  const unit = seconds >= 86400 ? 'day' : seconds >= 3600 ? 'hour' : 'minute';
  const amount = seconds / (unit === 'day' ? 86400 : unit === 'hour' ? 3600 : 60);
  return `${Number(amount.toFixed(2))} ${unit}${amount === 1 ? '' : 's'}`;
}

/** How customers recognise a bundle everywhere: its data and validity, such as
 *  "5 GB · 7 days" or "Unlimited data · 1 day". Internal bundle IDs stay out of customer text. */
export function bundleTerms(terms: AllowanceTerms | CamelAllowanceTerms, validitySeconds: number) {
  return `${allowanceDataLabel(terms)} · ${bundleDuration(validitySeconds)}`;
}
