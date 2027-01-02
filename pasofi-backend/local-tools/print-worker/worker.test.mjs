import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { epsonOutcome, privatePrinterAddress, submitEpson } from './epos.mjs';
import { renderPrintElements } from './receipt.mjs';
import { cloudQueue, readWorkerConfig, runPrintOnce, workerConfig } from './worker.mjs';

const printerId = 'c174fd65-db3a-40c1-bc59-43024b619848';
const siteId = 'f7f479d2-56b5-48f5-8938-d33d06906dc8';
const jobId = 'd5188918-4590-4b6c-a956-e52294f7cd8a';
const saleId = 'bd76b3ff-fcf0-47ae-84fa-f24caea74a43';
const voucherId = '8e65eea2-334a-40d1-a538-83813009ecaa';
const agentId = '92ad0bb9-26be-4b4e-9b41-90f07108ba01';
const bearer = 'a'.repeat(64);
const claimToken = 'b'.repeat(64);
const voucher = 'ABCD-EFGH-JKLM-NPQR';
const normalizedVoucher = 'ABCDEFGHJKLMNPQR';
const sampleConfig = {
  printerId, siteId, address: '192.168.10.21', paperWidth: 58,
  tagline: 'More from every connection.', support: '+263 715 092 221',
  timeZone: 'Africa/Harare', tokenFile: join(tmpdir(), 'print-worker-test-bearer'),
};
const config = workerConfig(sampleConfig);

function cashClaim() {
  const soldAt = '2026-03-19T13:56:03.050Z';
  const job = {
    id: jobId, siteId, printerId, saleId, voucherId, kind: 'receipt', paperWidth: 58,
    copies: 1, transport: 'epson_epos', reprint: false, status: 'printing',
  };
  const sale = {
    id: saleId, agentId, siteId, siteName: 'Example & Co <Bench>', bundleId: 'data-3d-2gb-v1',
    allowanceType: 'metered', byteLimit: '2000000000', validitySeconds: 259_200,
    priceMinor: 50, currency: 'USD', soldAt, startBy: '2026-04-18T13:56:03.050Z',
    simulation: false, delivery: 'paper',
    payment: { method: 'cash', evidence: 'agent_attestation', receivedMinor: 50, currency: 'USD', confirmedAt: soldAt, confirmedBy: agentId },
  };
  return { job, receipt: { sale, voucher: { id: voucherId, code: voucher, state: 'valid' } }, claimToken, printer: { id: printerId, address: config.address } };
}

function responseXml(success, status, code = '') {
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>'
    + '<response xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print" success="' + success + '" status="' + status + '" code="' + code + '" battery="0"/>'
    + '</s:Body></s:Envelope>';
}

