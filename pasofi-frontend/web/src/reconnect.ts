// A router welcome page sends a returning customer to `/connect#wifi?reconnect=1`
// (optionally with `&via=<router sign-in host>` and `&nas=<hotspot id>`, which
// the site's pages carry when installed). The fragment never reaches a server and
// carries no credential, device address or customer identifier.
const marker = '#wifi?';
const guardKey = 'pasofi.autoReconnect.v1';
// One automatic router sign-in per tab every two minutes. A refused or looping
// router login therefore falls back to the visible Connect button.
export const automaticReconnectIntervalMs = 120_000;
const hostname = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export type ReconnectRequest = { via: string | null; nas: string | null; at: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function captureReconnectRequest(): ReconnectRequest | null {
  if (location.pathname !== '/connect' || !location.hash.startsWith(marker)) return null;
  const params = new URLSearchParams(location.hash.slice(marker.length));
  if (params.get('reconnect') !== '1') return null;
  // Remove the marker first, so a reload or Back never repeats an automatic sign-in.
  history.replaceState(history.state, '', `${location.pathname}${location.search}#wifi`);
  const vias = params.getAll('via'), via = vias.length === 1 ? vias[0].toLowerCase() : '';
  const nases = params.getAll('nas'), nas = nases.length === 1 ? nases[0].toLowerCase() : '';
  return { via: hostname.test(via) ? via : null, nas: uuid.test(nas) ? nas : null, at: Date.now() };
}

let memoryClaim = 0;
/** Records an automatic attempt. Returns false while an earlier one is recent. */
export function claimAutomaticReconnect(now = Date.now()) {
  let last = memoryClaim;
  try {
    const saved = Number(sessionStorage.getItem(guardKey));
    if (Number.isSafeInteger(saved) && saved > 0 && saved <= now) last = Math.max(last, saved);
  } catch { /* Memory still prevents a loop within this page. */ }
  if (last && now - last < automaticReconnectIntervalMs) return false;
  memoryClaim = now;
  try { sessionStorage.setItem(guardKey, String(now)); } catch { /* Memory-only guard. */ }
  return true;
}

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
  return /\bAndroid\b/.test(userAgent) && /;\s*wv\)/.test(userAgent);
}
