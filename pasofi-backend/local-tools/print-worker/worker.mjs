import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { privatePrinterAddress, submitEpson, validEpsonDeviceId } from './epos.mjs';
import { printableText, renderPrintElements, uuid } from './receipt.mjs';

const origin = 'https://pasofi.mobile.onesa.eu';
const maxCloudBytes = 32_768;
const cloudDeadlineMs = 8000;
// Cloud lease is two minutes. Keep time for both the printer and result POSTs
// and abandon a stale claim if the outlet host was suspended.
const submitWindowMs = 60_000;
const claimPath = '/api/print-worker/claim';
const bearerPattern = /^[0-9a-f]{64}$/;
const configFields = new Set(['address', 'deviceId', 'paperWidth', 'printerId', 'siteId', 'support', 'tagline', 'timeZone', 'tokenFile']);
const mismatch = { status: 'failed', code: 'configuration_mismatch' };

class WorkerError extends Error {
  constructor(code, retryable = false) {
    super(code);
    this.code = code;
    this.retryable = retryable;
  }
}

async function privateFile(path, maxBytes, errorCode) {
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(path, flags);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes
        || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
        throw new WorkerError(errorCode);
      }
      const contents = Buffer.alloc(maxBytes + 1);
      let offset = 0;
      while (offset < contents.length) {
        const { bytesRead } = await handle.read(contents, offset, contents.length - offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > maxBytes) throw new WorkerError(errorCode);
      return contents.toString('utf8', 0, offset);
    } finally {
      await handle.close();
    }
  } catch {
    throw new WorkerError(errorCode);
  }
}

export function workerConfig(value) {
  const deviceId = value?.deviceId ?? 'local_printer';
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.keys(value).some(key => !configFields.has(key))
    || !uuid(value.printerId) || !uuid(value.siteId) || !privatePrinterAddress(value.address)
    || !validEpsonDeviceId(deviceId) || ![58, 80].includes(value.paperWidth)
    || !printableText(value.tagline, 120) || !printableText(value.support, 120)
    || typeof value.tokenFile !== 'string' || !isAbsolute(value.tokenFile)
    || typeof value.timeZone !== 'string' || !value.timeZone) throw new WorkerError('invalid_configuration');
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value.timeZone });
  } catch {
    throw new WorkerError('invalid_configuration');
  }
  return { ...value, printerId: value.printerId.toLowerCase(), siteId: value.siteId.toLowerCase(), deviceId };
}

export async function readWorkerConfig(configPath) {
  const data = await privateFile(configPath, 8192, 'configuration_file_unreadable_or_unprotected');
  try {
    return workerConfig(JSON.parse(data));
  } catch {
    throw new WorkerError('invalid_configuration');
  }
}

async function readBearer(path) {
  const value = (await privateFile(path, 256, 'credential_file_unreadable_or_unprotected')).trim();
  if (!bearerPattern.test(value)) throw new WorkerError('invalid_credential');
  return value;
}

async function responseJson(response) {
  if (!response.body) throw new WorkerError('invalid_cloud_response');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxCloudBytes) {
        await reader.cancel();
        throw new WorkerError('invalid_cloud_response');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof WorkerError) throw error;
    throw new WorkerError('cloud_unavailable', true);
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new WorkerError('invalid_cloud_response');
  }
}

export function cloudQueue(bearer, { fetchImpl = fetch, retryPause = sleep } = {}) {
  if (typeof bearer !== 'string' || !bearerPattern.test(bearer)) throw new WorkerError('invalid_credential');
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new WorkerError('cloud_tls_verification_disabled');
  async function post(path, value) {
    let response;
    try {
      response = await fetchImpl(new URL(path, origin), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(value),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(cloudDeadlineMs),
      });
    } catch {
      throw new WorkerError('cloud_unavailable', true);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) throw new WorkerError('cloud_credential_rejected');
      if (response.status === 429 || response.status >= 500) throw new WorkerError('cloud_unavailable', true);
      throw new WorkerError('cloud_request_rejected');
    }
    return responseJson(response);
  }
  return {
    claim: () => post(claimPath, {}),
    async report(jobId, claimToken, outcome) {
      if (!uuid(jobId) || typeof claimToken !== 'string' || !bearerPattern.test(claimToken)) {
        throw new WorkerError('invalid_cloud_response');
      }
      const path = '/api/print-worker/jobs/' + jobId + '/result';
      const report = { claimToken, status: outcome.status, ...(outcome.code && { code: outcome.code }) };
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await post(path, report);
          if (result?.job?.id !== jobId || result.job.status !== outcome.status
            || result.job.errorCode !== (outcome.code ?? null)) throw new WorkerError('invalid_cloud_response');
          return;
        } catch (error) {
          if (!error.retryable || attempt === 2) throw error;
          await retryPause(500 * 2 ** attempt);
        }
      }
    },
  };
}

