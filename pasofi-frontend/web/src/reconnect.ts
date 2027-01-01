// A router welcome page sends a returning customer to `/connect#wifi?reconnect=1`
// (optionally with `&via=<router sign-in host>` and `&nas=<hotspot id>`, which
// the site's pages carry when installed). The fragment never reaches a server and
// carries no credential, device address or customer identifier.
const marker = '#wifi?';
const guardKey = 'pasofi.autoReconnect.v1';
// One automatic router sign-in per tab every two minutes, unless it put the phone online.
// A refused or looping router login therefore falls back to the visible Connect button.
export const automaticReconnectIntervalMs = 120_000;
const hostname = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export type ReconnectRequest = { via: string | null; nas: string | null; at: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The same button on the router page also leads to Sign in and Sign up, which
// leave this page. The request waits in this tab until it has been used, so a
// customer who comes back signed in is connected without another tap. A guest
// with nothing left has not used it: their bundle may be on their account. It
// names a hotspot only, never the customer, their phone or a password.
const pendingKey = 'pasofi.pendingReconnect.v1';
export const pendingReconnectLifetimeMs = 30 * 60_000;
function keepReconnectRequest(request: ReconnectRequest) {
  try { sessionStorage.setItem(pendingKey, JSON.stringify(request)); } catch { /* The visible Connect button still works after sign-in. */ }
}
/** An earlier router link in this tab that has not been used yet. */
export function pendingReconnectRequest(now = Date.now()): ReconnectRequest | null {
  try {
    const raw = sessionStorage.getItem(pendingKey);
    if (!raw) return null;
    const saved = raw.length <= 512 ? JSON.parse(raw) as Partial<ReconnectRequest> | null : null;
    if (saved && typeof saved.at === 'number' && saved.at <= now && now - saved.at < pendingReconnectLifetimeMs
      && (saved.via === null || (typeof saved.via === 'string' && hostname.test(saved.via)))
      && (saved.nas === null || (typeof saved.nas === 'string' && uuid.test(saved.nas)))) return { via: saved.via, nas: saved.nas, at: saved.at };
    sessionStorage.removeItem(pendingKey);
  } catch { /* Nothing usable is waiting. */ }
  return null;
}
/** Used, or no longer wanted: a reload never repeats it. */
export function forgetReconnectRequest() {
  try { sessionStorage.removeItem(pendingKey); } catch { /* Nothing was kept. */ }
}

export function captureReconnectRequest(): ReconnectRequest | null {
  if (location.pathname !== '/connect' || !location.hash.startsWith(marker)) return null;
  const params = new URLSearchParams(location.hash.slice(marker.length));
  if (params.get('reconnect') !== '1') return null;
  // Remove the marker first, so a reload or Back never repeats an automatic sign-in.
  history.replaceState(history.state, '', `${location.pathname}${location.search}#wifi`);
  const vias = params.getAll('via'), via = vias.length === 1 ? vias[0].toLowerCase() : '';
  const nases = params.getAll('nas'), nas = nases.length === 1 ? nases[0].toLowerCase() : '';
  const request = { via: hostname.test(via) ? via : null, nas: uuid.test(nas) ? nas : null, at: Date.now() };
  keepReconnectRequest(request);
  return request;
}

let memoryClaim = 0;
/** When this tab last sent an automatic sign-in to the router, if that is less than two minutes ago. */
export function recentAutomaticReconnect(now = Date.now()): number | null {
  let last = memoryClaim;
  try {
    const saved = Number(sessionStorage.getItem(guardKey));
    if (Number.isSafeInteger(saved) && saved > 0 && saved <= now) last = Math.max(last, saved);
  } catch { /* Memory still prevents a loop within this page. */ }
  return last > 0 && now - last < automaticReconnectIntervalMs ? last : null;
}
/** The customer chose to connect, so an earlier automatic attempt no longer counts. */
export function forgetAutomaticReconnect() {
  memoryClaim = 0;
  try { sessionStorage.removeItem(guardKey); } catch { /* Memory-only guard. */ }
}
/** Records an automatic attempt, just before its details go to the router. */
export function recordAutomaticReconnect(now = Date.now()) {
  memoryClaim = now;
  try { sessionStorage.setItem(guardKey, String(now)); } catch { /* Memory-only guard. */ }
}

const androidWindow = (userAgent: string) => /\bAndroid\b/.test(userAgent) && /;\s*wv\)/.test(userAgent);
/**
 * Best-effort detection of a system captive-portal sheet or an embedded
 * browser. These windows can drop their cookies when they close, so a guest
 * session made there may not survive. Never used for authorization.
 */
export function captiveBrowser(userAgent = navigator.userAgent, standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true) {
  if (standalone) return false;
  const apple = /\b(?:iPhone|iPad|iPod|Macintosh)\b/.test(userAgent) && /AppleWebKit\//.test(userAgent);
  const otherIosBrowser = /\b(?:CriOS|FxiOS|EdgiOS|OPiOS|OPT|GSA|YaBrowser|DuckDuckGo)\//.test(userAgent);
  if (apple && !/\bSafari\//.test(userAgent) && !otherIosBrowser) return true;
  return androidWindow(userAgent);
}

/**
 * Android's Wi-Fi sign-in window refuses every camera, and a page opened inside another app cannot be
 * told from it, so neither offers one. On an iPhone such a window itself says whether it has a camera.
 */
export const windowMayFilm = (userAgent = navigator.userAgent) => !androidWindow(userAgent);
