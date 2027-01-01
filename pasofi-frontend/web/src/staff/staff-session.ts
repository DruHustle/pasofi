import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { confirmFirst, messageFor, type Staff } from '../business';

export const staffSessionEnded = 'pasofi:staff-session-ended';
/** The device has just confirmed who is here, so nothing at the top of the page asks for it any more. */
export const staffConfirmed = 'pasofi:staff-confirmed';
/** Another section is open, and the step that asked for a proof stayed behind. Pressing its button asks again. */
export const staffStepLeft = 'pasofi:staff-step-left';

/** Confirms this workspace still belongs to the same approved staff member before any read or write. */
export async function verifyStaff(staff: Staff) {
  try {
    const current = await api<Staff>('/api/staff/session');
    if (current.staffId !== staff.staffId || current.version !== staff.version || current.role !== staff.role || current.status !== 'approved') throw new ApiError(401, 'staff_changed');
  } catch (error) {
    // The shell offers the sign-in button; a message alone would leave staff stuck.
    if (error instanceof ApiError && error.status === 401) window.dispatchEvent(new Event(staffSessionEnded));
    throw error;
  }
}

/** Whether no earlier try of this request is still without an answer. Read it before the request is saved. */
export const isFirstTry = (owner: string, operation: string) => sessionStorage.getItem(`pamofi.operation:${owner}:${operation}`) === null;
/** The five-minute sign-in check refuses before anything is written, so a first try is certainly not recorded. */
export const stoppedBySignInCheck = (error: unknown, firstTry: boolean) => firstTry && error instanceof ApiError && error.status === 428;
export const signInCheckMessage = `Nothing was sent yet. ${confirmFirst}`;
/** The answer of a form that keeps no saved request, so it has no earlier try to wait for. */
export const failedMessage = (error: unknown, fallback?: string) => stoppedBySignInCheck(error, true) ? signInCheckMessage : messageFor(error, fallback);
/** Whether the top of the staff page asks for a proof right now. */
export const AskedAtTop = createContext(false);
/** A message as it stands now: with nothing at the top to confirm, only the button is left to press. */
export function useSignInText(text: string) {
  return useContext(AskedAtTop) ? text : text.replace(confirmFirst, 'Press the button again.');
}

// Verifying again leaves this page. Keep the open section and any unsaved forms
// for this tab, so staff come back to the task they were doing.
const returnKey = 'pasofi.staff-return', returnLifetime = 20 * 60 * 1000;
type StaffReturn = { staffId: string; tab: string; forms: Record<string, unknown>; expires: number };
let currentTab = '';
const currentForms = new Map<string, () => unknown>();
// Also held in memory: some sections open only after the workspace has loaded.
let returned: StaffReturn | null = null;

export function saveStaffReturn(staffId: string) {
  try {
    const value: StaffReturn = { staffId, tab: currentTab, forms: Object.fromEntries([...currentForms].map(([name, form]) => [name, form()])), expires: Date.now() + returnLifetime };
    sessionStorage.setItem(returnKey, JSON.stringify(value));
  } catch { /* Staff can reopen the section themselves. */ }
}
function forgetStored() { try { sessionStorage.removeItem(returnKey); } catch { /* Nothing was stored. */ } }
export function clearStaffReturn() { forgetStored(); returned = null; }
function readStaffReturn(staffId: string): StaffReturn | null {
  try { returned = JSON.parse(sessionStorage.getItem(returnKey) ?? 'null') as StaffReturn | null ?? returned; } catch { /* Staff can fill in the form again. */ }
  return returned?.staffId === staffId && returned.expires > Date.now() ? returned : null;
}

/** A form as it was before the last verification, read once when its section opens. Each section has its own name. */
export function useReturnedForm<T>(staffId: string, snapshot: () => T, name = 'workspace'): Partial<T> | null {
  const [saved] = useState(() => readStaffReturn(staffId)?.forms?.[name] as Partial<T> | null | undefined);
  useEffect(() => { currentForms.set(name, snapshot); });
  useEffect(() => { if (returned?.forms) delete returned.forms[name]; return () => { currentForms.delete(name); }; }, []);
  return saved && typeof saved === 'object' ? saved : null;
}

/** Whether the browser's Back or Forward led to this page. Opening it or loading it again is a new visit. */
const cameBack = () => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'back_forward';
/**
 * The open section of a staff workspace, kept in browser history so Back returns to the previous section.
 * With `startsAnew` a new visit opens the first section, not the one that was open last time.
 */
export function useStaffTab<T extends string>(staffId: string, tabs: readonly T[], initial: () => T, changed: () => void, startsAnew = false): [T, (tab: T) => void] {
  const known = (value: unknown): value is T => tabs.includes(value as T);
  const [first] = useState<T>(() => {
    const returned = readStaffReturn(staffId)?.tab, kept = startsAnew && history.state?.page !== performance.timeOrigin && !cameBack() ? null : history.state?.staffTab;
    return known(returned) ? returned : known(kept) ? kept : initial();
  });
  const [tab, setTab] = useState<T>(first);
  const onChange = useRef(changed);
  onChange.current = () => { window.dispatchEvent(new Event(staffStepLeft)); changed(); }; currentTab = tab;
  useEffect(() => {
    // The section is open again. Its forms wait in memory for the parts that are still loading.
    forgetStored(); if (returned) returned.tab = '';
    // This place in the history now shows the first section, so Back leads to it from the next one.
    if (known(history.state?.staffTab) && history.state.staffTab !== first) history.replaceState({ staffTab: first, page: performance.timeOrigin }, '');
    const sync = (event: PopStateEvent) => { onChange.current(); setTab(known(event.state?.staffTab) ? event.state.staffTab : first); };
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  function open(next: T) {
    if (next === tab) return;
    history.pushState({ staffTab: next, page: performance.timeOrigin }, '');
    onChange.current(); setTab(next);
  }
  return [tab, open];
}

const moneyRequests: Record<string, string> = { sale: 'a voucher sale', 'cash-shift': 'a cash shift', 'cash-refund': 'a cash refund', 'ecocash-check': 'an EcoCash check',
  allocation: 'a stock request', 'stock-return': 'a stock return' };
/** Money and stock requests from this staff member that the service has not confirmed yet. */
export function unconfirmedRequests(staffId: string) {
  return Object.keys(moneyRequests).filter(operation => {
    try { return sessionStorage.getItem(`pamofi.operation:staff:${staffId}:${operation}`) !== null; } catch { return false; }
  }).map(operation => moneyRequests[operation]);
}
/**
 * Another tab signed out without knowing of a request that is still open in this one. It stays saved
 * under its staff member, who finds it after signing in again, and everything else is dropped.
 */
export function keepOnlyUnconfirmedRequests() {
  try {
    for (const key of Object.keys(sessionStorage)) {
      const operation = /^pamofi\.operation:staff:[^:]+:(.+)$/.exec(key)?.[1];
      if (operation && !Object.hasOwn(moneyRequests, operation)) sessionStorage.removeItem(key);
    }
  } catch { /* Nothing was stored. */ }
}
