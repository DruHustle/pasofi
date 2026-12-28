import CodeScanner from '../CodeScanner';
import { cashCodeFromScan } from '../cash-code';
import { voucherCodeFromScan } from '../printed-voucher';

/** What was read: a printed voucher card, or the code on a customer's screen. */
export type ScannedKind = 'card' | 'cash';
type Scanned = { kind: ScannedKind; code: string };

/** The agent's camera: reads a voucher card or, where asked, the code on a customer's screen. */
export default function CardScanner({ cards, customers = true, onCode, onClose }: { cards: boolean; customers?: boolean; onCode: (kind: ScannedKind, code: string) => void; onClose: (problem?: string) => void }) {
  return <CodeScanner<Scanned>
    label={!customers ? 'Scan voucher card' : cards ? 'Scan voucher or customer’s code' : 'Scan customer’s code'}
    aim={!customers ? 'Point the camera at the QR code on the voucher card.' : cards ? 'Point the camera at the QR code on the voucher or on the customer’s phone.' : 'Point the camera at the QR code on the customer’s phone.'}
    wrong={customers ? 'That isn’t a PasoFi code.' : 'That isn’t a PasoFi voucher card.'}
    blocked="The camera is blocked. Allow the camera for this website in your browser, then scan again. Or type the code."
    read={text => {
      const card = voucherCodeFromScan(text), cash = customers ? cashCodeFromScan(text) : null;
      return card ? { kind: 'card', code: card } : cash ? { kind: 'cash', code: cash } : null;
    }}
    onCode={({ kind, code }) => onCode(kind, code)} onClose={onClose} />;
}
