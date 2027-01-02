import { phoneCount } from './bundle-terms';
import { normalizePrintedVoucher, voucherCharacters } from './printed-voucher';

type Bundle = { phones?: number; consumed_bytes: string; byte_limit?: string | null; validity_seconds: number; activated_at: string | null; revoked_at: string | null; start_by: string; returnCode?: string };

/** For a guest whose code other phones may be using, before the way to sign up. An account is opened by signing in, never with a code. */
export const codeEnds = (bought = false) => `${bought ? 'Sign up to keep what you bought here. After that' : 'After you sign up'}, sign in on your other phones too. Your code stops working.`;

/** Not ended, used up or withdrawn. */
export const unfinished = (item: Bundle, now: number) => !item.revoked_at && !(item.byte_limit && BigInt(item.consumed_bytes) >= BigInt(item.byte_limit))
  && (item.activated_at ? Date.parse(item.activated_at) + item.validity_seconds * 1000 > now : Date.parse(item.start_by) > now);

/**
 * The one code to keep: that of the bundle that is used last, because each of a guest's codes brings all of them back.
 * `alone`: the code does it by itself. Next to a bundle without a code, such as one paid by card, it takes a call to PasoFi.
 * `shared`: one of the bundles is for several phones, and this is the code for all of them.
 */
export function returnCodeOf(bundles: Bundle[], now: number): { code: string; alone: boolean; shared: boolean } | null {
  const left = bundles.filter(item => unfinished(item, now));
  const readable = (item: Bundle) => typeof item.returnCode === 'string' && voucherCharacters.test(normalizePrintedVoucher(item.returnCode));
  const code = left.filter(readable).pop()?.returnCode;
  return code ? { code, alone: left.every(readable), shared: left.some(item => (phoneCount(item) ?? 1) > 1) } : null;
}