async function localServer(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

async function readBody(message) {
  const chunks = [];
  for await (const chunk of message) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function epsonOverLoopback(port) {
  return (options, callback) => {
    assert.equal(options.hostname, config.address);
    assert.equal(options.port, 80);
    assert.equal(options.agent, false);
    return request({ ...options, hostname: '127.0.0.1', port }, callback);
  };
}

test('only explicit private IPv4 printer addresses and valid local settings can be used', () => {
  for (const address of ['10.0.0.23', '172.16.0.33', '172.31.0.55', '192.168.13.90']) {
    assert.equal(privatePrinterAddress(address), true);
  }
  for (const address of ['127.0.0.1', '8.8.8.8', '172.32.0.1', '169.254.1.1', '192.168.0.1:80', '10.0.0.01', '::ffff:10.0.0.1', 'printer.local', 'http://10.0.0.1']) {
    assert.equal(privatePrinterAddress(address), false);
    assert.throws(() => workerConfig({ ...sampleConfig, address }), /invalid_configuration/);
  }
  for (const bad of [{ deviceId: 'local_printer&devid=x' }, { paperWidth: 76 }, { tokenFile: 'relative.file' },
    { timeZone: 'Invalid/TimeZone' }, { origin: 'https://other.invalid' }, { support: '' }]) {
    assert.throws(() => workerConfig({ ...sampleConfig, ...bad }), /invalid_configuration/);
  }
  assert.equal(config.deviceId, 'local_printer');
});

test('POSIX config requires a private owner-only regular file', { skip: !process.getuid }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'pasofi-print-worker-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const filename = join(folder, 'worker.json');
  await writeFile(filename, JSON.stringify(sampleConfig), { mode: 0o600 });
  assert.deepEqual(await readWorkerConfig(filename), config);
  const link = join(folder, 'worker-link.json');
  await symlink(filename, link);
  await assert.rejects(readWorkerConfig(link), /configuration_file_unreadable_or_unprotected/);
  await chmod(filename, 0o644);
  await assert.rejects(readWorkerConfig(filename), /configuration_file_unreadable_or_unprotected/);
});

test('58 mm cash receipt prints actual paid terms, private QR and prominent voucher', () => {
  const claim = cashClaim();
  const elements = renderPrintElements(claim.job, claim.receipt, config);
  assert.ok(elements);
  assert.match(elements, />PasoFi&#10;<\/text>/);
  const image = /<image align="center" width="48" height="48">([^<]+)<\/image>/.exec(elements);
  assert.equal(Buffer.from(image[1], 'base64').length, 48 * 48 / 8);
  assert.match(elements, /Example &amp; Co &lt;Bench&gt;/);
  assert.match(elements, /19 Mar 2026 15:56 GMT\+2/);
  assert.match(elements, /Bundle 2 GB/);
  assert.match(elements, /Valid for 3 days/);
  assert.match(elements, /Paid in cash USD 0\.50/);
  assert.match(elements, /Agent 92AD0BB9/);
  assert.ok(elements.includes(saleId));
  assert.match(elements, /width="1" height="3" em="true">ABCD-EFGH-JKLM-NPQR/);
  assert.match(elements, /<symbol [^>]+>https:\/\/hotspot\.pasofi\.mobile\.onesa\.eu\/connect#voucher\?code=ABCDEFGHJKLMNPQR<\/symbol>/);
  assert.match(elements, /Redeem voucher/);
  assert.match(elements, /pasofi\.mobile\.onesa\.eu/);
  assert.match(elements, /Support \+263 715 092 221/);
  assert.doesNotMatch(elements, /DEMO PAYMENT|DUPLICATE RECEIPT/);
  assert.ok(!elements.includes(bearer) && !elements.includes(claimToken));
});

test('80 mm unlimited demo reprint uses the same voucher and makes precisely the declared copies', () => {
  const claim = cashClaim();
  Object.assign(claim.job, { paperWidth: 80, copies: 2, reprint: true });
  Object.assign(claim.receipt.sale, { allowanceType: 'time_only', byteLimit: null, validitySeconds: 18_000, simulation: true });
  claim.receipt.voucher.state = 'redeemed';
  const elements = renderPrintElements(claim.job, claim.receipt, { ...config, paperWidth: 80 });
  assert.match(elements, /Bundle Unlimited data/);
  assert.match(elements, /Valid for 5 hours/);
  assert.match(elements, /DEMO PAYMENT/);
  assert.match(elements, /DUPLICATE RECEIPT/);
  assert.match(elements, /width="2" height="3" em="true">ABCD-EFGH-JKLM-NPQR/);
  assert.equal(elements.match(/<cut type="feed"\/>/g).length, 2);
  assert.equal(elements.split(normalizedVoucher).length - 1, 2);
});

test('a bundle for several phones names the number and the same code, any other receipt stays as it was', () => {
  const printed = (phones, paperWidth = 58) => {
    const claim = cashClaim();
    claim.job.paperWidth = paperWidth;
    if (phones !== undefined) claim.receipt.sale.phones = phones;
    return renderPrintElements(claim.job, claim.receipt, { ...config, paperWidth });
  };
  const today = printed(undefined);
  for (const phones of [1, 0, 6, 2.5, '3', null]) assert.equal(printed(phones), today);
  assert.doesNotMatch(today, /phones|each phone/);
  for (const phones of [2, 3, 4, 5]) for (const paperWidth of [58, 80]) {
    const elements = printed(phones, paperWidth);
    assert.match(elements, new RegExp('Valid for 3 days&#10;</text><text [^>]+>' + phones + ' phones at once&#10;'));
    const words = [...elements.matchAll(/<text [^>]+>([^<]*)&#10;<\/text>/g)].map(match => match[1]);
    // A word is never cut: the narrow roll takes 30 letters a line.
    assert.ok(words.join(' ').includes('Scan the QR or enter the code. Enter the same code on each phone. Keep this code private.'));
    assert.ok(words.filter(line => /phone/.test(line)).every(line => line.length <= (paperWidth === 58 ? 30 : 42)));
  }
});

test('test print has no voucher and the renderer refuses mismatched sale or unpaid data', () => {
  const { job, receipt } = cashClaim();
  const testJob = { ...job, kind: 'test', saleId: null, voucherId: null };
  const elements = renderPrintElements(testJob, null, config);
  assert.match(elements, /Printer test/);
  assert.match(elements, /No sale or voucher/);
  assert.doesNotMatch(elements, /#voucher|<symbol/);
  assert.equal(renderPrintElements(testJob, receipt, config), null);
  assert.equal(renderPrintElements({ ...job, saleId: printerId }, receipt, config), null);
  assert.equal(renderPrintElements({ ...job, voucherId: printerId }, receipt, config), null);
  assert.equal(renderPrintElements(job, { ...receipt, voucher: { ...receipt.voucher, state: 'revoked' } }, config), null);
  assert.equal(renderPrintElements(job, { ...receipt, voucher: { ...receipt.voucher, code: 'ABCDEFGHIJKL1234' } }, config), null);
  receipt.sale.payment.receivedMinor = 49;
  assert.equal(renderPrintElements(job, receipt, config), null);
});

test('Epson acknowledgement differentiates completed, failed and ambiguous outcomes', () => {
  assert.deepEqual(epsonOutcome(responseXml(true, 2)), { status: 'confirmed' });
  assert.deepEqual(epsonOutcome(responseXml(true, 252_641_302)), { status: 'confirmed' });
  assert.deepEqual(epsonOutcome(responseXml(1, 0), 'status'), { status: 'ready' });
  assert.deepEqual(epsonOutcome(responseXml(true, 0)), { status: 'unknown', code: 'submission_unverified' });
  assert.deepEqual(epsonOutcome(responseXml(false, 0, 'Printing')), { status: 'unknown', code: 'submission_unverified' });
  assert.deepEqual(epsonOutcome(responseXml(false, 0, 'EX_TIMEOUT')), { status: 'unknown', code: 'timeout' });
  assert.deepEqual(epsonOutcome(responseXml(false, 524_288)), { status: 'failed', code: 'paper_out' });
  assert.deepEqual(epsonOutcome(responseXml(false, 32, 'EPTR_COVER_OPEN')), { status: 'failed', code: 'cover_open' });
  assert.deepEqual(epsonOutcome(responseXml(false, 8)), { status: 'failed', code: 'offline' });
  assert.deepEqual(epsonOutcome(responseXml(false, 0, 'DeviceNotFound')), { status: 'failed', code: 'configuration_mismatch' });
  assert.deepEqual(epsonOutcome(responseXml(false, 1024)), { status: 'failed', code: 'device_error' });
  for (const invalid of ['<html>success</html>', responseXml(true, 4_294_967_296), responseXml(true, 2).replace('epson-pos.com', 'other.invalid'),
    responseXml(true, 2).replace('success="true"', 'success="true" success="false"'), responseXml(true, 2).slice(0, -4),
    '<!DOCTYPE response [<!ENTITY x SYSTEM "file:///private.txt">]>' + responseXml(true, 2)]) {
    assert.deepEqual(epsonOutcome(invalid), { status: 'unknown', code: 'submission_unverified' });
  }
});

test('spooler enqueue acknowledgement cannot confirm physical completion', () => {
  const header = '<s:Header><parameter xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">'
    + '<devid>local_printer</devid><printjobid>ABC123</printjobid></parameter></s:Header>';
  const spoolerReply = responseXml(true, 2).replace('<s:Body>', header + '<s:Body>');
  assert.deepEqual(epsonOutcome(spoolerReply), { status: 'unknown', code: 'submission_unverified' });
});

test('loopback Epson acknowledgement and retried cloud result submit the receipt exactly once', async t => {
  const claim = cashClaim();
  const receivedPrints = [];
  const printPort = await localServer(t, async (req, res) => {
    receivedPrints.push({ headers: req.headers, url: req.url, body: await readBody(req) });
    res.setHeader('content-type', 'text/xml');
    res.end(responseXml(true, 2));
  });
  const receivedRequests = [];
  const cloudPort = await localServer(t, async (req, res) => {
    const body = JSON.parse(await readBody(req));
    receivedRequests.push({ headers: req.headers, url: req.url, body });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/print-worker/claim') res.end(JSON.stringify(claim));
    else if (receivedRequests.length === 2) {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: 'temporary' }));
    } else res.end(JSON.stringify({ job: { id: jobId, status: 'confirmed', errorCode: null } }));
  });
  const queue = cloudQueue(bearer, {
    fetchImpl: (url, options) => {
      assert.equal(url.origin, 'https://pasofi.mobile.onesa.eu');
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      return fetch(new URL(url.pathname, 'http://127.0.0.1:' + cloudPort), options);
    },
    retryPause: async () => {},
  });
  const outcome = await runPrintOnce(config, queue,
    (local, elements) => submitEpson(local, elements, { requestImpl: epsonOverLoopback(printPort) }));
  assert.deepEqual(outcome, { event: 'job_reported', jobId, status: 'confirmed' });
  assert.equal(receivedPrints.length, 1);
  const [submitted] = receivedPrints;
  assert.equal(submitted.url, '/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000');
  assert.equal(submitted.headers['content-type'], 'text/xml; charset=utf-8');
  assert.equal(submitted.headers.soapaction, '""');
  assert.match(submitted.body, /<s:Envelope xmlns:s="http:\/\/schemas\.xmlsoap\.org\/soap\/envelope\/">/);
  assert.match(submitted.body, /ABCD-EFGH-JKLM-NPQR/);
  assert.ok(!Object.hasOwn(submitted.headers, 'authorization'));
  assert.equal(receivedRequests.length, 3);
  assert.deepEqual(receivedRequests[0].body, {});
  for (const { headers } of receivedRequests) {
    assert.equal(headers.authorization, 'Bearer ' + bearer);
    assert.ok(!Object.hasOwn(headers, 'cookie') && !Object.hasOwn(headers, 'origin'));
  }
  assert.equal(receivedRequests[1].url, '/api/print-worker/jobs/' + jobId + '/result');
  assert.deepEqual(receivedRequests[1].body, { claimToken, status: 'confirmed' });
  assert.deepEqual(receivedRequests[2].body, receivedRequests[1].body);
});

test('local empty status request and unacknowledged submission each send one POST', async t => {
  const received = [];
  const port = await localServer(t, async (req, res) => {
    const body = await readBody(req);
    received.push(body);
    if (body.includes('<cut')) res.destroy();
    else res.end(responseXml(1, 0));
  });
  const requestImpl = epsonOverLoopback(port);
  assert.deepEqual(await submitEpson(config, '', { mode: 'status', requestImpl }), { status: 'ready' });
  assert.match(received[0], /<epos-print xmlns="[^"<>]+"\/>/);
  assert.deepEqual(await submitEpson(config, '<cut type="feed"/>', { requestImpl }), { status: 'unknown', code: 'submission_unverified' });
  assert.equal(received.length, 2);
});

test('absolute request deadline and printer response size limit never produce acknowledgement', async t => {
  let requests = 0;
  const port = await localServer(t, async (req, res) => {
    const body = await readBody(req);
    requests++;
    if (body.includes('overflow')) res.end('X'.repeat(8193));
    // The simulated printer accepts the request and remains silent.
  });
  const requestImpl = epsonOverLoopback(port);
  assert.deepEqual(await submitEpson(config, '<text>overflow</text>', { requestImpl }), { status: 'unknown', code: 'submission_unverified' });
  assert.deepEqual(await submitEpson(config, '<text>silent</text>', { requestImpl, deadlineMs: 250 }), { status: 'unknown', code: 'timeout' });
  assert.equal(requests, 2);
});

test('scope mismatch is reported without dialing and a lost outcome never reruns a printed job', async () => {
  const job = cashClaim();
  job.printer.address = '192.168.10.22';
  let submitCount = 0;
  const submit = async () => { submitCount++; return { status: 'confirmed' }; };
  const wrong = await runPrintOnce(config, {
    claim: async () => job,
    report: async (id, token, result) => {
      assert.equal(id, jobId);
      assert.equal(token, claimToken);
      assert.deepEqual(result, { status: 'failed', code: 'configuration_mismatch' });
    },
  }, submit);
  assert.equal(wrong.code, 'configuration_mismatch');
  assert.equal(submitCount, 0);

  let claims = 0;
  const queue = {
    claim: async () => claims++ === 0 ? cashClaim() : { job: null },
    report: async () => { throw Error('simulated lost result'); },
  };
  assert.deepEqual(await runPrintOnce(config, queue, submit), { event: 'report_unverified', jobId });
  assert.deepEqual(await runPrintOnce(config, queue, submit), { event: 'idle' });
  assert.equal(submitCount, 1);
});

test('a clock advance while claiming prevents a stale job from reaching the printer', async t => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const queue = {
    claim: async () => {
      now += 121_000;
      return cashClaim();
    },
    report: async (id, token, result) => {
      assert.equal(id, jobId);
      assert.equal(token, claimToken);
      assert.deepEqual(result, { status: 'unknown', code: 'timeout' });
    },
  };
  let submissions = 0;
  const outcome = await runPrintOnce(config, queue, async () => { submissions++; });
  assert.deepEqual(outcome, { event: 'job_reported', jobId, status: 'unknown', code: 'timeout' });
  assert.equal(submissions, 0);
});
