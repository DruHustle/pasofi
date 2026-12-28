import { useEffect, useRef, useState, type FormEvent } from 'react';
import CodeScanner, { scannerAvailable } from './CodeScanner';
import { voucherCodeFromScan } from './printed-voucher';

type Props = {
  code: string; onCode: (code: string) => void; invalid: boolean; busy: boolean; help: string;
  /** False in a window that never opens a camera, such as a phone's Wi-Fi sign-in window. */
  camera?: boolean;
  blocked: string;
  onSubmit: (event: FormEvent) => void; onScanned: (code: string) => void; onProblem: (text: string) => void;
};
/** Scan first. The code is typed only where scanning is not possible or did not work. */
export default function VoucherForm({ code, onCode, invalid, busy, help, camera = true, blocked, onSubmit, onScanned, onProblem }: Props) {
  const [canScan] = useState(() => camera && scannerAvailable()), [typing, setTyping] = useState(false), [scanning, setScanning] = useState(false);
  const field = useRef<HTMLInputElement>(null), startTyping = useRef(false);
  useEffect(() => { if (startTyping.current) { startTyping.current = false; field.current?.focus(); } });
  const type = () => { startTyping.current = true; setTyping(true); };
  const scan = () => { onProblem(''); setScanning(true); };
  const scanner = scanning && <CodeScanner label="Scan voucher" aim="Point the camera at the QR code on your voucher." wrong="That isn’t a PasoFi voucher." blocked={blocked} read={voucherCodeFromScan}
    onCode={scanned => { setScanning(false); setTyping(true); onScanned(scanned); }}
    onClose={problem => { setScanning(false); if (problem) { setTyping(true); onProblem(problem); } else type(); }} />;
  if (canScan && !typing && !code) return <div className="customer-voucher-scan">
    <button type="button" className="primary" disabled={busy} aria-describedby="customer-voucher-help" onClick={scan}>Scan voucher</button>
    <p id="customer-voucher-help" className="customer-voucher-help">Scan the QR code on your voucher card or receipt. {help}</p>
    <button type="button" className="text-button" onClick={type}>Enter the code instead</button>
    {scanner}
  </div>;
  return <form className="customer-voucher-form" onSubmit={onSubmit}>
    <label htmlFor="customer-voucher-code">Voucher code</label>
    <div className="customer-voucher-row">
      <input ref={field} id="customer-voucher-code" className="customer-voucher-input" required maxLength={40} autoComplete="off" autoCapitalize="characters" spellCheck={false} inputMode="text" enterKeyHint="go" placeholder="XXXX-XXXX-XXXX-XXXX" aria-describedby="customer-voucher-help" value={code} aria-invalid={invalid} onChange={event => { setTyping(true); onCode(event.target.value.toUpperCase()); }} />
      <button className="primary" disabled={busy}>{busy ? 'Redeeming…' : 'Redeem voucher'}</button>
    </div>
    <p id="customer-voucher-help" className="customer-voucher-help">Use the code on your voucher card or receipt. {help}</p>
    {canScan && <button type="button" className="text-button" disabled={busy} onClick={scan}>Scan the voucher instead</button>}
    {scanner}
  </form>;
}
