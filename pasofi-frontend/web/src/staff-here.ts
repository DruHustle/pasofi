import { useSyncExternalStore } from 'react';
import { api, ApiError, hotspotPortal } from './api';
import { onStaffSessionChange, type Staff } from './business';

// Leaving the staff workspace does not sign anyone out. This browser remembers
// that PasoFi staff use it, so every other page shows who is signed in and leads
// back to the workspace, until they sign out. Only a flag is stored: the name is
// read from the staff session and kept in memory. Never used for authorization.
const key = 'pasofi.staffHere';
export const roleNames = { admin: 'Administrator', agent: 'Agent', support: 'Support' } as const;
export type StaffHere = { state: 'signed-in'; name: string; role: Staff['role'] } | { state: 'unchecked' | 'ended' };
function noted() { try { return !hotspotPortal && localStorage.getItem(key) === '1'; } catch { return false; } }

let current: StaffHere | null = noted() ? { state: 'unchecked' } : null, revision = 0;
const listeners = new Set<() => void>();
function change(value: StaffHere | null) { ++revision; current = value; listeners.forEach(listener => listener()); }

/** An approved staff member is signed in here. */
export function noteStaff(staff: Staff) {
  if (hotspotPortal) return;
  try { localStorage.setItem(key, '1'); } catch { /* The way back is shown until this page closes. */ }
  change({ state: 'signed-in', name: staff.displayName, role: staff.role });
}
/** They signed out, or said that nobody here is staff. */
export function forgetStaff() {
  try { localStorage.removeItem(key); } catch { /* Nothing was stored. */ }
  if (current) change(null);
}
/** Their sign-in ran out, or their access was taken away: the service answers both alike. The way back stays, so they can sign in again, and can be hidden. */
export function staffSignInEnded() { if (current && current.state !== 'ended') change({ state: 'ended' }); }

/** A sign-out got no answer: whoever is signed in is read again. */
export function staffUnsure() { if (current?.state === 'signed-in') change({ state: 'unchecked' }); }

/** Reads who is signed in, once per page load and only where staff signed in before. */
export async function checkStaffHere() {
  if (current?.state !== 'unchecked') return;
  const asked = revision;
  try {
    const staff = await api<Staff>('/api/staff/session');
    if (asked !== revision) return;
    if (staff.status === 'approved' && staff.role) noteStaff(staff); else forgetStaff();
  } catch (error) {
    if (asked === revision && error instanceof ApiError && error.status === 401) staffSignInEnded();
  }
}

// Another tab signed in or out. The next page shown reads the session again.
onStaffSessionChange(kind => { if (kind === 'signed_out') forgetStaff(); else if (noted()) change({ state: 'unchecked' }); });

export function useStaffHere() {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => current);
}
