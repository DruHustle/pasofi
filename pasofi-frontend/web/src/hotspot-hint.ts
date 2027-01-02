// Which PasoFi hotspot this phone joined most recently.
//
// The router's own pages add `nas=<hotspot id>` to every link into the app, in
// the fragment, so it never reaches a server. On an iPhone those links open in
// Safari during welcome time, and Safari has its own storage, separate from the
// Wi-Fi sign-in window. Remembering the id here lets Connect to Wi-Fi in Safari preselect
// the hotspot later, after the welcome time has ended.
//
// This is a hint, not an authority. It is used only when it names a hotspot in
// the server's current list, and the network service still checks every
// connection request and the router's own sign-in. It holds no customer,
// device address or credential, so it may live in localStorage (unlike the
// session retry secret in session.ts).
const storageKey = 'pasofi.hotspotHint.v1';
// Long enough to cover a day's return visit; a hint the phone has moved away
// from is always shown by name before it is used.
export const hotspotHintLifetimeMs = 48 * 3600_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hostname = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export type HotspotHint = { nas: string; at: number };

function valid(value: unknown, now: number): value is HotspotHint {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const row = value as Record<string, unknown>;
  return typeof row.nas === 'string' && uuid.test(row.nas) && typeof row.at === 'number' && Number.isSafeInteger(row.at)
    && row.at <= now + 60_000 && now - row.at < hotspotHintLifetimeMs;
}

let memory: HotspotHint | null = null;
// The hotspot named by a router link opened in this browser. The phone was on that
// router's Wi-Fi a moment ago, so it outranks an earlier connection elsewhere.
// Only such a link writes it. Every tab reads it, because a voucher scanned with
// the phone's own camera opens a new one, and so does signing in to an account.
const linkedKey = 'pasofi.hotspotLinked.v1';
let linkedHere: HotspotHint | null = null;
function setLinked(value: HotspotHint | null) {
  linkedHere = value;
  try { if (value) localStorage.setItem(linkedKey, JSON.stringify(value)); else localStorage.removeItem(linkedKey); } catch { /* This page only. */ }
}
function readLinked(now: number): HotspotHint | null {
  let saved: unknown = linkedHere;
  try { saved = JSON.parse(localStorage.getItem(linkedKey) ?? 'null'); } catch { /* This page's memory. */ }
  return valid(saved, now) ? saved : null;
}
const linkedLifetimeMs = 30 * 60_000, connectLifetimeMs = 15 * 60_000;
export function linkedHotspot(now = Date.now(), withinMs = linkedLifetimeMs): string | null {
  const linked = readLinked(now);
  return linked && now - linked.at < withinMs ? linked.nas : null;
}
/**
 * The hotspot this phone is at now, as far as a website can tell: its router's
 * page led here a moment ago. Nothing else counts. The account may be online on
 * another phone, and an older visit says nothing about today, so in every other
 * case only the customer's own tap on Connect leaves this page.
 */
export const hotspotNow = (now = Date.now()) => linkedHotspot(now, connectLifetimeMs);
/** The customer chose a hotspot here, which outranks a link that named another one. */
export function chooseHotspot(nasId: string) {
  const linked = readLinked(Date.now());
  if (linked && linked.nas !== nasId.toLowerCase()) setLinked(null);
}
export function readHotspotHint(now = Date.now()): HotspotHint | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw && raw.length <= 256) {
      const saved: unknown = JSON.parse(raw);
      if (valid(saved, now)) return saved;
    }
    if (raw) localStorage.removeItem(storageKey);
  } catch { /* Fall back to this page's memory when storage is unavailable. */ }
  return memory && valid(memory, now) ? memory : null;
}

/** Remembers a hotspot id. Returns false (and stores nothing) for an invalid id. */
export function rememberHotspot(nasId: string, now = Date.now()): boolean {
  const nas = nasId.toLowerCase();
  if (!uuid.test(nas)) return false;
  memory = { nas, at: now };
  try { localStorage.setItem(storageKey, JSON.stringify(memory)); } catch { /* Memory only. */ }
  return true;
}

export function forgetHotspot() {
  memory = null; setLinked(null);
  try { localStorage.removeItem(storageKey); } catch { /* Nothing stored. */ }
}

/**
 * Reads `nas` from a router link (`/connect#bundles?nas=…`, `#voucher?nas=…`,
 * `#wifi?reconnect=1&via=…&nas=…`). A reconnect link keeps its fragment for
 * captureReconnectRequest, which removes it next; other links drop `nas` and
 * `via` from the address bar so Back and sharing never repeat them.
 */
export function captureHotspotHint(now = Date.now()): HotspotHint | null {
  if (location.pathname !== '/connect') return null;
  const fragment = location.hash.slice(1), mark = fragment.indexOf('?');
  if (mark < 0) return null;
  const route = fragment.slice(0, mark), query = fragment.slice(mark + 1);
  const params = new URLSearchParams(query), nases = params.getAll('nas');
  if (!nases.length && !params.has('via')) return null;
  const nas = nases.length === 1 ? nases[0].toLowerCase() : '';
  const remembered = uuid.test(nas) && rememberHotspot(nas, now);
  if (remembered) setLinked({ nas, at: now });
  if (params.get('reconnect') !== '1') {
    params.delete('nas'); params.delete('via');
    const rest = params.toString();
    history.replaceState(history.state, '', `${location.pathname}${location.search}#${route}${rest ? `?${rest}` : ''}`);
  }
  return remembered ? { nas, at: now } : null;
}

/** The link that reopens this reconnect step in another browser on the phone. */
export function reconnectLink(origin: string, nas: string | null, via: string | null): string {
  const parts = ['reconnect=1'];
  if (via && hostname.test(via)) parts.push(`via=${via}`);
  if (nas && uuid.test(nas)) parts.push(`nas=${nas}`);
  return `${origin}/connect#wifi?${parts.join('&')}`;
}

/** An iPad calls itself a Mac; only its touch screen tells them apart. */
export const applePhone = (userAgent = navigator.userAgent, touchPoints = navigator.maxTouchPoints) =>
  /\b(?:iPhone|iPad|iPod)\b/.test(userAgent) || /\bMacintosh\b/.test(userAgent) && touchPoints > 1;

/**
 * The iPhone's own Wi-Fi sign-in window (Captive Network Assistant). Its user
 * agent is Apple WebKit without the Safari token. Never used for authorization.
 */
export function iphoneSignInWindow(userAgent = navigator.userAgent, standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true, touchPoints = navigator.maxTouchPoints) {
  if (standalone || !applePhone(userAgent, touchPoints) || !/AppleWebKit\//.test(userAgent)) return false;
  return !/\bSafari\//.test(userAgent) && !/\b(?:CriOS|FxiOS|EdgiOS|OPiOS|OPT|GSA|YaBrowser|DuckDuckGo)\//.test(userAgent);
}
