import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { validUsageSnapshot } from '../src/usage-contract.ts';
import { usageSnapshot, usageCustomerId, usageEntitlementId } from '../tests/usage-fixture.ts';

const timedId = '11111111-1111-4111-8111-111111111111';
const queuedId = '22222222-2222-4222-8222-222222222222';
function mixedUsage() {
  const legacy = usageSnapshot('1000000000');
  const end = new Date(Date.now() + 30 * 86400_000).toISOString();
  const timed = { id: timedId, bundleId: 'unlimited-month-v1', validitySeconds: 2592000, purchasedAt: legacy.asOf,
    startBy: end, activatedAt: legacy.asOf, expiresAt: end, consumedBytes: '184467440737095516160' };
  return { ...legacy, contractVersion: 2, hasUsableAllowance: true,
    lifetimeAccountedBytes: '184467440738095516160',
    timeOnly: { active: [timed], queued: [{ ...timed, id: queuedId, activatedAt: null, expiresAt: null, consumedBytes: '0' }] },
    entitlementUpdates: legacy.entitlementUpdates.map(item => ({ ...item, allowance_type: 'metered' })),
    session: { grantId: timedId, entitlementId: timedId, siteId: queuedId, state: 'active', issuedAt: legacy.asOf,
      deadline: new Date(Date.now() + 3600_000).toISOString(), lastAccountingAt: legacy.asOf,
      allowanceType: 'time_only', reservedBytes: null, reservationOutstandingBytes: null, chargedBytes: timed.consumedBytes,
      disconnectRequested: false, accountingAnomaly: false, accountingStale: false, connected: true },
  };
}
test('web and mobile usage validators stay identical', async () => {
  assert.equal(await readFile(new URL('../src/usage-contract.ts', import.meta.url), 'utf8'),
    await readFile(new URL('../../mobile/src/usage-contract.ts', import.meta.url), 'utf8'));
});
test('legacy metered usage remains valid and cannot masquerade as v2', () => {
  assert.equal(validUsageSnapshot(usageSnapshot(), 1), true);
  assert.equal(validUsageSnapshot(usageSnapshot(), 2), false);
  assert.equal(validUsageSnapshot(mixedUsage(), 1), false);
});
test('mixed usage keeps finite GB totals, independent timed validity and full measured counters', () => {
  const value = mixedUsage();
  assert.equal(validUsageSnapshot(value, 2), true);
  assert.equal(value.customerId, usageCustomerId);
  assert.equal(value.entitlementUpdates[0].id, usageEntitlementId);
  assert.equal(value.totals.allowanceBytes, '5000000000');
  assert.equal(value.totals.remainingBytes, '4000000000');
  assert.equal(value.timeOnly.active[0].expiresAt > value.session.deadline, true);
  assert.equal(BigInt(value.session.chargedBytes) > 2n ** 64n, true);
});
test('v2 rejects unknown allowance modes, fabricated reservations and incomplete timed authority', () => {
  for (const mutate of [
    value => { delete value.contractVersion; },
    value => { delete value.hasUsableAllowance; },
    value => { delete value.timeOnly; },
    value => { value.timeOnly.active[0].consumedBytes = 'Infinity'; },
    value => { value.timeOnly.active[0].expiresAt = null; },
    value => { value.timeOnly.queued[0].activatedAt = value.asOf; },
    value => { value.timeOnly.queued[0].id = timedId; },
    value => { delete value.session.allowanceType; },
    value => { value.session.allowanceType = 'unlimited'; },
    value => { value.session.reservedBytes = '999999999999999'; },
    value => { value.session.reservationOutstandingBytes = '0'; },
    value => { value.entitlementUpdates[0].allowance_type = 'unknown'; },
    value => { delete value.entitlementUpdates[0].allowance_type; },
    value => { value.totals.remainingBytes = null; },
    value => { value.totals.remainingBytes = '5000000000'; },
  ]) {
    const value = mixedUsage(); mutate(value);
    assert.equal(validUsageSnapshot(value, 2), false, String(mutate));
  }
  const metered = mixedUsage();
  metered.session = { ...metered.session, allowanceType: 'metered', reservedBytes: '4000000000', reservationOutstandingBytes: '3000000000' };
  assert.equal(validUsageSnapshot(metered, 2), true);
  metered.session.reservedBytes = null;
  assert.equal(validUsageSnapshot(metered, 2), false);
});
