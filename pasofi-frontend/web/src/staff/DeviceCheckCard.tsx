import { useEffect, useState } from 'react';
import { ApiError } from '../api';
import { cashCodeScanned, waitingCashCode } from '../cash-code';

// "Not now" holds until the next sign-in with password and code.
const laterKey = 'pasofi.device-check-later';
export function offerDeviceCheckAgain() { try { sessionStorage.removeItem(laterKey); } catch { /* Nothing was stored. */ } }
function putOff() { try { return sessionStorage.getItem(laterKey) === '1'; } catch { return false; } }

/** Offered once after password and code, only on a device that can ask for a face, a finger or its screen lock. */
export default function DeviceCheckCard({ hidden, say }: { hidden: boolean; say: (text: string) => void }) {
  const [shown, setShown] = useState(false), [busy, setBusy] = useState(false);
  useEffect(() => {
    // A customer is waiting: the sale comes first, and the offer comes back later.
    if (putOff() || waitingCashCode() || !('PublicKeyCredential' in window)) return;
    let current = true;
    const stop = () => { current = false; setShown(false); };
    window.addEventListener(cashCodeScanned, stop);
    void import('./staff-passkey').then(device => device.deviceCanConfirm()).then(able => { if (current) setShown(able); }, () => { /* The offer comes back with the next sign-in. */ });
    return () => { current = false; window.removeEventListener(cashCodeScanned, stop); };
  }, []);
  async function turnOn() {
    setBusy(true);
    try {
      await (await import('./staff-passkey')).turnOnDeviceCheck();
      say('Done. PasoFi now asks for Face ID, your fingerprint or your screen lock.');
    } catch (error) {
      // An older code is asked for at the top of the page. The offer follows it.
      if (!(error instanceof ApiError && [401, 428].includes(error.status))) say('That was not turned on. You can go on with your password and code.');
    }
    setShown(false);
  }
  if (!shown || hidden) return null;
  return <section className="quiet-bar" aria-label="Quicker confirmation">
    <p>From now on, confirm with Face ID, your fingerprint or your screen lock instead of your password and code. Turn this on only if nobody else unlocks this device.</p>
    <div className="button-row"><button className="primary" disabled={busy} onClick={() => void turnOn()}>Turn on</button>
      <button className="secondary" disabled={busy} onClick={() => { try { sessionStorage.setItem(laterKey, '1'); } catch { /* It stays away until this page closes. */ } setShown(false); }}>Not now</button></div>
  </section>;
}
