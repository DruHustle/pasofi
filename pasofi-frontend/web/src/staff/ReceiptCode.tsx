import { useEffect, useRef } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { normalizePrintedVoucher, printedVoucherUrl, voucherCharacters } from '../printed-voucher';
import type { Receipt } from './AgentWorkspace';

/** A used code opens the running bundle on any phone, so a receipt shows it only when it is asked for. */
export const codeReadable = (voucher: Receipt['voucher'], asked: boolean) => !!voucher.code && (voucher.state !== 'redeemed' || asked);

/** The voucher code on a receipt, with its QR code where the customer stands beside it. */
export default function ReceiptCode({ voucher, qr = false, asked, onAsk }: { voucher: Receipt['voucher']; qr?: boolean; asked: boolean; onAsk: () => void }) {
  const field = useRef<HTMLInputElement>(null), used = voucher.state === 'redeemed';
  // The button that was pressed is gone, so the keyboard goes on at the code.
  useEffect(() => { if (asked) field.current?.focus(); }, [asked]);
  if (!voucher.code) return null;
  if (!codeReadable(voucher, asked)) return <button type="button" className="secondary used-code-button" onClick={onAsk}>Show code to help the customer</button>;
  return <>
    {qr && (used || voucher.state === 'valid') && voucherCharacters.test(normalizePrintedVoucher(voucher.code)) && <div className="receipt-qr"><QRCodeSVG value={printedVoucherUrl(voucher.code)} size={176} marginSize={3} role="img" title="Voucher QR code" /><p>Let the customer scan this, or type the code below under Redeem voucher.</p></div>}
    <label>Voucher code<input ref={field} readOnly value={voucher.code} autoComplete="off" aria-describedby={used ? 'used-code-note' : undefined} onFocus={event => event.target.select()} /></label>
    {used && <p id="used-code-note" className="used-code-note">This code opens the bundle on any phone. Give it only to the person who bought it.</p>}
  </>;
}
