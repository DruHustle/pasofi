import { useSyncExternalStore } from 'react';
import { Browser } from '@capacitor/browser';
import { mobileApiOrigin } from './api';
import { staffSignInUrl } from './native-oidc';

// PasoFi staff work on the web, in a browser page this app opens. Closing that
// page does not sign them out, but the app cannot see their sign-in. It notes
// that the page was opened here, so every screen keeps the way back to it.
const key = 'pasofi.staffHere';
let opened = (() => { try { return localStorage.getItem(key) === '1'; } catch { return false; } })();
const listeners = new Set<() => void>();
export function noteStaff() {
  try { localStorage.setItem(key, '1'); } catch { /* The way back is shown until the app closes. */ }
  if (!opened) { opened = true; listeners.forEach(listener => listener()); }
}
/** Not staff, or no longer: the way back goes, until the staff page is opened here again. */
export function forgetStaff() {
  try { localStorage.removeItem(key); } catch { /* Nothing was stored. */ }
  opened = false; listeners.forEach(listener => listener());
}
// Hardly anyone signs in within this time: a customer opened the page by mistake and closed it again.
// Someone already signed in there can be as quick, so this happens once at most on a phone.
const mistakeWithinMs = 12_000, triedKey = 'pasofi.staffTried';
function forgetMistake() {
  try { if (localStorage.getItem(triedKey) === '1') return; localStorage.setItem(triedKey, '1'); } catch { /* Every short visit counts as the first. */ }
  forgetStaff();
}
export function useStaffHere() {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => opened);
}
export const staffAvailable = () => staffSignInUrl(mobileApiOrigin) !== null;
/** Always the app's own browser page: another browser keeps a separate sign-in. */
export async function openStaffWorkspace() {
  const url = staffSignInUrl(mobileApiOrigin);
  if (!url) throw Error('staff_unavailable');
  const first = !opened, openedAt = Date.now();
  if (first) {
    const closed = Browser.addListener('browserFinished', () => {
      if (Date.now() - openedAt < mistakeWithinMs) forgetMistake();
      void closed.then(handle => handle.remove()).catch(() => { /* It listens once more for nothing. */ });
    });
    closed.catch(() => { /* The way back stays, which does no harm. */ });
  }
  await Browser.open({ url });
  // Only a page that opened is remembered: after a failed try the same entry stays, with its message.
  noteStaff();
}
