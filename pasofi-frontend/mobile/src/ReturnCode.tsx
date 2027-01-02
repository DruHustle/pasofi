import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { normalizePrintedVoucher } from './printed-voucher';
import './return-code.css';

/** Entering it opens the voucher form of PasoFi's website with the code filled in, as the one on a printed voucher does. */
const codeUrl = (code: string) => `https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=${normalizePrintedVoucher(code)}`;

/** The code in one line, to copy or to scan. It is shown only where the bundle is, and kept nowhere on the phone. */
export default function ReturnCode({ code, alone = true, copy }: { code: string; alone?: boolean; copy: (text: string) => Promise<void> }) {
  const [copied, setCopied] = useState<'' | 'copied' | 'failed'>(''), [open, setOpen] = useState(false), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function copyCode() {
    let done: typeof copied = 'copied';
    try { await copy(code); } catch { done = 'failed'; }
    if (alive.current) setCopied(done);
  }
  return <section className="return-code" aria-label="Your code" data-testid="return-code">
    <p>Your code <strong>{code}</strong></p>
    <p>Keep it. {alone ? 'It opens your bundle on any phone.' : 'Lost your bundle? Call PasoFi with this code.'}</p>
    <div className="return-code-actions">
      <button type="button" className="text-button" onClick={() => void copyCode()}>Copy code</button>
      <button type="button" className="text-button" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? 'Hide QR code' : 'Show QR code'}</button>
      <span role="status">{copied === 'copied' ? 'Code copied.' : copied === 'failed' ? 'Touch and hold the code to copy it.' : ''}</span>
    </div>
    {open && <div className="return-code-qr"><QRCodeSVG value={codeUrl(code)} size={176} level="M" marginSize={2} role="img" title="QR code of your voucher code" /></div>}
  </section>;
}
