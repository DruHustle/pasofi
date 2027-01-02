// Example answers of the prepaid service with PASOFI_PHONES_PER_BUNDLE=on. The pages may build on
// them: test/phones-contract.integration.test.mjs compares every field with the running service.
// A bundle for one phone runs on this phone. The next one works on five. Both were opened with codes.
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Synthetic current hotspot' };
const nasId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const grantId = '11111111-1111-4111-8111-111111111111';
const running = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', next = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export function nextForFive(now = Date.now()) {
  const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
  const threeDays = 259_200, month = 2_592_000, started = -86_400, asOf = at(0);
  const phones = { allowed: 1, inUse: 1, thisPhone: true, next: 5 };
  const active = { bundleCount: 1, allowanceBytes: '2000000000', usedBytes: '500000000', remainingBytes: '1500000000' };
  const queued = { bundleCount: 1, allowanceBytes: '80000000000', usedBytes: '0', remainingBytes: '80000000000' };
  const session = {
    grantId, entitlementId: running, siteId: site.id, nasId, state: 'active', issuedAt: at(-3600), deadline: at(82_800),
    lastAccountingAt: at(-30), allowanceType: 'metered', reservedBytes: '1750000000', chargedBytes: '250000000', reservationOutstandingBytes: '1500000000',
    disconnectRequested: false, accountingAnomaly: false, accountingStale: false, connected: true,
  };
  const ready = { status: 'ready', site, source: 'network_session' };
  return {
    /** GET /v2/access. Every bundle of a guest has the newest code, because only that one is taken. It opens all of them. */
    access: { customerId, entitlements: [{
      id: running, bundle_id: 'mini', allowance_type: 'metered', byte_limit: '2000000000', consumed_bytes: '500000000', validity_seconds: threeDays,
      purchased_at: at(-90_000), start_by: at(2_502_000), activated_at: at(started), revoked_at: null, phones: 1, returnCode: 'TUVW-XYZ2-3456-789A',
    }, {
      id: next, bundle_id: 'month-80gb-v1', allowance_type: 'metered', byte_limit: '80000000000', consumed_bytes: '0', validity_seconds: month,
      purchased_at: at(-7200), start_by: at(2_584_800), activated_at: null, revoked_at: null, phones: 5, returnCode: 'TUVW-XYZ2-3456-789A',
    }], hasMore: false, nextOffset: null },
    /** GET /v2/usage */
    usage: {
      customerId, asOf, totals: { bundleCount: 2, allowanceBytes: '82000000000', usedBytes: '500000000', remainingBytes: '81500000000' }, active, queued,
      hasUsableAllowance: true, timeOnly: { active: [], queued: [] },
      lifetimeAccountedBytes: '500000000', reservationOutstandingBytes: '1500000000', lastAccountingAt: at(-30),
      session, sessions: [session], phones, hold: { active: false, reason: null, since: null }, connectivity: 'recent_accounting',
      accounting: { expectedIntervalSeconds: 60, staleAfterSeconds: 90, pollAfterSeconds: 5 },
      entitlementUpdates: [{ id: running, allowance_type: 'metered', consumed_bytes: '500000000', activated_at: at(started), revoked_at: null, start_by: at(2_502_000), expires_at: at(started + threeDays) }],
      contractVersion: 2,
    },
    /** GET /v1/network/session */
    session: { customerId, session: {
      id: grantId, siteId: site.id, nasId, state: 'active', accountedAt: at(-30), deadline: at(82_800), chargedBytes: '250000000',
      disconnectRequested: false, connected: true, allowanceType: 'metered', accessContractVersion: 2,
    }, phones, purchaseContext: { asOf, cash: ready, online: ready } },
    /** GET /v2/usage?view=activity as a guest */
    activity: { customerId, asOf, scope: 'session', availability: 'current', session: {
      grantId, siteId: site.id, siteName: site.name, state: 'active', issuedAt: at(-3600), closedAt: null, lastAccountingAt: at(-30), chargedBytes: '250000000', connected: true,
    } },
  };
}
