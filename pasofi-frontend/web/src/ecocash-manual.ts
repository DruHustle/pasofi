// EcoCash Send Money: the customer pays our wallet and types the approval code.
// The server compares nothing here; staff check the code in the wallet's history.
export type EcoCashManualPayment = {
  state: 'awaiting_code' | 'to_check' | 'not_found' | 'confirmed' | 'cancelled' | 'reversed';
  amountMinor: number; currency: string; number: string; name: string; open: boolean;
  hours: { from: string; to: string } | null; code: string | null;
  reason: 'code_not_found' | 'wrong_amount' | 'code_used' | null; submittedAt: string | null; submissionsLeft: number;
};
const states = ['awaiting_code', 'to_check', 'not_found', 'confirmed', 'cancelled', 'reversed'];
/** Money is only ever requested from a complete, well-formed answer. */
export function validEcoCashManual(value: unknown): value is EcoCashManualPayment {
  if (!value || typeof value !== 'object') return false;
  const payment = value as EcoCashManualPayment;
  return states.includes(payment.state) && Number.isSafeInteger(payment.amountMinor) && payment.amountMinor > 0 && payment.currency === 'USD'
    && /^07[0-9]{8}$/.test(payment.number) && typeof payment.name === 'string' && payment.name.trim().length > 1 && typeof payment.open === 'boolean'
    && (payment.code === null || typeof payment.code === 'string') && Number.isSafeInteger(payment.submissionsLeft)
    && (payment.hours === null || (typeof payment.hours === 'object' && [payment.hours.from, payment.hours.to].every(time => /^[0-2][0-9]:[0-5][0-9]$/.test(time))));
}
/** 0771234567 reads more easily as 077 123 4567. */
export const spacedNumber = (number: string) => `${number.slice(0, 3)} ${number.slice(3, 6)} ${number.slice(6)}`;
/**
 * Finds the approval code in a pasted EcoCash message, so the message itself,
 * with its names and wallet balance, never leaves this phone.
 */
export function findApprovalCode(text: string) {
  const found = /(?:^|[^A-Z0-9])([A-Z]{2}[0-9]{6})[.\s]*([0-9]{4})[.\s]*([A-Z][0-9]{4,8})(?![A-Z0-9])/i.exec(text);
  return found ? `${found[1]}.${found[2]}.${found[3]}`.toUpperCase() : null;
}
/** What to send for the text in the field, or null when it cannot be a code. */
export function approvalCodeToSend(text: string) {
  const found = findApprovalCode(text);
  if (found) return found;
  // Words around a code are a message, and a message is never sent.
  const parts = text.trim().toUpperCase().split(/\s+/), typed = parts.join('');
  return parts.length <= 4 && parts.every(part => /[0-9]/.test(part)) && /^[A-Z0-9][A-Z0-9.-]{6,38}[A-Z0-9]$/.test(typed) && /[A-Z]/.test(typed) && (typed.match(/[0-9]/g)?.length ?? 0) >= 4 ? typed : null;
}
const waitingStates = ['awaiting_code', 'to_check', 'not_found'];
/**
 * An EcoCash order this customer still has to finish, newest first. Leaving the
 * page to pay can close it. An order nobody paid is offered again for a day only.
 */
export function pendingEcoCashOrder<T extends { created_at?: string; ecocash_manual_state?: string }>(orders: T[], now: number): T | null {
  return orders.find(order => waitingStates.includes(order.ecocash_manual_state ?? '')
    && (order.ecocash_manual_state !== 'awaiting_code' || now - Date.parse(order.created_at ?? '') < 86_400_000)) ?? null;
}
export function pendingEcoCashText(state: string | undefined) {
  return state === 'to_check' || state === 'confirmed' ? { title: 'We are checking your EcoCash payment', detail: 'See its status.' }
    : state === 'not_found' ? { title: 'We could not find your EcoCash payment', detail: 'Check your approval code.' }
    : { title: 'Paid with EcoCash?', detail: 'Enter your approval code to get your bundle.' };
}

// The server lists Send Money apart from the other methods, so an app that
// cannot show the number and take the code never offers it.
export function withEcoCashManual<M extends { code: string }, T extends { methods: M[]; manualMethods?: M[] }>(answer: T): T {
  const known = Array.isArray(answer?.manualMethods) ? answer.manualMethods.filter(item => item?.code === 'ECOCASH_MANUAL') : [];
  return known.length && Array.isArray(answer.methods) ? { ...answer, methods: [...answer.methods, ...known] } : answer;
}
