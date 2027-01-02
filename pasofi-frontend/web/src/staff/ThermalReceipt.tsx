import { QRCodeSVG } from 'qrcode.react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { bundleTerms, money, staffDate } from '../business';
import Icon from '../Icon';
import { normalizePrintedVoucher, printedVoucherUrl } from '../printed-voucher';
import { pasofiContact } from '../support-contact';
import type { Receipt } from './AgentWorkspace';
import { phonesAtOnce, sameCodeOnEachPhone } from './phones';
import './thermal-receipt.css';

type ReceiptLayout = {
  paperWidth: 58 | 80;
  copies: number;
  reprint: boolean;
};

function ReceiptCopy({ receipt, paperWidth, copy, copies, reprint }: ReceiptLayout & { receipt: Receipt | null; copy: number }) {
  const sale = receipt?.sale;
  const code = receipt ? normalizePrintedVoucher(receipt.voucher.code) : '';
  const groups = code.match(/.{1,4}/g) ?? [];
  return <article className={`thermal-receipt thermal-receipt-${paperWidth}`}>
    <header>
      <div className="thermal-brand"><Icon name="wifi" /> PasoFi</div>
      <p>More from every connection.</p>
    </header>
    {!receipt || !sale ? <section className="thermal-test">
      <h1>Test receipt</h1>
      <p>{paperWidth} mm paper · copy {copy} of {copies}</p>
      <p>Print test · 0123456789</p>
    </section> : <>
      {reprint || copy > 1 ? <p className="thermal-copy-mark">Duplicate copy</p> : null}
      {sale.simulation && <p className="thermal-copy-mark">Demo receipt</p>}
      {code && <section className="thermal-voucher">
        <h1>Voucher code</h1>
        <p className="thermal-voucher-code" aria-label={groups.join('-')}>{groups.map((group, index) => <span key={index}>{group}</span>)}</p>
        <QRCodeSVG value={printedVoucherUrl(code)} size={128} marginSize={4} role="img" title="Scan to open PasoFi voucher redemption" />
        <p>Join PasoFi Wi-Fi. Scan the code, or enter it in Redeem voucher.</p>
        {sameCodeOnEachPhone(sale) && <p>{sameCodeOnEachPhone(sale)}</p>}
      </section>}
      <dl>
        <div><dt>Receipt</dt><dd>{sale.id}</dd></div>
        <div><dt>Site</dt><dd>{sale.siteName}</dd></div>
        <div><dt>Agent</dt><dd>{sale.agentId}</dd></div>
        <div><dt>Sold</dt><dd>{staffDate(sale.soldAt)}</dd></div>
        <div><dt>Bundle</dt><dd>{bundleTerms(sale, sale.validitySeconds)}{phonesAtOnce(sale) && <><br />{phonesAtOnce(sale)}</>}</dd></div>
        <div><dt>Start by</dt><dd>{staffDate(sale.startBy)}</dd></div>
        <div><dt>{sale.payment?.method === 'cash' ? 'Cash paid' : 'Sale amount'}</dt><dd><strong>{money(sale.priceMinor, sale.currency)} {sale.currency}</strong></dd></div>
      </dl>
    </>}
    <footer><p>pasofi.mobile.onesa.eu</p><p>Support {pasofiContact.phoneDisplay}</p></footer>
  </article>;
}

let removePrintSurface: (() => void) | null = null;

export function systemPrintBusy() { return removePrintSurface !== null; }
export function clearThermalReceipt() { removePrintSurface?.(); }

export function printThermalReceipt(receipt: Receipt | null, layout: ReceiptLayout) {
  if (systemPrintBusy() || typeof window.print !== 'function') return false;
  const surface = document.createElement('div');
  surface.className = 'agent-print-receipt';
  document.body.append(surface);
  const root = createRoot(surface);
  const cleanup = () => {
    window.clearTimeout(cleanupTimer);
    window.removeEventListener('afterprint', cleanup);
    surface.remove();
    document.body.classList.remove('printing-agent-receipt');
    removePrintSurface = null;
    root.unmount();
  };
  const cleanupTimer = window.setTimeout(cleanup, 120_000);
  removePrintSurface = cleanup;
  window.addEventListener('afterprint', cleanup, { once: true });

  try {
    flushSync(() => root.render(Array.from({ length: layout.copies }, (_, index) =>
      <ReceiptCopy key={index} receipt={receipt} copy={index + 1} {...layout} />
    )));
    document.body.classList.add('printing-agent-receipt');
    window.print();
    return true;
  } catch {
    cleanup();
    return false;
  }
}
