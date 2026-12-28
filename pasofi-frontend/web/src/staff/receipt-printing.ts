import { api, ApiError } from '../api';
import { finishMutation, messageFor, mutationIntent, type Capabilities } from '../business';
import type { Receipt, Sale } from './AgentWorkspace';
import { printThermalReceipt, systemPrintBusy } from './ThermalReceipt';

export type PrinterTransport = 'system' | 'epson_epos';
export type PrinterPreferences = {
  name: string;
  paperWidth: 58 | 80;
  copies: number;
  autoPrint: boolean;
  isDefault: boolean;
  enabled: boolean;
};
export type Printer = PrinterPreferences & {
  id: string;
  siteId: string;
  transport: PrinterTransport;
  address: string | null;
  lastSeenAt: string | null;
  deviceStatus: string | null;
  deviceStatusAt: string | null;
};
export type PrintJob = {
  id: string;
  siteId: string;
  printerId: string;
  saleId: string | null;
  voucherId: string | null;
  requestedBy: string;
  kind: 'receipt' | 'test';
  status: 'queued' | 'printing' | 'confirmed' | 'failed' | 'unknown';
  reprint: boolean;
  paperWidth: 58 | 80;
  copies: number;
  transport: PrinterTransport;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  errorCode: string | null;
};
export type PrintPage = { jobs: PrintJob[]; hasMore: boolean; nextOffset: number | null };
export type VerifyPrinterAccess = () => Promise<unknown>;

const printersPath = '/api/staff/printers';
const jobsPath = '/api/staff/print-jobs';
export const terminalPrintJob = (job: PrintJob) => job.status !== 'queued' && job.status !== 'printing';
export const cashReceiptPaid = (sale: Sale) => sale.payment?.method === 'cash' && sale.payment.evidence === 'agent_attestation'
  && sale.payment.receivedMinor === sale.priceMinor && sale.payment.currency === sale.currency
  && !!sale.payment.confirmedAt;
export const printEligible = (sale: Sale) => sale.delivery === 'paper' && cashReceiptPaid(sale);

export type NativePrintPlatform = 'ios' | 'android';

/** Devices with a PasoFi app that can take a receipt link and print it on a NETUM printer over Bluetooth. */
export function nativePrintPlatform(): NativePrintPlatform | null {
  if (/\b(iPhone|iPad|iPod)\b/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  const hints = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  if (/\bAndroid\b/.test(navigator.userAgent) || hints?.platform === 'Android') return 'android';
  return null;
}

/** The server enables each app separately, because the Android app ships and verifies its link apart from iOS. */
export function nativeReceiptRoute(capabilities: Pick<Capabilities, 'nativeReceiptPrinting' | 'nativeReceiptPrintingAndroid'> | null | undefined) {
  if (capabilities?.nativeReceiptPrinting !== true) return false;
  const platform = nativePrintPlatform();
  return platform === 'ios' || (platform === 'android' && capabilities.nativeReceiptPrintingAndroid === true);
}

export function canPrintWithPasoFi(printer: Pick<Printer, 'transport' | 'paperWidth'>) {
  return nativePrintPlatform() !== null && printer.transport === 'system' && printer.paperWidth === 58;
}

export const printStatus = {
  queued: 'Queued',
  printing: 'Printing',
  confirmed: 'Confirmed by printer',
  failed: 'Failed',
  unknown: 'Unconfirmed',
} as const;

const printErrors: Record<string, string> = {
  print_job_exists: 'This receipt already has a print request. Review its status before trying again.',
  print_job_pending: 'An earlier print request is still in progress. Refresh the print history.',
  print_job_already_started: 'This request already started. Refresh the history and check the printer.',
  print_printer_busy: 'This printer is busy. The job remains queued. Try opening the print dialog again when the printer is free.',
  print_dialog_open: 'Close the current print dialog before opening another.',
  print_response_unverified: 'The print response could not be verified. Check print history. The voucher and original sale are still available.',
  print_job_result_unavailable: 'Check the printer and print history. The browser could not save the print outcome.',
  print_job_not_found: 'This print request is unavailable. Refresh print history and check the receipt.',
  printer_not_available: 'This printer is switched off. Choose Connect under Printer first.',
  printer_not_found: 'This printer is unavailable at the selected site.',
  print_job_not_active: 'This print attempt has ended. Check print history for its outcome.',
  print_voucher_unavailable: 'This voucher is no longer available for printing. Check its state on the private receipt.',
  invalid_printer_settings: 'Check the printer name, paper width and copy count. Epson requires a private IPv4 address.',
};

export function printMessage(error: unknown) {
  const reason = error instanceof Error ? printErrors[error.message] : undefined;
  return reason ?? messageFor(error, 'Printing is unavailable. Check the printer settings or use the on-screen voucher and PDF.');
}

function jsonRequest(method: 'POST' | 'PATCH', payload: unknown, key?: string): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify(payload),
  };
}

