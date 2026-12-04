import { request } from 'node:http';
import { isIPv4 } from 'node:net';

const soapNamespace = 'http://schemas.xmlsoap.org/soap/envelope/';
const eposNamespace = 'http://www.epson-pos.com/schemas/2011/03/epos-print';
const deviceTimeoutMs = 10_000;
const maxPrinterResponseBytes = 8192;
const unknownSubmission = { status: 'unknown', code: 'submission_unverified' };

export function privatePrinterAddress(address) {
  if (typeof address !== 'string' || !isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168);
}

export function validEpsonDeviceId(deviceId) {
  return typeof deviceId === 'string' && /^[a-zA-Z0-9._-]{1,32}$/.test(deviceId);
}

export function epsonEnvelope(elements) {
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<s:Envelope xmlns:s="' + soapNamespace + '"><s:Body>'
    + '<epos-print xmlns="' + eposNamespace + '"' + (elements ? '>' + elements + '</epos-print>' : '/>')
    + '</s:Body></s:Envelope>';
}

function attributes(source) {
  const parsed = new Map();
  const attribute = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<>&]*)"|'([^'<>&]*)')/y;
  let offset = 0;
  while (source.slice(offset).trim()) {
    attribute.lastIndex = offset;
    const match = attribute.exec(source);
    if (!match || parsed.has(match[1])) return null;
    parsed.set(match[1], match[2] ?? match[3]);
    offset = attribute.lastIndex;
  }
  return parsed;
}

function namespaceKey(prefix) {
  return prefix ? 'xmlns:' + prefix.slice(0, -1) : 'xmlns';
}

// Epson returns one empty response element for direct printing. The optional
// spooler can set the complete bit in an enqueue reply with a populated SOAP
// header, so only responses without job metadata can confirm direct printing.
// XML expansion and external entities are never parsed.
function parseResponse(xml) {
  if (typeof xml !== 'string' || xml.length > maxPrinterResponseBytes) return null;
  const message = xml.replace(/^\s*<\?xml\s+[^?<>]+\?>/, '').trim();
  const envelope = /^(?:<([A-Za-z_][\w.-]*:)?Envelope([^<>]*)>\s*)(?:<\1Header\s*\/\s*>\s*)?<\1Body\s*>([\s\S]*?)<\/\1Body>\s*<\/\1Envelope>$/.exec(message);
  const envelopeAttributes = envelope ? attributes(envelope[2]) : null;
  if (envelope && envelopeAttributes?.get(namespaceKey(envelope[1])) !== soapNamespace) return null;
  const body = envelope ? envelope[3].trim() : message;
  const response = /^<([A-Za-z_][\w.-]*:)?response([^<>]*?)(?:\/\s*>|>\s*<\/\1response\s*>)$/.exec(body);
  if (!response) return null;
  const fields = attributes(response[2]);
  const key = namespaceKey(response[1]);
  if (!fields || fields.has('printjobid') || (fields.get(key) ?? envelopeAttributes?.get(key)) !== eposNamespace) return null;
  const success = fields.get('success');
  const status = fields.get('status');
  if (!/^(?:true|false|1|0)$/.test(success ?? '') || !/^\d{1,10}$/.test(status ?? '')
    || Number(status) > 0xffffffff) return null;
  return { success: success === 'true' || success === '1', status: Number(status), code: fields.get('code') };
}

export function epsonOutcome(xml, mode = 'print') {
  const response = parseResponse(xml);
  if (!response) return unknownSubmission;
  const { success, status, code } = response;
  if (code === 'EX_TIMEOUT') return { status: 'unknown', code: 'timeout' };
  if (code === 'Printing' || code === 'JobNotFound') return unknownSubmission;
  // A direct success can report that the roll reached its end after printing.
  // Current sensor flags do not undo a documented successful completion.
  if (mode === 'print' && success && !code && (status & 0x00000002) && !(status & 0x80000001)) {
    return { status: 'confirmed' };
  }
  if (code === 'EPTR_REC_EMPTY' || (status & 0x00080000)) return { status: 'failed', code: 'paper_out' };
  if (code === 'EPTR_COVER_OPEN' || (status & 0x00000020)) return { status: 'failed', code: 'cover_open' };
  if (status & 0x00000001) return unknownSubmission;
  if (code === 'DeviceNotFound' || code === 'SchemaError') return { status: 'failed', code: 'configuration_mismatch' };
  if (status & 0x00000008) return { status: 'failed', code: 'offline' };
  if (!success || (status & 0x80006c00)) return { status: 'failed', code: 'device_error' };
  if (mode === 'status') return { status: 'ready' };
  return unknownSubmission;
}

// The printer receives one direct, bounded request. Never resend receipt bytes:
// even an empty or interrupted HTTP response can follow a completed print.
export function submitEpson({ address, deviceId }, elements, {
  mode = 'print', requestImpl = request, deadlineMs = 15_000,
} = {}) {
  if (!privatePrinterAddress(address) || !validEpsonDeviceId(deviceId)
    || (mode === 'print' && !elements) || (mode === 'status' && elements)) {
    return Promise.resolve({ status: 'failed', code: 'configuration_mismatch' });
  }
  const body = epsonEnvelope(elements);
  const query = new URLSearchParams({ devid: deviceId, timeout: String(deviceTimeoutMs) });
  return new Promise(resolve => {
    let connected = false;
    const req = requestImpl({
      hostname: address,
      port: 80,
      method: 'POST',
      path: '/cgi-bin/epos/service.cgi?' + query,
      agent: false,
      maxHeaderSize: 8192,
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'SOAPAction': '""',
        'If-Modified-Since': 'Thu, 01 Jan 1970 00:00:00 GMT',
      },
    }, response => {
      if (response.statusCode !== 200) {
        finish(unknownSubmission);
        response.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxPrinterResponseBytes) {
          finish(unknownSubmission);
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.once('aborted', () => finish(unknownSubmission));
      response.once('error', () => finish(unknownSubmission));
      response.once('end', () => finish(epsonOutcome(Buffer.concat(chunks).toString('utf8'), mode)));
    });
    const deadline = setTimeout(() => {
      finish({ status: 'unknown', code: 'timeout' });
      req.destroy();
    }, deadlineMs);
    function finish(outcome) {
      clearTimeout(deadline);
      resolve(outcome);
    }
    req.once('socket', socket => {
      if (socket.connecting) socket.once('connect', () => { connected = true; });
      else connected = true;
    });
    req.once('error', error => {
      const unreachable = ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error.code);
      finish(!connected && unreachable ? { status: 'failed', code: 'offline' } : unknownSubmission);
    });
    req.end(body);
  });
}
