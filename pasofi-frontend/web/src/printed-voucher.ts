export const voucherCharacters = /^[A-HJ-NP-Z2-9]{16}$/;
const voucherFragment = '#voucher?';

export function normalizePrintedVoucher(code: string) {
  return code.toUpperCase().replace(/[-\s]/g, '');
}

export function printedVoucherUrl(code: string) {
  return `https://hotspot.pasofi.mobile.onesa.eu/connect${voucherFragment}code=${encodeURIComponent(normalizePrintedVoucher(code))}`;
}

export function capturePrintedVoucher() {
  if (location.pathname !== '/connect' || !location.hash.startsWith(voucherFragment)) return null;
  const params = new URLSearchParams(location.hash.slice(voucherFragment.length));
  const codes = params.getAll('code');
  if (!codes.length) return null;
  // The fragment never reaches the server. Remove it before showing the form.
  history.replaceState(history.state, '', `${location.pathname}${location.search}#voucher`);
  const code = codes.length === 1 ? normalizePrintedVoucher(codes[0]) : '';
  return voucherCharacters.test(code) ? { code } : null;
}

/** Read a card's code from a scanned QR value: the printed redemption link or the bare code. */
export function voucherCodeFromScan(text: string): string | null {
  const value = text.trim();
  let candidate = value;
  try {
    const url = new URL(value);
    const hash = url.hash.startsWith(voucherFragment) ? url.hash.slice(voucherFragment.length) : '';
    const codes = new URLSearchParams(hash).getAll('code');
    if (url.protocol !== 'https:' || codes.length !== 1) return null;
    candidate = codes[0];
  } catch { /* Not a link: a bare printed code. */ }
  const code = normalizePrintedVoucher(candidate);
  return voucherCharacters.test(code) ? code : null;
}

export function formatVoucherCode(code: string) {
  return normalizePrintedVoucher(code).match(/.{1,4}/g)?.join('-') ?? '';
}
