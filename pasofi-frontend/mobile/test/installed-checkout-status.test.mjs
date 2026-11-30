import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('installed Android checkout observer positions targets clear of fixed app chrome', () => {
  const result = spawnSync('python3', [fileURLToPath(new URL('../scripts/test-installed-checkout-status.py', import.meta.url))], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
});
