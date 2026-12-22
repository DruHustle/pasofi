import { test } from 'node:test';
import assert from 'node:assert/strict';
import { radiusCounter, radiusLimit, observe, remainingTimeoutSeconds, rowCounters } from '../dist/accounting.js';
test('large combined grants round-trip and zero cannot mean unlimited', () => {
  for (const n of [4294967296n, 5000000000n, 75000000000n]) {
    const { high, low } = radiusLimit(n);
    assert.equal(radiusCounter(high, low), n);
  }
  assert.deepEqual(radiusLimit(4294967296n), { high: 1n, low: 0n });
  assert.throws(() => radiusLimit(0n));
  assert.throws(() => radiusCounter(0n, 4294967296n));
});
test('combined usage is monotone and regressions retain uncertainty', () => {
  const a = observe({upload:0n,download:0n},{upload:4294967296n,download:50n});
  assert.equal(a.additionalBytes, 4294967346n);
  const duplicate = observe(a.highWater,a.highWater);
  assert.equal(duplicate.additionalBytes,0n);
  const reordered = observe(a.highWater,{upload:2n,download:30n});
  assert.equal(reordered.additionalBytes,0n);
  assert.equal(reordered.uncertain,true);
  assert.deepEqual(reordered.highWater,a.highWater);
  const advanced = observe(reordered.highWater,{upload:4294967300n,download:60n});
  assert.equal(advanced.additionalBytes,14n);
});
test('a grant recorded with reversed labels stays monotonic after the direction fix', () => {
  // G0 grant 9e77f361, 21 Dec 2026: the previous adapter stored bytes-out
  // (sent to the iPhone) as upload. The fixed adapter reports the next
  // Interim in the customer's direction.
  const stored = {upload:11708394n, download:588563n};
  const next = {upload:600000n, download:11800000n};
  const converted = observe(stored, rowCounters(next, true));
  assert.equal(converted.uncertain, false);
  assert.equal(converted.additionalBytes, (11800000n - 11708394n) + (600000n - 588563n));
  assert.deepEqual(converted.highWater, {upload:11800000n, download:600000n});
  // Without the conversion both counters cross over: an anomaly and an overcharge.
  const unconverted = observe(stored, next);
  assert.equal(unconverted.uncertain, true);
  assert.equal(unconverted.additionalBytes, 11800000n - 588563n);
  assert.deepEqual(rowCounters(next, false), next);
  assert.deepEqual(rowCounters(rowCounters(next, true), true), next);
});
test('a replay cannot extend an absolute deadline', () => {
  assert.equal(remainingTimeoutSeconds(200000, 100000, 2), 98);
  assert.equal(remainingTimeoutSeconds(200000, 150000, 2), 48);
  assert.equal(remainingTimeoutSeconds(200000, 199500, 2), 0);
  assert.throws(() => remainingTimeoutSeconds(0,0,-1));
});
