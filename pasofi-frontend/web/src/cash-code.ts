// A customer who pays an agent in cash shows a five-minute code, written and as a
// QR code. The QR code is a link to the staff page, so an agent can scan it with
// the phone's own camera or from the Sell page. Scanning releases nothing: a
// signed-in agent still looks the code up and confirms the cash.
const staffPage = '/admin', marker = '#cash?';
const storageKey = 'pasofi.scannedCashCode', lifetime = 5 * 60_000;
const characters = /^[A-Z2-9]{10}$/;
export const cashCodeScanned = 'pasofi:cash-code-scanned';

export function normalizeCashCode(code: string) {
  return code.toUpperCase().replace(/[-\s]/g, '');
}
export function validCashCode(code: string) {
  return characters.test(normalizeCashCode(code));
}
export function cashCodeUrl(code: string) {
  return `https://pasofi.mobile.onesa.eu${staffPage}${marker}code=${encodeURIComponent(normalizeCashCode(code))}`;
}

function codeFromHash(hash: string) {
  if (!hash.startsWith(marker)) return null;
  const codes = new URLSearchParams(hash.slice(marker.length)).getAll('code');
  return codes.length === 1 && validCashCode(codes[0]) ? normalizeCashCode(codes[0]) : null;
}

/** Read a customer's code from a scanned QR value: the staff link or the bare code. */
export function cashCodeFromScan(text: string): string | null {
  const value = text.trim();
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.pathname === staffPage ? codeFromHash(url.hash) : null;
  } catch { return validCashCode(value) ? normalizeCashCode(value) : null; }
}

/** Keep the code of an opened link for this tab, so it is still there after the agent signs in. */
export function captureCashCode() {
  if (location.pathname !== staffPage || !location.hash.startsWith(marker)) return;
  const code = codeFromHash(location.hash);
  // The fragment never reaches the server. Take it out of the address and history too.
  history.replaceState(history.state, '', `${location.pathname}${location.search}`);
  if (!code) return;
  try { sessionStorage.setItem(storageKey, JSON.stringify({ code, expires: Date.now() + lifetime })); }
  catch { return; /* The agent can still scan or type the code on the Sell page. */ }
  window.dispatchEvent(new Event(cashCodeScanned));
}

export function waitingCashCode(): string | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as { code?: unknown; expires?: unknown } | null;
    if (saved && typeof saved.code === 'string' && validCashCode(saved.code) && typeof saved.expires === 'number'
      && saved.expires > Date.now() && saved.expires <= Date.now() + lifetime) return saved.code;
    if (saved) sessionStorage.removeItem(storageKey);
  } catch { /* Nothing usable was kept. */ }
  return null;
}
export function takeCashCode(): string | null {
  const code = waitingCashCode();
  try { sessionStorage.removeItem(storageKey); } catch { /* It expires by itself. */ }
  return code;
}
