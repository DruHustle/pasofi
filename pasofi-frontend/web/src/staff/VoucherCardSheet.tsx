import { QRCodeSVG } from 'qrcode.react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { CamelAllowanceTerms } from '../allowance-contract';
import { bundleTerms, money, staffDate } from '../business';
import Icon from '../Icon';
import { formatVoucherCode, printedVoucherUrl } from '../printed-voucher';
import { type PhoneTerms, phonesAtOnce, sameCodeOnEachPhone } from './phones';
import { systemPrintBusy } from './ThermalReceipt';
import './voucher-cards.css';

export type CardBatch = {
  id: string; label: string; bundleId: string; agentId: string | null; quantity: number; reason: string;
  createdAt: string; createdBy: string; priceMinor: number; currency: string; validitySeconds: number; published: boolean;
  counts: { printed: number; sold: number; void: number };
} & PhoneTerms & CamelAllowanceTerms;
export type SheetCard = { number: number; serial: string; state: 'printed' | 'sold' | 'void'; code: string | null };
export const CARDS_PER_SHEET = 10;

function VoucherCard({ batch, card }: { batch: CardBatch; card: SheetCard & { code: string } }) {
  return <article className="voucher-card">
    <header>
      <span className="voucher-card-brand"><Icon name="wifi" /> PasoFi</span>
      <span className="voucher-card-serial">Card {card.serial}</span>
    </header>
    <div className="voucher-card-body">
      <div className="voucher-card-terms">
        <strong className="voucher-card-plan">{bundleTerms(batch, batch.validitySeconds)}</strong>
        {phonesAtOnce(batch) && <strong className="voucher-card-phones">{phonesAtOnce(batch)}</strong>}
        <span className="voucher-card-price">{money(batch.priceMinor, batch.currency)}</span>
        <span className="voucher-card-code-label">Voucher code</span>
        <span className="voucher-card-code">{formatVoucherCode(card.code)}</span>
      </div>
      <QRCodeSVG className="voucher-card-qr" value={printedVoucherUrl(card.code)} size={120} level="M" marginSize={1} role="img" title="Scan to redeem on PasoFi" />
    </div>
    <ol>
      <li>Pay a PasoFi agent. They scan this card to activate it.</li>
      <li>Join PasoFi Wi-Fi. Scan the card, or enter its code in Redeem voucher.</li>
      {sameCodeOnEachPhone(batch) && <li>{sameCodeOnEachPhone(batch)}</li>}
    </ol>
    <footer>Not valid until activated · Keep this code private</footer>
  </article>;
}

function Sheets({ batch, cards, agentName }: { batch: CardBatch; cards: (SheetCard & { code: string })[]; agentName: string }) {
  const sheets: (typeof cards)[] = [];
  for (let index = 0; index < cards.length; index += CARDS_PER_SHEET) sheets.push(cards.slice(index, index + CARDS_PER_SHEET));
  return <>{sheets.map((sheet, index) => <section className="voucher-sheet" key={index}>
    <p className="voucher-sheet-head">PasoFi voucher cards · Batch {batch.label} · {bundleTerms(batch, batch.validitySeconds)} · {agentName} · Printed {staffDate(new Date().toISOString())} · Sheet {index + 1} of {sheets.length}</p>
    <div className="voucher-sheet-grid">{sheet.map(card => <VoucherCard key={card.number} batch={batch} card={card} />)}</div>
  </section>)}</>;
}

let removeSurface: (() => void) | null = null;
export function clearVoucherCardPrint() { removeSurface?.(); }

/** Opens the system print dialog with every still-unsold card on A4 sheets. */
export function printVoucherCards(batch: CardBatch, cards: SheetCard[], agentName: string) {
  const printable = cards.filter((card): card is SheetCard & { code: string } => card.state === 'printed' && !!card.code);
  if (!printable.length || removeSurface || systemPrintBusy() || typeof window.print !== 'function') return 0;
  const surface = document.createElement('div');
  surface.className = 'voucher-card-print';
  document.body.append(surface);
  const root = createRoot(surface);
  // The rendered codes leave the page as soon as printing ends.
  const cleanup = () => {
    window.clearTimeout(timer);
    window.removeEventListener('afterprint', cleanup);
    document.body.classList.remove('printing-voucher-cards');
    root.unmount();
    surface.remove();
    removeSurface = null;
  };
  const timer = window.setTimeout(cleanup, 120_000);
  removeSurface = cleanup;
  window.addEventListener('afterprint', cleanup, { once: true });
  try {
    flushSync(() => root.render(<Sheets batch={batch} cards={printable} agentName={agentName} />));
    document.body.classList.add('printing-voucher-cards');
    window.print();
    return printable.length;
  } catch {
    cleanup();
    return 0;
  }
}
