import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { type Staff, cashDescription, messageFor, money } from '../business';
import type { Receipt, Sale } from './AgentWorkspace';
import ActionResult from './ActionResult';
import DeliveryStatus from './DeliveryStatus';
import { voucherAdvice } from './labels';
import { severalPhones, termsWithPhones } from './phones';
import ReceiptCode from './ReceiptCode';
import { InvoiceDownload } from '../InvoiceActions';

/** How many phones use this bundle right now. The list of sales counts them, the receipt itself does not. */
export function PhonesOnline({ sale }: { sale?: Sale }) { return sale && severalPhones(sale) && sale.phonesOnline !== undefined ? <small>{sale.phonesOnline} online now</small> : null; }

/** One sale at a time shows its receipt or SMS status, right where it was opened. */
export function useOpenedSale({ staff, verify, deliveryEnabled = false, invoicesEnabled = false }: { staff: Staff; verify: () => Promise<unknown>; deliveryEnabled?: boolean; invoicesEnabled?: boolean }) {
  const [opened, setOpened] = useState<{ saleId: string; show: 'receipt' | 'sms' } | null>(null), [receipt, setReceipt] = useState<Receipt | null>(null), [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false), [codeAsked, setCodeAsked] = useState(false), live = useRef(false), opener = useRef<HTMLElement | null>(null), heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { if (receipt) heading.current?.focus(); }, [receipt]);
  function show(next: typeof opened) { setOpened(next); setReceipt(null); setCodeAsked(false); setProblem(''); }
  async function openReceipt(saleId: string, from: HTMLElement) {
    opener.current = from; setBusy(true); show({ saleId, show: 'receipt' });
    try {
      await verify(); const result = await api<{ receipt: Receipt }>(`/api/staff/sales/${saleId}/receipt`);
      if (result.receipt?.sale.id !== saleId) throw new Error('receipt_unavailable');
      if (live.current) setReceipt(result.receipt);
    } catch (error) { if (live.current) setProblem(messageFor(error)); }
    finally { if (live.current) setBusy(false); }
  }
  function openSms(saleId: string, from: HTMLElement) { opener.current = from; show({ saleId, show: 'sms' }); }
  function close() { show(null); if (opener.current?.isConnected) opener.current.focus(); }
  /** What is open now, or null while it loads. An SMS status needs the sale it belongs to. */
  function detail(sale?: Sale) {
    if (!opened || (opened.show === 'receipt' && !receipt && !problem)) return null;
    return <><ActionResult text={problem} />
      {opened.show === 'sms' && sale && <DeliveryStatus key={sale.id} staff={staff} sale={sale} enabled={deliveryEnabled} close={close} />}
      {receipt && <section className="private-receipt"><div className="workspace-section-head"><h3 ref={heading} tabIndex={-1}>Customer’s receipt</h3><button className="secondary" onClick={close}>Hide receipt</button></div>
        <ReceiptCode voucher={receipt.voucher} asked={codeAsked} onAsk={() => setCodeAsked(true)} />
        <strong>{termsWithPhones(receipt.sale, receipt.sale.validitySeconds)} · {money(receipt.sale.priceMinor, receipt.sale.currency)}</strong><PhonesOnline sale={sale} />
        {voucherAdvice(receipt, staff.role === 'admin').map(text => <p key={text}>{text}</p>)}<small className="cash-evidence">{receipt.sale.cardSerial && `Card ${receipt.sale.cardSerial} · `}{receipt.sale.siteName} · {cashDescription(receipt.sale.payment, receipt.sale.simulation)}</small><small className="cash-evidence">Sale reference: {receipt.sale.id}</small>
        {invoicesEnabled && <InvoiceDownload scope="staff" ownerKey={`${staff.staffId}:${staff.version}`} verify={verify} saleId={receipt.sale.id} disabled={busy} />}</section>}</>;
  }
  return { saleId: opened?.saleId ?? null, busy, openReceipt, openSms, hide: () => show(null), detail };
}
