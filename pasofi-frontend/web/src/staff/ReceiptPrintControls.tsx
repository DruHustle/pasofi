import { useEffect, useRef, useState } from 'react';
import { localDate, type Staff } from '../business';
import type { Receipt } from './AgentWorkspace';
import {
  type Printer, type PrintJob, type VerifyPrinterAccess, listPrinters, listPrintJobs,
  openSystemPrint, printJobFeedback, printMessage, printStatus, queuePrint, terminalPrintJob,
} from './receipt-printing';

export default function ReceiptPrintControls({ receipt, staff, verify, refreshVersion, onChanged }: {
  receipt: Receipt;
  staff: Staff;
  verify: VerifyPrinterAccess;
  refreshVersion: number;
  onChanged: () => void;
}) {
  const { sale } = receipt;
  const [printers, setPrinters] = useState<Printer[]>([]);
  const [jobs, setJobs] = useState<PrintJob[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [selection, setSelection] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmReprint, setConfirmReprint] = useState(false);
  const [feedback, setFeedback] = useState('');
  const active = useRef(false), pending = useRef(false);
  const latest = jobs[0], inProgress = latest && !terminalPrintJob(latest);
  const available = printers.filter(printer => printer.enabled);
  const printer = available.find(item => item.id === selection)
    ?? available.find(item => item.isDefault) ?? available[0];
  const original = jobs.find(job => !job.reprint);
  const reprints = jobs.filter(job => job.reprint).length;

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const current = () => !controller.signal.aborted;
    const read = async () => {
      try {
        const [configured, history] = await Promise.all([
          listPrinters(sale.siteId, controller.signal),
          listPrintJobs({ siteId: sale.siteId, saleId: sale.id, signal: controller.signal }),
        ]);
        if (!current()) return;
        setPrinters(configured);
        setJobs(history.jobs);
        setHasMore(history.hasMore);
        setReady(true);
      } catch (error) {
        if (current()) { setReady(false); setFeedback(printMessage(error)); }
      } finally {
        if (current()) setLoading(false);
      }
    };
    void read();
    const interval = inProgress ? window.setInterval(read, 5000) : undefined;
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, [sale.id, sale.siteId, refresh, refreshVersion, inProgress]);

  async function print(resume?: PrintJob) {
    if (pending.current || (!resume && (!printer || !ready || inProgress))) return;
    pending.current = true;
    setBusy(true);
    setFeedback('');
    setConfirmReprint(false);
    const isCurrent = () => active.current;
    try {
      await verify();
      if (!isCurrent()) return;
      const request = resume ?? await queuePrint(`staff:${staff.staffId}`, printer!, sale, latest);
      const job = await openSystemPrint(request, isCurrent);
      if (isCurrent()) {
        setJobs(previous => [job, ...previous.filter(item => item.id !== job.id)]);
        setFeedback(printJobFeedback(job));
      }
    } catch (error) {
      if (isCurrent()) setFeedback(printMessage(error));
    } finally {
      pending.current = false;
      if (isCurrent()) {
        setBusy(false);
        setLoading(true);
        setRefresh(value => value + 1);
        onChanged();
      }
    }
  }

  return <section className="receipt-print-controls" aria-label="Receipt printing">
    <div className="workspace-section-head">
      <div>
        <h4>Receipt printing</h4>
        <p>{loading ? 'Checking printers and print status…' : latest
          ? `${printStatus[latest.status]}${latest.startedAt ? ` · ${localDate(latest.startedAt)}` : ''}`
          : ready ? 'No print requests for this receipt.' : 'Print status unavailable.'}</p>
        {latest && <small>{original?.startedAt ? `Original attempt ${localDate(original.startedAt)} · ` : ''}{reprints}{hasMore ? '+' : ''} {reprints === 1 && !hasMore ? 'reprint' : 'reprints'}</small>}
      </div>
      <button type="button" className="secondary" disabled={busy || loading} onClick={() => { setLoading(true); setFeedback(''); setRefresh(value => value + 1); }}>Refresh print status</button>
    </div>
    {feedback && <p className="feedback" role="status">{feedback}</p>}
    {ready && !printer && !inProgress && <p>Add a printer for this outlet in Printer settings. The voucher and invoice can still be given to the customer.</p>}
    {printer && !inProgress && <div className="purchase-actions">
      <label>Receipt printer<select value={printer.id} disabled={busy} onChange={event => { setSelection(event.target.value); setConfirmReprint(false); }}>
        {available.map(item => <option key={item.id} value={item.id}>{item.name} · {item.paperWidth} mm</option>)}
      </select></label>
      <button type="button" className="secondary" disabled={busy || loading || !ready || !receipt.voucher.code}
        onClick={() => latest ? setConfirmReprint(true) : void print()}>{latest ? 'Reprint receipt' : 'Print receipt'}</button>
    </div>}
    {latest?.status === 'queued' && latest.transport === 'system' && latest.requestedBy === staff.staffId
      && <button type="button" className="secondary" disabled={busy} onClick={() => print(latest)}>Open print dialog</button>}
    {confirmReprint && <div className="notice">
      <p>{latest?.status === 'unknown' ? 'Check whether the previous copy came out. ' : ''}This prints a duplicate with the same voucher code.</p>
      <div className="purchase-actions">
        <button type="button" className="secondary" disabled={busy || !ready || !!inProgress} onClick={() => print()}>Confirm duplicate copy</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmReprint(false)}>Cancel</button>
      </div>
    </div>}
  </section>;
}
