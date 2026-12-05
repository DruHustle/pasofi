import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';

// This is an operator-reviewed, server-only consumer endpoint. A request cannot
// select a provider, model, URL, credential or tool. Never follow redirects.
export const ONESA_ORIGIN = 'https://platform.onesa.eu';
export const ONESA_COMPLETIONS = ONESA_ORIGIN + '/api/v1/inference/completions';
export const PROVIDER_DEADLINE_MS = 20_000;
const RESPONSE_LIMIT = 64 * 1024;
export type Message = { role: 'system' | 'user' | 'assistant'; content: string };
export type ProviderRequest = (url: URL, options: RequestOptions, response: (response: IncomingMessage) => void) => ClientRequest;
export type OnesaCredentials = { session: string; csrf: string };
export class ChatUnavailable extends Error { constructor() { super('help_chat_unavailable'); } }
export class ChatRateLimited extends Error {
  constructor(readonly retryAfter: number) { super('help_chat_rate_limited'); }
}

export function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && [...value].length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uD800-\uDFFF]/u.test(value);
}

function credential(value: string | undefined): value is string {
  return typeof value === 'string' && value.length >= 32 && value.length <= 8192 && /^[\x21-\x7e]+$/.test(value) && !/[",;\\]/.test(value);
}

export function configuredCredentials(env: NodeJS.ProcessEnv): OnesaCredentials | null {
  if (env.PASOFI_ASSISTANT_CHAT_ENABLED !== 'true' || env.PASOFI_ASSISTANT_CHAT_QUALIFIED !== 'true' ||
      !credential(env.PASOFI_ASSISTANT_ONESA_SESSION) || !credential(env.PASOFI_ASSISTANT_ONESA_CSRF)) return null;
  // The production entrypoint reads these files. Direct environment credentials
  // are supported only by isolated tests; production deployment uses its guard.
  if (env.APP_ENV === 'production' && (!env.PASOFI_ASSISTANT_ONESA_SESSION_FILE || !env.PASOFI_ASSISTANT_ONESA_CSRF_FILE)) return null;
  return { session: env.PASOFI_ASSISTANT_ONESA_SESSION, csrf: env.PASOFI_ASSISTANT_ONESA_CSRF };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Accept ordinary genuine model text, never a fabricated FAQ response or a
// simulated provider. Related guidance is selected separately by our server.
export function completedAnswer(value: unknown): string {
  if (!record(value) || value.contract_version !== 'onesa-inference-v1' || value.outcome !== 'completed' ||
      !validText(value.text, 4000) || typeof value.request_id !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.request_id) ||
      !record(value.model) || !record(value.usage)) throw new ChatUnavailable();
  const model = value.model;
  if (model.id !== 'default' || !['ollama', 'vllm', 'cloudflare'].includes(String(model.backend)) ||
      model.real_inference !== true || !validText(model.name, 200) || !validText(model.model_identifier, 300) ||
      !Number.isSafeInteger(model.context_tokens) || Number(model.context_tokens) < 1 ||
      !Array.isArray(model.modalities) || model.modalities.length > 8 || !model.modalities.includes('text') ||
      !model.modalities.every(value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)) ||
      ![model.quantization, model.revision].every(value => value === null || validText(value, 300))) throw new ChatUnavailable();
  if (!['prompt_tokens', 'completion_tokens'].every(key => value.usage && record(value.usage) &&
      (value.usage[key] === null || (Number.isSafeInteger(value.usage[key]) && Number(value.usage[key]) >= 0)))) throw new ChatUnavailable();
  return value.text.trim();
}

export function generateAnswer(credentials: OnesaCredentials, messages: readonly Message[], signal: AbortSignal,
  transport: ProviderRequest = httpsRequest, deadlineMs = PROVIDER_DEADLINE_MS): Promise<string> {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > PROVIDER_DEADLINE_MS) throw new ChatUnavailable();
  return new Promise((resolve, reject) => {
    let settled = false, request: ClientRequest | undefined, response: IncomingMessage | undefined;
    const finish = (answer?: string, failure: Error = new ChatUnavailable()) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancelled);
      if (answer === undefined) { request?.destroy(); response?.destroy(); reject(failure); }
      else resolve(answer);
    };
    const cancelled = () => finish();
    const timer = setTimeout(cancelled, deadlineMs);
    timer.unref?.();
    if (signal.aborted) { finish(); return; }
    signal.addEventListener('abort', cancelled, { once: true });
    const body = JSON.stringify({ messages, model_id: 'default' });
    try {
      request = transport(new URL(ONESA_COMPLETIONS), {
        method: 'POST', agent: false, rejectUnauthorized: true,
        headers: { origin: ONESA_ORIGIN, cookie: `onesa_session=${credentials.session}`, 'x-csrf-token': credentials.csrf,
          accept: 'application/json', 'content-type': 'application/json', 'accept-encoding': 'identity',
          'content-length': Buffer.byteLength(body) },
      }, incoming => {
        response = incoming;
        if (incoming.statusCode === 429) {
          const retry = incoming.headers['retry-after'];
          const seconds = typeof retry === 'string' && /^[0-9]{1,6}$/.test(retry) ? Math.max(1, Math.min(300, Number(retry))) : 60;
          finish(undefined, new ChatRateLimited(seconds)); return;
        }
        const length = incoming.headers['content-length'];
        if (incoming.statusCode !== 200 || incoming.headers['set-cookie'] !== undefined ||
            !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(String(incoming.headers['content-type'] ?? '')) ||
            (incoming.headers['content-encoding'] !== undefined && incoming.headers['content-encoding'] !== 'identity') ||
            (length !== undefined && (typeof length !== 'string' || !/^(0|[1-9][0-9]*)$/.test(length) || Number(length) > RESPONSE_LIMIT))) { finish(); return; }
        let size = 0; const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > RESPONSE_LIMIT) { finish(); return; }
          chunks.push(chunk);
        });
        incoming.on('error', () => finish());
        incoming.on('aborted', () => finish());
        incoming.on('end', () => {
          if (settled || (length !== undefined && Number(length) !== size)) { finish(); return; }
          try {
            const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
            const answer = completedAnswer(JSON.parse(decoded));
            // A provider must never reflect the dedicated consumer credentials.
            if (answer.includes(credentials.session) || answer.includes(credentials.csrf)) { finish(); return; }
            finish(answer);
          } catch { finish(); }
        });
      });
      request.on('error', () => finish());
      request.end(body);
    } catch { finish(); }
  });
}
