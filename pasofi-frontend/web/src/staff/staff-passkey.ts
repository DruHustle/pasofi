import { platformAuthenticatorIsAvailable, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { api, ApiError } from '../api';
import { staffConfirmed, staffSessionEnded } from './staff-session';

// Face ID, the fingerprint or the screen lock in place of password and code. The
// device signs a challenge from the service, so the service itself checks the proof.
// Only the staff workspace loads it: customers never download it.
/** `unavailable`: this sign-in has nothing to confirm with, so only password and code help. */
export type DeviceProof = 'confirmed' | 'failed' | 'unavailable' | 'ended';

const post = <T>(path: string, body: unknown) => api<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

let running: Promise<DeviceProof> | null = null;
/** Asks for the face, the finger or the screen lock. Requests that need it at the same time share one prompt. */
export function confirmOnDevice() {
  return running ??= prove().finally(() => { running = null; });
}
async function prove(): Promise<DeviceProof> {
  try {
    const optionsJSON = await post<PublicKeyCredentialRequestOptionsJSON>('/api/staff/passkey/options', {});
    await post('/api/staff/passkey', { response: await startAuthentication({ optionsJSON }) });
    window.dispatchEvent(new Event(staffConfirmed));
    return 'confirmed';
  } catch (error) {
    if (!(error instanceof ApiError)) return 'failed';
    if (error.status === 401) { window.dispatchEvent(new Event(staffSessionEnded)); return 'ended'; }
    return error.status === 404 || error.status === 409 ? 'unavailable' : 'failed';
  }
}

/** The device did not confirm. Its key may be gone, so the next password and code offers the check anew. */
export async function turnOffDeviceCheck() {
  // The sign-in page opens meanwhile, and the request goes on without this one.
  await api('/api/staff/passkey', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ remove: true }) }).catch(() => undefined);
}

export const deviceCanConfirm = () => platformAuthenticatorIsAvailable().catch(() => false);
/** Only possible within five minutes of password and code, so nobody who picks up this device can add their own finger. */
export async function turnOnDeviceCheck() {
  try {
    const optionsJSON = await post<PublicKeyCredentialCreationOptionsJSON>('/api/staff/passkey/options', { setUp: true });
    await post('/api/staff/passkey', { setUp: true, response: await startRegistration({ optionsJSON }) });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) window.dispatchEvent(new Event(staffSessionEnded));
    // Another tab of this sign-in was faster.
    if (!(error instanceof ApiError && error.code === 'passkey_already_set_up')) throw error;
  }
}
