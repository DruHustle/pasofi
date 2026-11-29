import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeaderTrace } from '../src/header-diagnostics.ts';

const values = Array(19).fill(0);

test('bounded trace preserves the first input sequence and exposes any dropped records', () => {
  const trace = createHeaderTrace(2);
  trace.append('READY', values, 1000);
  trace.append('AVATAR_CLICK', values, 1001);
  trace.append('OPEN_ENTER', values, 1002);
  const snapshot = trace.snapshot();
  assert.equal(snapshot.dropped, 1);
  assert.deepEqual(snapshot.rows.map(row => row.slice(0, 3)), [[1, 1000, 'READY'], [2, 1001, 'AVATAR_CLICK']]);
});

test('only fixed kinds and bounded finite numeric fields enter the trace', () => {
  const trace = createHeaderTrace();
  trace.append('private arbitrary text', values);
  trace.append('READY', [...values, 1]);
  trace.append('READY', ['private field value', ...values.slice(1)]);
  trace.append('READY', [NaN, ...values.slice(1)]);
  trace.append('READY', [Infinity, ...values.slice(1)]);
  trace.append('READY', values, 1e16);
  assert.deepEqual(trace.snapshot(), { version: 1, dropped: 0, rows: [] });
  trace.append('POINTERDOWN_C', [2, ...values.slice(1)], 2000.25);
  assert.deepEqual(trace.snapshot().rows, [[1, 2000, 'POINTERDOWN_C', [2, ...values.slice(1)]]]);
});

test('event values and exported snapshots cannot mutate retained first-failure evidence', () => {
  const trace = createHeaderTrace();
  const input = [...values];
  trace.append('READY', input, 1000);
  input[0] = 99;
  const snapshot = trace.snapshot();
  snapshot.rows[0][3][0] = 98;
  snapshot.rows.push([2, 1001, 'AVATAR_CLICK', values]);
  assert.deepEqual(trace.snapshot().rows, [[1, 1000, 'READY', values]]);
});
