import { hotspotPortal } from './api';
import { replayEnvironment } from './replay-config';

const publicHashes = new Set(['', '#home', '#bundles', '#help', '#terms', '#privacy']);
const customerOrigin = 'https://pasofi.mobile.onesa.eu';
export const replayPreferenceKey = 'pasofi.diagnostic-replays';
const dsn = import.meta.env.VITE_PASOFI_SENTRY_DSN;
const environment = hotspotPortal ? null : replayEnvironment(import.meta.env.VITE_PASOFI_REPLAY_ENVIRONMENT, dsn);

function publicLocation(address: Pick<Location, 'pathname' | 'hash' | 'search'>) {
  return address.pathname === '/' && !address.search && publicHashes.has(address.hash);
}

function honorsPrivacySignal() {
  return ['1', 'yes'].includes(navigator.doNotTrack ?? '') ||
    (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
}

function allowedOrigin(address: Location) {
  if (environment === 'production') return address.origin === customerOrigin;
  if (environment === 'qa') {
    return (address.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname)) ||
      (address.protocol === 'https:' && address.hostname.endsWith('.vercel.app'));
  }
  return false;
}

// Read the initial URL before checkout and registration can remove their parameters.
const sample = environment && allowedOrigin(location) && !honorsPrivacySignal() &&
  publicLocation(location) && (environment === 'qa' || Math.random() < 0.01);
let ended = false;
let starting = false;
let discard: (() => void) | undefined;

function canRecord() {
  return !!sample && !ended && !honorsPrivacySignal() && publicLocation(location) && allowsStorefrontReplay();
}

function addressChanged() {
  if (!publicLocation(location)) stopStorefrontReplay();
}

function preferenceChanged(event: StorageEvent) {
  if (starting && (event.key === null || event.key === replayPreferenceKey) && !allowsStorefrontReplay()) stopStorefrontReplay();
}

if (sample) {
  addEventListener('popstate', addressChanged, { capture: true });
  addEventListener('hashchange', addressChanged, { capture: true });
  addEventListener('storage', preferenceChanged);
}

export function protectStorefrontReplayNavigation(destination: string) {
  if (sample && !publicLocation(new URL(destination, location.href))) stopStorefrontReplay();
}

export function stopStorefrontReplay() {
  if (!sample || ended) return;
  ended = true;
  removeEventListener('popstate', addressChanged, { capture: true });
  removeEventListener('hashchange', addressChanged, { capture: true });
  removeEventListener('storage', preferenceChanged);
  discard?.();
}

export function offersStorefrontReplay() {
  return allowedOrigin(location) && !honorsPrivacySignal();
}

export function allowsStorefrontReplay() {
  try { return localStorage.getItem(replayPreferenceKey) === 'on'; }
  catch { return false; }
}

export function chooseStorefrontReplay(allow: boolean) {
  if (!allow) stopStorefrontReplay();
  try {
    if (allow && offersStorefrontReplay()) {
      localStorage.setItem(replayPreferenceKey, 'on');
      startStorefrontReplay();
    } else {
      localStorage.removeItem(replayPreferenceKey);
    }
  } catch {
    return false;
  }
  return allowsStorefrontReplay();
}

export function startStorefrontReplay() {
  // Keep the SDK out of artifacts that are intentionally built without Replay.
  if (hotspotPortal || !import.meta.env.VITE_PASOFI_REPLAY_ENVIRONMENT) return;
  if (!environment || starting || !canRecord()) return;
  starting = true;
  void import('./sentry-web-replay').then(({ startSentryWebReplay }) => {
    if (!canRecord()) return;
    discard = startSentryWebReplay({ dsn, environment, origin: location.origin, canRecord });
  }).catch(stopStorefrontReplay);
}
