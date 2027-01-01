import { api, ApiError, hotspotPortal } from './api';
import { announceStaffSession, discardStaffDrafts, type Staff } from './business';
import { onesaLogoutHeaders, type LogoutResponse } from './onesa-browser-logout';
import { forgetStaff } from './staff-here';
import { unconfirmedRequests } from './staff/staff-session';

/** The agent still has a request without an answer. Nothing was signed out; `message` says what to do first. */
export class StaffRequestOpenError extends Error {}
/** Everyone with a saved staff request in this tab. */
function savedStaff() { try { return [...new Set(Object.keys(sessionStorage).map(key => /^pamofi\.operation:staff:([^:]+):/.exec(key)?.[1] ?? ''))]; } catch { return []; } }

// A customer's sign-out also ends the staff workspace sign-in in this browser,
// so no PasoFi account stays signed in. Resolves undefined when no staff
// account was signed in here; the hotspot page never carries a staff sign-in.
export async function signOutStaffIfSignedIn(): Promise<LogoutResponse> {
  if (hotspotPortal) return undefined;
  let staff: string[];
  try { staff = [(await api<Staff>('/api/staff/session')).staffId]; }
  catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 404)) { forgetStaff(); return undefined; }
    // An unreadable staff session is still revoked: ending it is harmless when none exists.
    staff = savedStaff();
  }
  // Signing out drops the saved request, and an agent who no longer sees it could sell the same bundle again.
  const open = staff.flatMap(id => unconfirmedRequests(id));
  if (open.length) throw new StaffRequestOpenError(`${open.join(' and ').replace(/^a/, 'A')} ${open.length > 1 ? 'are' : 'is'} not confirmed yet. Open the staff workspace and finish ${open.length > 1 ? 'them' : 'it'}, then sign out.`);
  const result = await api<LogoutResponse>('/api/staff/session', { method: 'DELETE', headers: onesaLogoutHeaders(), redirect: 'error' });
  discardStaffDrafts(); forgetStaff(); announceStaffSession('signed_out');
  return result;
}
