// Example answers of the prepaid service with PASOFI_PHONES_PER_BUNDLE=on. The pages may build on
// them: test/phones-contract.integration.test.mjs compares every field with the running service.
// This phone is online, and so is one more. The bundle was opened with a 16-character code.
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Synthetic current hotspot' };
const nasId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const grantId = '11111111-1111-4111-8111-111111111111', bundle = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export function thisPhoneOnline(now = Date.now()) {
  const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
  const week = 604_800, started = -86_400, asOf = at(0);
  const phones = { allowed: 3, inUse: 2, thisPhone: true };
  const metered = { bundleCount: 1, allowanceBytes: '20000000000', usedBytes: '4250000000', remainingBytes: '15750000000' };
  const none = { bundleCount: 0, allowanceBytes: '0', usedBytes: '0', remainingBytes: '0' };
  const session = {
    grantId, entitlementId: bundle, siteId: site.id, nasId, state: 'active', issuedAt: at(-3600), deadline: at(82_800),
    lastAccountingAt: at(-30), allowanceType: 'metered', reservedBytes: '16500000000', chargedBytes: '250000000',
    // Never more than the bundle has left: the other phone uses it too.
    reservationOutstandingBytes: '15750000000',
    disconnectRequested: false, accountingAnomaly: false, accountingStale: false, connected: true,
  };
  const ready = { status: 'ready', site, source: 'network_session' };
  return {
    /** GET /v2/access. `returnCode` brings this bundle back, and opens it on another phone. It is missing where no code does. */
    access: { customerId, entitlements: [{
      id: bundle, bundle_id: 'week', allowance_type: 'metered', byte_limit: '20000000000', consumed_bytes: '4250000000', validity_seconds: week,
      purchased_at: at(-90_000), start_by: at(2_502_000), activated_at: at(started), revoked_at: null, phones: 3, returnCode: 'ABCD-EFGH-JKMN-PQRS',
    }], hasMore: false, nextOffset: null },
    /** GET /v2/usage */
    usage: {
      customerId, asOf, totals: metered, active: metered, queued: none, hasUsableAllowance: true, timeOnly: { active: [], queued: [] },
      lifetimeAccountedBytes: '4250000000', reservationOutstandingBytes: '15750000000', lastAccountingAt: at(-20),
      session, sessions: [session], phones, hold: { active: false, reason: null, since: null }, connectivity: 'recent_accounting',
      accounting: { expectedIntervalSeconds: 60, staleAfterSeconds: 90, pollAfterSeconds: 5 },
      entitlementUpdates: [{ id: bundle, allowance_type: 'metered', consumed_bytes: '4250000000', activated_at: at(started), revoked_at: null, start_by: at(2_502_000), expires_at: at(started + week) }],
      contractVersion: 2,
    },
    /** GET /v1/network/session */
    session: { customerId, session: {
      id: grantId, siteId: site.id, nasId, state: 'active', accountedAt: at(-30), deadline: at(82_800), chargedBytes: '250000000',
      disconnectRequested: false, connected: true, allowanceType: 'metered', accessContractVersion: 2,
    }, phones, purchaseContext: { asOf, cash: ready, online: ready } },
    /** GET /v2/usage?view=activity as a guest. An account gets its history, without connections of other phones on shared bundles. */
    activity: { customerId, asOf, scope: 'session', availability: 'current', session: {
      grantId, siteId: site.id, siteName: site.name, state: 'active', issuedAt: at(-3600), closedAt: null, lastAccountingAt: at(-30), chargedBytes: '250000000', connected: true,
    } },
  };
}
