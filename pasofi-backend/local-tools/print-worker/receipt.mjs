const publicWebsite = 'pasofi.mobile.onesa.eu';
const qrOrigin = 'https://hotspot.pasofi.mobile.onesa.eu';
const voucherAlphabet = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{16}$/;
const xmlEscapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

// Monochrome raster of the Wi-Fi mark in the web apple-touch icon. Epson uses
// one bit per pixel, most significant bit first, with 1 representing black.
const logoRaster = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAf+AAAAAD//wAAAAf//+AAAB/8P/gAAD+AAfwAAPwAAD8AAfgAAB+AAeAAAAeAAMA//AMAAAD//wAAAAP//8AAAAfwD+AAAA+AAfAAAA8AAPAAAAQAACAAAAAH4AAAAAAf+AAAAAB//gAAAAD+fwAAAADwDwAAAABgBgAAAAAAAAAAAAAAAAAAAAABgAAAAAADwAAAAAADwAAAAAADwAAAAAADwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export function uuid(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

function printable(value) {
  return value.normalize('NFKD').replace(/\p{Mark}+/gu, '').replace(/[^\x20-\x7e]/g, ' ').trim();
}

export function printableText(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength && Boolean(printable(value));
}

function dateValid(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function validPayment(sale) {
  const payment = sale.payment;
  return payment?.method === 'cash' && payment.evidence === 'agent_attestation'
    && payment.receivedMinor === sale.priceMinor && payment.currency === sale.currency
    && payment.confirmedBy === sale.agentId && dateValid(payment.confirmedAt);
}

function validAllowance(sale) {
  if (sale.allowanceType === 'time_only') return sale.byteLimit === null;
  return sale.allowanceType === 'metered' && typeof sale.byteLimit === 'string'
    && /^[1-9][0-9]{0,29}$/.test(sale.byteLimit);
}

function voucherCode(voucher) {
  if (typeof voucher?.code !== 'string' || voucher.code.length > 32) return null;
  const normalized = voucher.code.toUpperCase().replace(/[-\s]/g, '');
  return voucherAlphabet.test(normalized) ? normalized : null;
}

function normalizedReceipt(receipt, siteId) {
  const sale = receipt?.sale;
  const voucher = receipt?.voucher;
  const code = voucherCode(voucher);
  if (!sale || sale.siteId !== siteId || !uuid(sale.id) || !uuid(sale.agentId)
    || sale.delivery !== 'paper'
    || !printableText(sale.siteName, 100) || !printableText(sale.bundleId, 120)
    || typeof sale.simulation !== 'boolean' || !Number.isSafeInteger(sale.priceMinor) || sale.priceMinor <= 0
    || typeof sale.currency !== 'string' || !/^[A-Z]{3}$/.test(sale.currency)
    || !Number.isSafeInteger(sale.validitySeconds) || sale.validitySeconds <= 0
    || !dateValid(sale.soldAt) || !dateValid(sale.startBy) || !validPayment(sale) || !validAllowance(sale)
    || !uuid(voucher?.id) || !['valid', 'redeemed'].includes(voucher.state) || !code) return null;
  return { sale, code };
}

function xml(value) {
  return value.replace(/[&<>"']/g, character => xmlEscapes[character]);
}

function fold(value, width) {
  const words = printable(value).split(/\s+/).flatMap(word => {
    const segments = [];
    for (let index = 0; index < word.length; index += width) segments.push(word.slice(index, index + width));
    return segments;
  });
  const lines = [];
  let line = '';
  for (const word of words) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = '';
    }
    line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  return lines;
}

function text(value, { align = 'left', width = 1, height = 1, bold = false, font = 'font_a' } = {}) {
  return '<text align="' + align + '" font="' + font + '" width="' + width + '" height="' + height
    + '" em="' + bold + '">' + xml(value) + '&#10;</text>';
}

const separator = '<feed line="1"/>';
const cutter = '<cut type="feed"/>';

function duration(seconds) {
  const units = [[86_400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']];
  const parts = [];
  for (const [unit, name] of units) {
    const count = Math.floor(seconds / unit);
    if (count) {
      parts.push(count + ' ' + name + (count === 1 ? '' : 's'));
      seconds %= unit;
    }
  }
  return parts.join(' ');
}

function dataAllowance(sale) {
  if (sale.allowanceType === 'time_only') return 'Unlimited data';
  const bytes = BigInt(sale.byteLimit);
  const [unit, name] = bytes >= 1_000_000_000n ? [1_000_000_000n, 'GB']
    : bytes >= 1_000_000n ? [1_000_000n, 'MB'] : bytes >= 1000n ? [1000n, 'KB'] : [1n, 'bytes'];
  const fraction = unit === 1n ? '' : (bytes % unit).toString().padStart(unit.toString().length - 1, '0').replace(/0+$/, '');
  return (bytes / unit).toString() + (fraction ? '.' + fraction : '') + ' ' + name;
}

// Only a service with several phones per bundle sends the number. A receipt is never refused because of it.
function severalPhones(sale) {
  return Number.isInteger(sale.phones) && sale.phones > 1 && sale.phones <= 5 ? sale.phones : 0;
}

function price(sale) {
  const minor = BigInt(sale.priceMinor);
  return sale.currency + ' ' + minor / 100n + '.' + (minor % 100n).toString().padStart(2, '0');
}

function dateLabel(value, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });
  return formatter.format(new Date(value)).replace(/,/g, '');
}

function heading(tagline, columns) {
  const center = { align: 'center' };
  return '<image align="center" width="48" height="48">' + logoRaster + '</image>'
    + text('PasoFi', { ...center, width: 2, height: 2, bold: true })
    + fold(tagline, columns).map(line => text(line, center)).join('') + separator;
}

function testPrint(job, config, columns) {
  const center = { align: 'center' };
  return heading(config.tagline, columns)
    + text('Printer test', { ...center, bold: true })
    + text('No sale or voucher', center)
    + text(String(job.paperWidth) + ' mm paper', center)
    + text(job.id, { ...center, font: 'font_b' }) + cutter;
}

function voucherReceipt(job, { sale, code }, config, columns) {
  const center = { align: 'center' };
  const lines = value => fold(value, columns).map(line => text(line)).join('');
  const qrUrl = qrOrigin + '/connect#voucher?code=' + encodeURIComponent(code);
  const codeDisplay = code.match(/.{4}/g).join('-');
  const phones = severalPhones(sale);
  const markers = [sale.simulation && 'DEMO PAYMENT', job.reprint && 'DUPLICATE RECEIPT'].filter(Boolean);
  return heading(config.tagline, columns)
    + markers.map(marker => text(marker, { ...center, bold: true })).join('')
    + text('Payment receipt', { ...center, bold: true })
    + lines(sale.siteName)
    + lines('Agent ' + sale.agentId.slice(0, 8).toUpperCase())
    + text('Receipt number') + text(sale.id, { font: 'font_b' })
    + lines(dateLabel(sale.soldAt, config.timeZone))
    + separator
    + lines('Bundle ' + dataAllowance(sale))
    + lines('Valid for ' + duration(sale.validitySeconds))
    + (phones ? lines(phones + ' phones at once') : '')
    + text('Redeem by') + lines(dateLabel(sale.startBy, config.timeZone))
    + text('Paid in cash ' + price(sale), { bold: true })
    + separator
    + text('Voucher code', center)
    + text(codeDisplay, { ...center, width: columns === 30 ? 1 : 2, height: 3, bold: true })
    + separator
    + '<symbol align="center" type="qrcode_model_2" level="level_m" width="5">' + xml(qrUrl) + '</symbol>'
    + separator
    + text('Join PasoFi Wi-Fi.')
    + text('Choose Redeem voucher.')
    + text('Scan the QR or enter the code.')
    + (phones ? lines('Enter the same code on each phone.') : '')
    + text('Keep this code private.')
    + text(publicWebsite, center)
    + fold('Support ' + config.support, columns).map(line => text(line, center)).join('')
    + cutter;
}

export function renderPrintElements(job, receipt, config) {
  if (!uuid(job?.id) || job.siteId !== config.siteId || job.paperWidth !== config.paperWidth
    || ![58, 80].includes(job.paperWidth) || !Number.isInteger(job.copies) || job.copies < 1 || job.copies > 5) return null;
  const columns = job.paperWidth === 58 ? 30 : 42;
  if (job.kind === 'test' && receipt === null && job.saleId === null && job.voucherId === null && job.reprint === false) {
    return testPrint(job, config, columns).repeat(job.copies);
  }
  if (job.kind !== 'receipt' || typeof job.reprint !== 'boolean') return null;
  if (receipt?.sale?.id !== job.saleId || receipt?.voucher?.id !== job.voucherId) return null;
  const normalized = normalizedReceipt(receipt, config.siteId);
  if (!normalized) return null;
  return voucherReceipt(job, normalized, config, columns).repeat(job.copies);
}
