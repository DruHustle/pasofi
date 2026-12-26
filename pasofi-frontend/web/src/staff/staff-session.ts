import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { Staff } from '../business';

export const staffSessionEnded = 'pasofi:staff-session-ended';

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

// Verifying again leaves this page. Keep the open section and any unsaved form
// for this tab, so staff come back to the task they were doing.
const returnKey = 'pasofi.staff-return', returnLifetime = 20 * 60 * 1000;
type StaffReturn = { staffId: string; tab: string; form: unknown; expires: number };
let currentTab = '', currentForm: (() => unknown) | null = null;

export function saveStaffReturn(staffId: string) {
  try {
    const value: StaffReturn = { staffId, tab: currentTab, form: currentForm?.() ?? null, expires: Date.now() + returnLifetime };
    sessionStorage.setItem(returnKey, JSON.stringify(value));
  } catch { /* Staff can reopen the section themselves. */ }
}
export function clearStaffReturn() { try { sessionStorage.removeItem(returnKey); } catch { /* Nothing was stored. */ } }
function readStaffReturn(staffId: string): StaffReturn | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(returnKey) ?? 'null') as StaffReturn | null;
    return value?.staffId === staffId && value.expires > Date.now() ? value : null;
  } catch { return null; }
}

/** The form saved before the last verification, read once when a workspace opens. */
export function useReturnedForm<T>(staffId: string, snapshot: () => T): Partial<T> | null {
  const [saved] = useState(() => readStaffReturn(staffId)?.form as Partial<T> | null | undefined);
  currentForm = snapshot;
  useEffect(() => () => { currentForm = null; }, []);
  return saved && typeof saved === 'object' ? saved : null;
}

/** The open section of a staff workspace, kept in browser history so Back returns to the previous section. */
export function useStaffTab<T extends string>(staffId: string, tabs: readonly T[], initial: () => T, changed: () => void): [T, (tab: T) => void] {
  const known = (value: unknown): value is T => tabs.includes(value as T);
  const [first] = useState<T>(() => {
    const returned = readStaffReturn(staffId)?.tab;
    return known(returned) ? returned : known(history.state?.staffTab) ? history.state.staffTab : initial();
  });
  const [tab, setTab] = useState<T>(first);
  const onChange = useRef(changed);
  onChange.current = changed; currentTab = tab;
  useEffect(() => {
    clearStaffReturn();
    const sync = (event: PopStateEvent) => { onChange.current(); setTab(known(event.state?.staffTab) ? event.state.staffTab : first); };
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  function open(next: T) {
    if (next === tab) return;
    history.pushState({ staffTab: next }, '');
    onChange.current(); setTab(next);
  }
  return [tab, open];
}

const moneyRequests: Record<string, string> = { sale: 'a voucher sale', 'cash-shift': 'a cash shift', 'cash-refund': 'a cash refund', 'ecocash-check': 'an EcoCash check' };
/** Money requests from this staff member that the service has not confirmed yet. */
export function unconfirmedRequests(staffId: string) {
  return Object.keys(moneyRequests).filter(operation => {
    try { return sessionStorage.getItem(`pamofi.operation:staff:${staffId}:${operation}`) !== null; } catch { return false; }
  }).map(operation => moneyRequests[operation]);
}
