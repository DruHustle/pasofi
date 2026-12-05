export type InvoiceSendResult = { state: 'submitted' | 'delivered' | 'failed' | 'unknown' | 'retry'; providerId: string | null; error: string | null; retryAfter?: number };
export type InvoiceEmailInput = { id: string; to: string; from: string; number: string; filename: string; pdf: Buffer };
export interface InvoiceEmailAdapter {
  prepare?(): Promise<void>;
  send(input: InvoiceEmailInput): Promise<InvoiceSendResult>;
  retrieve(id: string): Promise<InvoiceSendResult>;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const invoiceEmailAddress = (value: unknown): boolean => typeof value === 'string' && value.length <= 254 && !/[\x00-\x1f\x7f]/.test(value) && /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(value);
export const invoiceSender = (value: string) => value.length <= 320 && !/[\r\n]/.test(value) && (invoiceEmailAddress(value) || /^[^<>\r\n]{1,60} <[^<>]+>$/.test(value) && invoiceEmailAddress(value.slice(value.indexOf('<') + 1, -1)));
const unknown = (providerId: string | null = null): InvoiceSendResult => ({ state: 'unknown', providerId, error: 'delivery_unconfirmed' });
export async function readEmailJson(response: Response) {
  if (!response.body) throw Error('empty_response');
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  while (true) { const item = await reader.read(); if (item.done) break; size += item.value.length; if (size > 65536) { await reader.cancel(); throw Error('response_too_large'); } chunks.push(item.value); }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid_response');
  return data as Record<string, unknown>;
}

export function validateInvoiceEmail(input: InvoiceEmailInput) {
  if (!uuid.test(input.id) || !invoiceEmailAddress(input.to) || !invoiceSender(input.from) || !/^[A-Z0-9-]{1,80}$/.test(input.number)
    || !/^[A-Za-z0-9-]{1,80}\.pdf$/.test(input.filename) || input.pdf.length > 1048576 || input.pdf.subarray(0, 5).toString() !== '%PDF-') throw Error('invalid_invoice_email');
}

/** Self-contained transactional email; validated invoice number and filename are
 * the only interpolated values. The saved PDF remains the authoritative record.
 * No external images, links, tracking pixels or customer details are introduced. */
function invoiceEmailHtml(input: InvoiceEmailInput): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PasoFi paid invoice</title></head>
<body style="margin:0;padding:0;background:#f2f5fa;color:#17233b;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.55">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f2f5fa">
    <tr><td align="center" style="padding:24px 12px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #dce4ef;border-radius:16px;overflow:hidden;text-align:left">
        <tr><td style="padding:22px 24px;background:#172b52;color:#ffffff;font-size:24px;font-weight:bold;letter-spacing:-0.5px">PasoFi</td></tr>
        <tr><td style="padding:28px 24px">
          <p style="margin:0 0 10px;color:#206241;font-size:14px;font-weight:bold">PAYMENT RECEIVED</p>
          <h1 style="margin:0 0 14px;font-size:26px;line-height:1.25;color:#17233b">Your payment receipt</h1>
          <p style="margin:0 0 20px">Thank you for your payment. Your paid invoice is attached to this email.</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f2f5fa;border:1px solid #dce4ef;border-radius:10px">
            <tr><td style="padding:16px">
              <p style="margin:0 0 4px;color:#48576f;font-size:14px;font-weight:bold">Invoice number</p>
              <p style="margin:0;color:#172b52;font-size:20px;font-weight:bold;overflow-wrap:anywhere;word-break:break-word">${input.number}</p>
            </td></tr>
          </table>
          <h2 style="margin:24px 0 8px;font-size:18px;color:#17233b">Your attached PDF</h2>
          <p style="margin:0 0 8px;color:#172b52;font-weight:bold;overflow-wrap:anywhere;word-break:break-word">${input.filename}</p>
          <p style="margin:0;color:#48576f">Open the attachment to review your purchase and payment details. Save a copy for your records.</p>
        </td></tr>
        <tr><td style="padding:18px 24px;border-top:1px solid #dce4ef;background:#f8fafc;color:#48576f;font-size:13px">This payment record is not a ZIMRA fiscal tax invoice.</td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/** Fixed HTTPS destination; no remote attachment URLs or recipient data in logs. */
export class ResendInvoiceAdapter implements InvoiceEmailAdapter {
  constructor(private readonly apiKey: string, private readonly fetcher: typeof fetch = fetch) {
    if (!apiKey || apiKey.length > 4096 || /[\r\n]/.test(apiKey)) throw Error('invalid_email_configuration');
  }
  async send(input: InvoiceEmailInput): Promise<InvoiceSendResult> {
    validateInvoiceEmail(input);
    try {
      const response = await this.fetcher('https://api.resend.com/emails', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json', 'idempotency-key': `pasofi-invoice/${input.id}` },
        body: JSON.stringify({ from: input.from, to: [input.to], subject: `PasoFi paid invoice ${input.number}`,
          text: `Thank you for your payment. Your PasoFi paid invoice ${input.number} is attached. Keep it for your records. This payment record is not a ZIMRA fiscal tax invoice.`,
          html: invoiceEmailHtml(input),
          attachments: [{ filename: input.filename, content: input.pdf.toString('base64') }],
          tags: [{ name: 'category', value: 'paid-invoice' }],
        }),
      });
      // A rejected rate-limited request may be retried. An ambiguous send may not.
      if (response.status === 429) return { state: 'retry', providerId: null, error: 'provider_rate_limited', retryAfter: Math.max(60, Math.min(86400, Number(response.headers.get('retry-after')) || 3600)) };
      if ([400, 401, 403, 409, 422].includes(response.status)) return { state: 'failed', providerId: null, error: 'provider_rejected' };
      if (response.status !== 200 && response.status !== 201) return unknown();
      const data = await readEmailJson(response);
      return typeof data.id === 'string' && uuid.test(data.id) ? { state: 'submitted', providerId: data.id.toLowerCase(), error: null } : unknown();
    } catch { return unknown(); }
  }
  async retrieve(id: string): Promise<InvoiceSendResult> {
    if (!uuid.test(id)) throw Error('invalid_provider_id');
    try {
      const response = await this.fetcher(`https://api.resend.com/emails/${id}`, { headers: { authorization: `Bearer ${this.apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) return unknown(id);
      const data = await readEmailJson(response);
      if (typeof data.id !== 'string' || data.id.toLowerCase() !== id.toLowerCase()) return unknown(id);
      if (['delivered', 'opened', 'clicked'].includes(String(data.last_event))) return { state: 'delivered', providerId: id, error: null };
      if (['bounced', 'complained', 'failed', 'suppressed', 'canceled'].includes(String(data.last_event))) return { state: 'failed', providerId: id, error: 'provider_delivery_failed' };
      if (['sent', 'queued', 'scheduled', 'delivery_delayed'].includes(String(data.last_event))) return { state: 'submitted', providerId: id, error: null };
      return unknown(id);
    } catch { return unknown(id); }
  }
}
