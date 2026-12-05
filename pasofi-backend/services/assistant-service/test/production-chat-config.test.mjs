import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const entrypoint = fileURLToPath(new URL('../../../infra/production/entrypoint.mjs', import.meta.url));
// These subprocesses deliberately stop before any database/file/provider access.
// No ambient runtime configuration, credentials or proxy environment is copied.
const base = { APP_ENV: 'production', NODE_ENV: 'production', PAMOFI_SERVICE: 'assistant', PASOFI_ASSISTANT_CHAT_ENABLED: 'true' };

test('production chat requires each explicit protected credential file before startup and refuses raw environment credentials', () => {
  for (const [patch, missing] of [
    [{}, 'PASOFI_ASSISTANT_ONESA_SESSION'],
    [{ PASOFI_ASSISTANT_ONESA_SESSION_FILE: '/nonexistent-fixture/session' }, 'PASOFI_ASSISTANT_ONESA_CSRF'],
    [{ PASOFI_ASSISTANT_ONESA_SESSION: 'synthetic_do_not_echo', PASOFI_ASSISTANT_ONESA_SESSION_FILE: '/nonexistent-fixture/session', PASOFI_ASSISTANT_ONESA_CSRF_FILE: '/nonexistent-fixture/csrf' }, 'PASOFI_ASSISTANT_ONESA_SESSION'],
    [{ PASOFI_ASSISTANT_CHAT_ENABLED: 'false', PASOFI_ASSISTANT_ONESA_CSRF: 'synthetic_do_not_echo' }, 'PASOFI_ASSISTANT_ONESA_CSRF'],
  ]) {
    const result = spawnSync(process.execPath, [entrypoint, 'serve'], { env: { ...base, ...patch }, encoding: 'utf8', timeout: 2000 });
    assert.equal(result.status, 1); assert.equal(result.stdout, '');
    assert.match(result.stderr, new RegExp(`requires a protected ${missing}_FILE`));
    assert.doesNotMatch(result.stderr, /synthetic_do_not_echo/);
  }
});
