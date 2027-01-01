// Example answers of the prepaid service with PASOFI_PHONES_PER_BUNDLE=on. The pages may build on
// them: test/phones-contract.integration.test.mjs compares every field with the running service.
// This window has no connection, and every place of the bundle is taken by other phones.
const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const site = { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Synthetic current hotspot' };

const bundle = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export function allPlacesTaken(now = Date.now()) {
  const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
  const week = 604_800, started = -86_400, asOf = at(0);
  const phones = { allowed: 3, inUse: 3, thisPhone: false };
  const metered = { bundleCount: 1, allowanceBytes: '20000000000', usedBytes: '4250000000', remainingBytes: '15750000000' };
  const none = { bundleCount: 0, allowanceBytes: '0', usedBytes: '0', remainingBytes: '0' };
  // The other phones are all at one site, so a purchase is recorded there. Otherwise it is recorded online.
  const ready = { status: 'ready', site, source: 'network_session' };
  return {
    /** GET /v2/access */
    access: { customerId, entitlements: [{
      id: bundle, bundle_id: 'week', allowance_type: 'metered', byte_limit: '20000000000', consumed_bytes: '4250000000', validity_seconds: week,
      purchased_at: at(-90_000), start_by: at(2_502_000), activated_at: at(started), revoked_at: null, phones: 3, voucher_code: 'ABCD-EFGH-JKMN-PQRS',
    }], hasMore: false, nextOffset: null },
    /** GET /v2/usage. POST /v2/network/credentials answers as usual; the router's page then offers the move. */
    usage: {
      customerId, asOf, totals: metered, active: metered, queued: none, hasUsableAllowance: true, timeOnly: { active: [], queued: [] },
      lifetimeAccountedBytes: '4250000000', reservationOutstandingBytes: '15750000000', lastAccountingAt: at(-20),
      session: null, sessions: [], phones, hold: { active: false, reason: null, since: null }, connectivity: 'none',
      accounting: { expectedIntervalSeconds: 60, staleAfterSeconds: 90, pollAfterSeconds: 5 },
      entitlementUpdates: [{ id: bundle, allowance_type: 'metered', consumed_bytes: '4250000000', activated_at: at(started), revoked_at: null, start_by: at(2_502_000), expires_at: at(started + week) }],
      contractVersion: 2,
    },
    /** GET /v1/network/session */
    session: { customerId, session: null, phones, purchaseContext: { asOf, cash: ready, online: ready } },
    /** GET /v2/usage?view=activity as a guest */
    activity: { customerId, asOf, scope: 'session', availability: 'none', session: null },
  };
}
