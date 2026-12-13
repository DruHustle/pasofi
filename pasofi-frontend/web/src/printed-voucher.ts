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