function prepareJob(claim, config) {
  if (claim.printer?.id !== config.printerId || claim.printer?.address !== config.address
    || claim.job?.printerId !== config.printerId || claim.job?.transport !== 'epson_epos'
    || claim.job?.status !== 'printing') return null;
  return renderPrintElements(claim.job, claim.receipt, config);
}

export async function runPrintOnce(config, queue, submit = submitEpson) {
  const startedAt = Date.now();
  const monotonicStart = performance.now();
  const claim = await queue.claim();
  if (claim?.job === null) return { event: 'idle' };
  const jobId = claim?.job?.id;
  const claimToken = claim?.claimToken;
  if (!uuid(jobId) || typeof claimToken !== 'string' || !bearerPattern.test(claimToken)) {
    throw new WorkerError('invalid_cloud_response');
  }
  const elements = prepareJob(claim, config);
  let outcome = mismatch;
  if (elements) {
    const elapsed = Math.max(Date.now() - startedAt, performance.now() - monotonicStart);
    if (elapsed >= submitWindowMs) {
      outcome = { status: 'unknown', code: 'timeout' };
    } else {
      try {
        outcome = await submit(config, elements);
      } catch {
        outcome = { status: 'unknown', code: 'submission_unverified' };
      }
    }
  }
  try {
    await queue.report(jobId, claimToken, outcome);
  } catch (error) {
    if (error.code === 'cloud_credential_rejected') throw error;
    // The local outcome may differ from the final queue state after a lost
    // acknowledgement. The cloud lease expires to unknown without a resend.
    return { event: 'report_unverified', jobId };
  }
  return { event: 'job_reported', jobId, ...outcome };
}

function log(fields, stream = process.stdout) {
  stream.write(JSON.stringify(fields) + '\n');
}

async function monitor(config, queue) {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  log({ event: 'worker_started' });
  try {
    while (!shutdown.signal.aborted) {
      let interval = 5000;
      try {
        const result = await runPrintOnce(config, queue);
        if (result.event !== 'idle') log(result);
        if (result.event === 'job_reported') interval = 1000;
      } catch (error) {
        if (!(error instanceof WorkerError) || error.code === 'cloud_credential_rejected') throw error;
        log({ event: 'cloud_check_failed', code: error.code }, process.stderr);
        interval = 15_000;
      }
      try {
        await sleep(interval + Math.floor(Math.random() * 1000), undefined, { signal: shutdown.signal });
      } catch (error) {
        if (!shutdown.signal.aborted) throw error;
      }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function main(args) {
  const [configPath, mode] = args;
  if (!configPath || args.length > 2 || (mode !== undefined && !['--once', '--status'].includes(mode))) {
    process.stderr.write('Usage: node worker.mjs /path/to/private-config.json [--once|--status]\n');
    process.exitCode = 2;
    return;
  }
  try {
    const config = await readWorkerConfig(configPath);
    if (mode === '--status') {
      const outcome = await submitEpson(config, '', { mode: 'status' });
      log({ event: 'printer_status', ...outcome });
      if (outcome.status !== 'ready') process.exitCode = 1;
      return;
    }
    const queue = cloudQueue(await readBearer(config.tokenFile));
    if (mode === '--once') {
      const result = await runPrintOnce(config, queue);
      log(result);
      if (result.event !== 'idle' && result.status !== 'confirmed') process.exitCode = 1;
      return;
    }
    await monitor(config, queue);
  } catch (error) {
    log({ event: 'worker_error', code: error instanceof WorkerError ? error.code : 'internal_error' }, process.stderr);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
