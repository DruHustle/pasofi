import { useEffect, useState } from 'react';
import { type Staff, staffDate } from '../business';
import { type Printer, type PrintJob, listPrintJobs, printMessage, printStatus } from './receipt-printing';

const errorLabels: Record<string, string> = {
  platform_unavailable: 'System print dialog unavailable',
  submission_unverified: 'System outcome unavailable',
  acknowledgement_lost: 'Printer outcome unavailable',
  claim_expired: 'Printer outcome unavailable after timeout',
  paper_out: 'Out of paper',
  cover_open: 'Cover open',
  offline: 'Printer unavailable',
  device_error: 'Printer reported an error',
  printer_removed: 'Printer removed',
  voucher_unavailable: 'Voucher unavailable for printing',
};

export default function PrintHistory({ siteId, printers, refreshVersion, requestingStaffId, users = [], onResume, busy }: {
  siteId: string; printers: Printer[]; refreshVersion: number; requestingStaffId: string; users?: Staff[];
  onResume: (job: PrintJob) => void; busy: boolean;
}) {
  const [jobs, setJobs] = useState<PrintJob[]>([]);
  const [feedback, setFeedback] = useState('');
  const [offset, setOffset] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFeedback('');
    listPrintJobs({ siteId, offset, signal: controller.signal }).then(page => {
      if (controller.signal.aborted) return;
      setJobs(previous => offset ? [...new Map([...previous, ...page.jobs].map(job => [job.id, job])).values()] : page.jobs);
      setNextOffset(page.hasMore && page.nextOffset !== null && page.nextOffset > offset ? page.nextOffset : null);
    }).catch(error => {
      if (!controller.signal.aborted) setFeedback(printMessage(error));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [siteId, offset, refresh, refreshVersion]);

  return <section className="workspace-card">
    <div className="workspace-section-head">
      <h3>Print history</h3>
      <button type="button" className="secondary" disabled={loading} onClick={() => { setOffset(0); setRefresh(value => value + 1); }}>Refresh print history</button>
    </div>
    {feedback && <p className="feedback" role="status">{feedback}</p>}
    {loading && !jobs.length && <p role="status">Loading print history…</p>}
    {!loading && !jobs.length && !feedback && <p>No print jobs for this site yet.</p>}
    {jobs.length > 0 && <div className="table-scroll"><table className="stack-table">
      <thead><tr><th>Receipt</th><th>Payment</th><th>Printer</th><th>Status</th><th>Requested by</th><th>Times</th></tr></thead>
      <tbody>{jobs.map(job => <tr key={job.id}>
        <td data-label="Receipt">{job.saleId ?? 'Test receipt'}{job.voucherId && <small>Voucher ID {job.voucherId}</small>}{job.reprint && <small>Duplicate copy</small>}</td>
        <td data-label="Payment">{job.kind === 'receipt' ? 'Cash confirmed' : '—'}</td>
        <td data-label="Printer">{printers.find(printer => printer.id === job.printerId)?.name ?? job.printerId}<small>{job.paperWidth} mm · {job.copies} {job.copies === 1 ? 'copy' : 'copies'}</small></td>
        <td data-label="Status">{printStatus[job.status]}{job.errorCode && <small>{errorLabels[job.errorCode] ?? job.errorCode}</small>}
          {job.kind === 'test' && job.status === 'queued' && job.transport === 'system' && job.requestedBy === requestingStaffId
            && <button type="button" className="secondary" disabled={busy} onClick={() => onResume(job)}>Open print dialog</button>}</td>
        <td data-label="Requested by">{users.find(user => user.staffId === job.requestedBy)?.displayName ?? (job.requestedBy === requestingStaffId ? 'You' : job.requestedBy)}</td>
        <td data-label="Times">{staffDate(job.createdAt)}{job.startedAt && <small>Started {staffDate(job.startedAt)}</small>}{job.completedAt && <small>Updated {staffDate(job.completedAt)}</small>}</td>
      </tr>)}</tbody>
    </table></div>}
    {nextOffset !== null && <button type="button" className="secondary" disabled={loading} onClick={() => setOffset(nextOffset)}>Load more print jobs</button>}
  </section>;
}
