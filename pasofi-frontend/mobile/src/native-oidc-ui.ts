import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import { api, ApiError, mobileApiOrigin } from './api';
import { storageFault } from './business';
import { clearSessionSecrets, currentSession, announceSessionChange, noteAccount } from './session';
import { guestHoldsPurchases } from './guest-purchases';
import { leaveGuestKey } from './purchase-notes';
import { emailUnconfirmed, finishNativeSignIn, isNativeCallback, knownRegistration, pendingNativeDestination, staffSignInRequired, type NativeRegistration } from './native-oidc';
import type { CustomerTab } from './CustomerAccess';
import { openStaffWorkspace } from './staff-here';

const appleReturn = new EventTarget();
export async function leaveGuestPurchases() {
  sessionStorage.setItem(leaveGuestKey, await currentSession());
}
export function keepGuestPurchases() {
  sessionStorage.removeItem(leaveGuestKey);
}

export function deliverAppleCallback(url: string) {
  appleReturn.dispatchEvent(new CustomEvent<string>('callback', { detail: url }));
}

export function nativePlatform() {
  const platform = Capacitor.getPlatform();
  return platform === 'ios' || platform === 'android' ? platform : null;
}
// The system keeps returning the address that opened the app for as long as it
// runs, and again when it is reopened from the recent apps. Each return is
// handled once; only its one-use state is kept, never its sign-in code.
const handledKey = 'pasofi-native-return-handled';
let handledReturn = '';
const returnState = (value: string) => { try { return new URL(value).searchParams.get('state') ?? ''; } catch { return ''; } };
function returnHandled(value: string) {
  if (handledReturn === value) return true;
  const state = returnState(value);
  try { return !!state && localStorage.getItem(handledKey) === state; } catch { return false; }
}
function markReturnHandled(value: string) {
  handledReturn = value;
  const state = returnState(value);
  try { if (state) localStorage.setItem(handledKey, state); } catch { /* This page still remembers it. */ }
}
export async function watchNativeReturn(onSuccess: (destination: CustomerTab) => void, onFailure: (reason?: 'staff' | 'existing' | 'email', fault?: string) => void, onWorking: (working: boolean) => void = () => {}) {
  const platform = nativePlatform();
  if (!platform) return () => {};
  let active = true,
    completing = false;
  async function finish(value: string) {
    if (!active || completing || !isNativeCallback(value) || !platform || returnHandled(value)) return;
    completing = true;
    onWorking(true);
    const waiting = !!pendingNativeDestination(sessionStorage);
    try {
      const native = knownRegistration(platform) ?? (await api<{ native?: NativeRegistration }>('/api/onesa/availability')).native;
      if (!active || !native) throw Error();
      const destination = await finishNativeSignIn(
        native,
        platform,
        value,
        sessionStorage,
        async (accessToken, platform, refreshToken, guest) => {
          if (!active) throw Error('Sign-in screen closed');
          // Keep only the guest this sign-in started from, never one created since.
          if (guest && (await currentSession()) !== guest) throw Error('Guest session changed');
          const open = (claimGuest: boolean) => api<{ customerId: string }>('/api/onesa/native-session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accessToken, platform, refreshToken, ...(claimGuest ? { claimGuest: true } : {}) }),
          });
          const { customerId } = await open(!!guest).catch(async (error: unknown) => {
            // This login already has an account, and two accounts are never merged.
            // Open it when the guest has nothing left to use, or has agreed.
            if (!guest || !(error instanceof ApiError) || error.code !== 'guest_transfer_requires_review') throw error;
            if (sessionStorage.getItem(leaveGuestKey) !== guest) {
              // Every buying request takes this note back, also one made while the check runs.
              sessionStorage.setItem(leaveGuestKey, guest);
              if (await guestHoldsPurchases()) keepGuestPurchases();
            }
            if (sessionStorage.getItem(leaveGuestKey) !== guest) throw error;
            await api('/api/session', { method: 'DELETE' });
            keepGuestPurchases();
            return open(false);
          });
          if (!customerId || (await currentSession()) !== customerId) throw Error('Unconfirmed native session');
          clearSessionSecrets();
        },
      );
      if (platform === 'android') await Browser.close().catch(() => {});
      if (active) {
        announceSessionChange('recovered');
        onSuccess(destination);
      }
    } catch (error) {
      if (active && staffSignInRequired(error)) {
        // Nothing was signed in. Open PasoFi Staff on the web instead.
        if (platform === 'android') await Browser.close().catch(() => {});
        await openStaffWorkspace().catch(() => {});
        onFailure('staff');
      } else if (active && emailUnconfirmed(error)) {
        // The account exists now, so the account button opens sign-in next time.
        noteAccount();
        if (platform === 'android') await Browser.close().catch(() => {});
        onFailure('email');
      } else if (active) {
        const existing = error instanceof ApiError && error.code === 'guest_transfer_requires_review';
        if (existing) noteAccount();
        onFailure(existing ? 'existing' : undefined, storageFault(error) ?? undefined);
      }
    } finally {
      completing = false;
      onWorking(false);
      // A sign-in that is still waiting can use this return again, for example
      // after a failed service check. Any other return is finished with.
      if ((active || waiting) && !pendingNativeDestination(sessionStorage)) markReturnHandled(value);
    }
  }
  const appleListener = (event: Event) => {
    void finish((event as CustomEvent<string>).detail);
  };
  if (platform === 'ios') appleReturn.addEventListener('callback', appleListener);
  if (!Capacitor.isPluginAvailable('App')) return () => {
    active = false;
    appleReturn.removeEventListener('callback', appleListener);
  };
  let handle: Awaited<ReturnType<typeof App.addListener>> | undefined;
  try {
    handle = await App.addListener('appUrlOpen', (event) => { void finish(event.url); });
    const launched = await App.getLaunchUrl();
    if (launched && isNativeCallback(launched.url)) void finish(launched.url);
  } catch (error) {
    // The caller cannot receive a cleanup function after initialization fails.
    // Disable and remove the already-registered listener before it falls back
    // to manual handoff, so a later callback cannot establish an unseen session.
    active = false;
    appleReturn.removeEventListener('callback', appleListener);
    await handle?.remove().catch(() => {});
    throw error;
  }
  return () => {
    active = false;
    appleReturn.removeEventListener('callback', appleListener);
    void handle?.remove();
  };
}
