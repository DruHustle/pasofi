import { api, ApiError, hotspotPortal } from './api';
import { announceStaffSession, discardStaffDrafts } from './business';
import { onesaLogoutHeaders, type LogoutResponse } from './onesa-browser-logout';
import { forgetStaff } from './staff-here';

// A customer's sign-out also ends the staff workspace sign-in in this browser,
// so no PasoFi account stays signed in. Resolves undefined when no staff
// account was signed in here; the hotspot page never carries a staff sign-in.
export async function signOutStaffIfSignedIn(): Promise<LogoutResponse> {
  if (hotspotPortal) return undefined;
  try { await api('/api/staff/session'); }
  catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 404)) { forgetStaff(); return undefined; }
    // An unreadable staff session is still revoked: ending it is harmless when none exists.
  }
  const result = await api<LogoutResponse>('/api/staff/session', { method: 'DELETE', headers: onesaLogoutHeaders(), redirect: 'error' });
  discardStaffDrafts(); forgetStaff(); announceStaffSession('signed_out');
  return result;
}
