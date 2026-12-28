export const voucherCharacters = /^[A-HJ-NP-Z2-9]{16}$/;
const voucherFragment = '#voucher?';

export function normalizePrintedVoucher(code: string) {
  return code.toUpperCase().replace(/[-\s]/g, '');
}

/** Read a voucher's code from a scanned QR value: the printed redemption link or the bare code. */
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
