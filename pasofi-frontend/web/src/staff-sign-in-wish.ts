// The Wi-Fi page cannot sign staff in itself, so its Sign in button leads to the staff page of the
// website. The wish travels in the fragment, which never reaches a server, and counts once: it is
// taken out of the address at once and kept in this page's memory only. Going back, reloading or a
// sign-in that failed or was cancelled therefore never starts another one.
import { hotspotPortal } from './api';
import { staffEntry } from './registration';

const mark = '#sign-in';
let wanted = false;
export const staffSignInAddress = (origin: string) => origin + staffEntry + mark;
export function captureStaffSignInWish() {
  if (hotspotPortal || location.pathname !== staffEntry || location.hash !== mark) return;
  history.replaceState(history.state, '', location.pathname + location.search);
  wanted = true;
}
export function takeStaffSignInWish(): boolean { const was = wanted; wanted = false; return was; }
