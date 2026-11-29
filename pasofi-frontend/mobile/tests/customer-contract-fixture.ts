export const fixtureCustomerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export function purchaseContext(sites: { id: string; name: string }[]) {
  const selection = sites.length === 1
    ? { status: 'ready', site: sites[0], source: 'sole_qualified_site' }
    : { status: 'unavailable', reason: sites.length ? 'ambiguous_sites' : 'no_qualified_site' };
  return { asOf: new Date().toISOString(), cash: selection, online: selection };
}
export function accountActivity(customerId = fixtureCustomerId) {
  return { customerId, asOf: new Date().toISOString(), scope: 'account', lifetimeAccountedBytes: '0', sessions: [], hasMore: false, nextOffset: null };
}
export function activitySession() {
  const now = new Date().toISOString();
  return { grantId: '11111111-1111-4111-8111-111111111111', siteId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', siteName: 'Synthetic current hotspot', state: 'active', issuedAt: now, closedAt: null, lastAccountingAt: now, chargedBytes: '250000000', connected: true };
}