export async function listPrinters(siteId: string, signal?: AbortSignal) {
  return (await api<{ printers: Printer[] }>(`${printersPath}?siteId=${encodeURIComponent(siteId)}`, { signal })).printers;
}

export async function listPrintJobs({ siteId, saleId, offset, signal }: { siteId: string; saleId?: string; offset?: number; signal?: AbortSignal }) {
  const filter = new URLSearchParams({ siteId });
  if (saleId) filter.set('saleId', saleId);
  if (offset) filter.set('offset', String(offset));
  return api<PrintPage>(`${jobsPath}?${filter}`, { signal });
}

async function printMutation<T>(path: string, owner: string, operation: string, payload: unknown) {
  const key = mutationIntent(owner, operation, payload);
  try {
    const result = await api<T>(path, jsonRequest('POST', payload, key));
    finishMutation(owner, operation);
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.status < 500 && ![408, 425, 429].includes(error.status)) finishMutation(owner, operation);
    throw error;
  }
}

export function addPrinter(owner: string, printer: PrinterPreferences & { siteId: string; transport: PrinterTransport; address?: string }) {
  return printMutation<{ printer: Printer }>(printersPath, owner, `printer-create:${printer.siteId}`, printer);
}

export function editPrinter(id: string, fields: Partial<PrinterPreferences>) {
  return api<{ printer: Printer }>(`${printersPath}/${id}`, jsonRequest('PATCH', fields));
}

export function removePrinter(id: string) {
  return api<void>(`${printersPath}/${id}`, { method: 'DELETE' });
}

export function enrollPrinter(id: string) {
  return api<{ token: string }>(`${printersPath}/${id}/credentials`, jsonRequest('POST', {}));
}

export async function queuePrint(owner: string, printer: Printer, sale?: Sale, priorJob?: PrintJob) {
  const payload = sale
    ? { kind: 'receipt', printerId: printer.id, saleId: sale.id, reprint: !!priorJob }
    : { kind: 'test', printerId: printer.id };
  const operation = sale ? `print:${sale.id}:${priorJob?.id ?? 'first'}` : `test-print:${printer.id}`;
  const { job } = await printMutation<{ job: PrintJob }>(jobsPath, owner, operation, payload);
  if (!job || job.printerId !== printer.id || job.siteId !== printer.siteId || job.saleId !== (sale?.id ?? null)
    || job.kind !== payload.kind || job.reprint !== !!priorJob) throw new Error('print_response_unverified');
  return job;
}

export async function nativeReceiptLink(job: PrintJob) {
  if (job.status !== 'queued' || !canPrintWithPasoFi(job)) throw new Error('print_job_not_active');
  const { ticket } = await api<{ ticket: string }>(`${jobsPath}/${job.id}/native-handoff`, jsonRequest('POST', {}));
  if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new Error('print_response_unverified');
  const link = new URL('https://hotspot.pasofi.mobile.onesa.eu/native/receipt-print.html');
  link.hash = new URLSearchParams({ ticket }).toString();
  return link.href;
}

export async function openSystemPrint(job: PrintJob, isCurrent: () => boolean) {
  if (job.transport !== 'system' || job.status !== 'queued') return job;
  if (systemPrintBusy()) throw new Error('print_dialog_open');
  if (!isCurrent()) return job;
  const path = `${jobsPath}/${job.id}`;
  const started = await api<{ job: PrintJob; receipt: Receipt | null }>(`${path}/begin`, jsonRequest('POST', {}, crypto.randomUUID()));
  const receipt = started.receipt;
  const matched = started.job?.id === job.id && started.job.status === 'printing' && started.job.transport === 'system'
    && started.job.printerId === job.printerId && started.job.siteId === job.siteId && started.job.saleId === job.saleId
    && started.job.paperWidth === job.paperWidth && started.job.copies === job.copies && started.job.reprint === job.reprint
    && (job.kind === 'test' ? receipt === null
      : receipt && receipt.sale.id === job.saleId && receipt.sale.siteId === job.siteId
      && receipt.voucher.id === job.voucherId && !!receipt.voucher.code && printEligible(receipt.sale));
  const opened = matched && isCurrent() && printThermalReceipt(receipt, job);
  try {
    const { job: updated } = await api<{ job: PrintJob }>(`${path}/result`, jsonRequest('POST', opened
      ? { status: 'unknown', code: 'submission_unverified' }
      : { status: 'failed', code: 'platform_unavailable' }));
    return updated;
  } catch {
    throw new Error('print_job_result_unavailable');
  }
}

export function printJobFeedback(job: PrintJob) {
  if (job.status === 'unknown') return 'Printing is unconfirmed. Check the paper before issuing a duplicate.';
  if (job.status === 'failed') return 'Printing failed. Check the printer or give the customer the on-screen voucher.';
  if (job.status === 'confirmed') return 'The printer confirmed this job.';
  if (job.transport === 'epson_epos') return 'Queued for the site printer. Refresh print history to check its outcome.';
  return 'Print request saved. Open the print dialog to submit it.';
}
