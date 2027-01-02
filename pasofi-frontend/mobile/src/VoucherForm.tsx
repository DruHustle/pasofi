import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import CodeScanner, { scannerAvailable, takesFocus } from './CodeScanner';
import { voucherCodeFromScan } from './printed-voucher';

type Props = {
  code: string; onCode: (code: string) => void; invalid: boolean; busy: boolean; help: string;
  /** False in a window that refuses every camera, such as Android's Wi-Fi sign-in window. */
  camera?: boolean;
  /** Where to allow a refused camera again. Left out where no such setting exists, as in a page opened inside another app. */
  blocked?: string;
  onSubmit: (event: FormEvent) => void; onScanned: (code: string) => void; onProblem: (text: string) => void;
};
const refused = 'refused';
/**
 * Scan first. The button keeps its place and size whatever happened to the camera, and the field for the
 * code opens below it. Only a window that cannot open a camera says so there instead.
 */
export default function VoucherForm({ code, onCode, invalid, busy, help, camera = true, blocked, onSubmit, onScanned, onProblem }: Props) {
  const [canScan, setCanScan] = useState(() => camera && scannerAvailable()), [typing, setTyping] = useState(false), [scanning, setScanning] = useState(false);
  const field = useRef<HTMLInputElement>(null), note = useRef<HTMLDivElement>(null), goTo = useRef<RefObject<HTMLElement | null> | null>(null);
  useEffect(() => { const next = goTo.current; goTo.current = null; next?.current?.focus(); });
  const type = () => { goTo.current = field; setTyping(true); };
  const scan = () => { onProblem(''); setScanning(true); };
  const closed = (problem?: string) => {
    setScanning(false);
    if (!problem) { type(); return; }
    setTyping(true);
    if (problem === refused) { goTo.current = note; setCanScan(false); } else onProblem(problem);
  };
  const open = typing || !canScan || !!code;
  return <div className="customer-voucher-scan">
    {canScan ? <button type="button" className={code ? 'secondary' : 'primary'} disabled={busy} aria-describedby={open ? undefined : 'customer-voucher-help'} onClick={event => { takesFocus(event); scan(); }}>Scan voucher</button>
      : <div ref={note} tabIndex={-1} className="customer-voucher-no-camera"><h3>Scan voucher</h3><p>This window can’t open the camera. Open your phone’s Camera app and point it at the QR code on the voucher, or enter the code here.</p></div>}
    {open ? <form className="customer-voucher-form" onSubmit={onSubmit}>
      <label htmlFor="customer-voucher-code">Voucher code</label>
      <div className="customer-voucher-row">
        <input ref={field} id="customer-voucher-code" className="customer-voucher-input" required maxLength={40} autoComplete="off" autoCapitalize="characters" spellCheck={false} inputMode="text" enterKeyHint="go" placeholder="XXXX-XXXX-XXXX-XXXX" aria-describedby="customer-voucher-help" value={code} aria-invalid={invalid} onChange={event => { setTyping(true); onCode(event.target.value.toUpperCase()); }} />
        <button className={code || !canScan ? 'primary' : 'secondary'} disabled={busy}>{busy ? 'Redeeming…' : 'Redeem voucher'}</button>
      </div>
      <p id="customer-voucher-help" className="customer-voucher-help">Use the code on your voucher card or receipt. {help}</p>
    </form> : <>
      <p id="customer-voucher-help" className="customer-voucher-help">Scan the QR code on your voucher card or receipt. {help}</p>
      <button type="button" className="text-button" onClick={type}>Enter the code instead</button>
    </>}
    {scanning && <CodeScanner label="Scan voucher" aim="Point the camera at the QR code on your voucher." wrong="That isn’t a PasoFi voucher." blocked={blocked ?? refused} read={voucherCodeFromScan}
      onCode={scanned => { setScanning(false); setTyping(true); onScanned(scanned); }} onClose={closed} />}
  </div>;
}
