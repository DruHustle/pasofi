import type { AllowanceTerms, CamelAllowanceTerms } from '../allowance-contract.ts';
import { bundleTerms } from '../bundle-terms.ts';

/** How many phones may use a bundle at once. A service without the number sends nothing, and then no page says anything about it. */
export type PhoneTerms = { phones?: number };
/** The most phones one bundle can have. */
export const mostPhones = 5;
/** The number where it is more than one, otherwise 0: one phone is the rule and needs no words. */
export const severalPhones = ({ phones }: PhoneTerms) => typeof phones === 'number' && Number.isInteger(phones) && phones > 1 && phones <= mostPhones ? phones : 0;
/** "3 phones at once", or nothing for one phone. */
export const phonesAtOnce = (terms: PhoneTerms) => severalPhones(terms) ? `${terms.phones} phones at once` : '';
/** What a bundle is, as staff read it and as it is printed: "10 GB · 7 days · 3 phones at once". */
export const termsWithPhones = (terms: (AllowanceTerms | CamelAllowanceTerms) & PhoneTerms, validitySeconds: number) =>
  [bundleTerms(terms, validitySeconds), phonesAtOnce(terms)].filter(Boolean).join(' · ');
/** How a bundle for several phones is used: a line for paper and messages. */
export const sameCodeOnEachPhone = (terms: PhoneTerms) => severalPhones(terms) ? 'Enter the same code on each phone.' : '';
