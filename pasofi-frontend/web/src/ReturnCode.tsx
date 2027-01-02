import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { phoneCount } from './bundle-terms';
import { normalizePrintedVoucher, voucherCharacters } from './printed-voucher';
import './return-code.css';

type Bundle = { phones?: number; consumed_bytes: string; byte_limit?: string | null; validity_seconds: number; activated_at: string | null; revoked_at: string | null; start_by: string; returnCode?: string };
/** Entering it opens the voucher form of PasoFi's website with the code filled in, as the one on a printed voucher does. */
const codeUrl = (code: string) => `https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=${normalizePrintedVoucher(code)}`;

/** Not ended, used up or withdrawn. */
export const unfinished = (item: Bundle, now: number) => !item.revoked_at && !(item.byte_limit && BigInt(item.consumed_bytes) >= BigInt(item.byte_limit))
  && (item.activated_at ? Date.parse(item.activated_at) + item.validity_seconds * 1000 > now : Date.parse(item.start_by) > now);

/**
 * The one code to keep: that of the bundle that is used last, because each of a guest's codes brings all of them back.
 * `alone`: the code does it by itself. Next to a bundle without a code, such as one paid by card, it takes a call to PasoFi.
 * `shared`: one of the bundles is for several phones, and this is the code for all of them.
 */
export function returnCodeOf(bundles: Bundle[], now: number): { code: string; alone: boolean; shared: boolean } | null {
  const left = bundles.filter(item => unfinished(item, now));
  const readable = (item: Bundle) => typeof item.returnCode === 'string' && voucherCharacters.test(normalizePrintedVoucher(item.returnCode));
  const code = left.filter(readable).pop()?.returnCode;
  return code ? { code, alone: left.every(readable), shared: left.some(item => (phoneCount(item) ?? 1) > 1) } : null;
}

/** The code in one line, to copy or to scan. It is shown only where the bundle is, and kept nowhere on the phone. */
export default function ReturnCode({ code, alone = true, shared = false, copy }: { code: string; alone?: boolean; shared?: boolean; copy: (text: string) => Promise<void> }) {
  const [copied, setCopied] = useState<'' | 'copied' | 'failed'>(''), [open, setOpen] = useState(false), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function copyCode() {
    let done: typeof copied = 'copied';
    try { await copy(code); } catch { done = 'failed'; }
    if (alive.current) setCopied(done);
  }
  return <section className="return-code" aria-label="Your code" data-testid="return-code">
    <p>Your code <strong>{code}</strong></p>
    <p>Keep it. {alone ? shared ? 'Use the same code on your other phones.' : 'It brings your bundle back on this or another phone.' : 'If this phone loses your bundle, PasoFi can find it with this code.'}</p>
    <div className="return-code-actions">
      <button type="button" className="text-button" onClick={() => void copyCode()}>Copy code</button>
      <button type="button" className="text-button" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? 'Hide QR code' : 'Show QR code'}</button>
      <span role="status">{copied === 'copied' ? 'Code copied.' : copied === 'failed' ? 'Touch and hold the code to copy it.' : ''}</span>
    </div>
    {open && <div className="return-code-qr"><QRCodeSVG value={codeUrl(code)} size={176} level="M" marginSize={2} role="img" title="QR code of your voucher code" /></div>}
  </section>;
}
