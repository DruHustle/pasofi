import type { Page } from '@playwright/test';
import { allPlacesTaken } from '../../../pasofi-backend/services/prepaid-access-service/test/fixtures/phones-contract/all-places-taken';
import { nextForFive } from '../../../pasofi-backend/services/prepaid-access-service/test/fixtures/phones-contract/next-for-five';
import { placeFree } from '../../../pasofi-backend/services/prepaid-access-service/test/fixtures/phones-contract/place-free';
import { thisPhoneOnline } from '../../../pasofi-backend/services/prepaid-access-service/test/fixtures/phones-contract/this-phone-online';
import { accountActivity, purchaseContext } from './customer-contract-fixture';
import { usageSnapshot } from './usage-fixture';
export { allPlacesTaken, nextForFive, placeFree, thisPhoneOnline };

// Synthetic evidence only, and made-up codes. Several phones may use one bundle at once. The pages say so
// while the service sends the number of phones. Without it they keep the words for one phone.
// The answers are the service's own examples, which its tests compare with the running service.
export const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', empty = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', siteId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', nasId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', login = 'https://login.pasofi.mobile.onesa.eu';
type Answers = { access: any; usage: any; session: any; activity: any };
export type Example = () => Answers;

/** The bundles on sale, with the phones the service gives each of them. */
export const onSale = (phones: boolean) => [['mini', '2000000000', 259200, 50, 1], ['flex', '5000000000', 604800, 100, 2], ['week', '20000000000', 604800, 300, 3], ['fortnight', '40000000000', 1209600, 500, 4], ['month-80gb-v1', '80000000000', 2592000, 1000, 5]]
  .map(([id, byte_limit, validity_seconds, price_minor, count]) => ({ id, allowance_type: 'metered', byte_limit, validity_seconds, price_minor, currency: 'USD', ...phones && { phones: count } }))
  .concat([['unlimited-30m-v1', null, 1800, 50, 1], ['unlimited-1h-v1', null, 3600, 75, 1], ['unlimited-5h-v1', null, 18000, 150, 1], ['unlimited-day-v1', null, 86400, 200, 1], ['unlimited-week-v1', null, 604800, 600, 3], ['unlimited-month-v1', null, 2592000, 1500, 5]].map(([id, byte_limit, validity_seconds, price_minor, count]) => ({ id, allowance_type: 'time_only', byte_limit, validity_seconds, price_minor, currency: 'USD', ...phones && { phones: count } })) as any);
/** The same answers from a service that does not know about several phones, or has them switched off. */
export const older = (example: Example): Example => () => JSON.parse(JSON.stringify(example(), (key, value) => key === 'phones' || key === 'returnCode' ? undefined : value));
/** Codes as they are today: each opens a bundle for one phone. */
export const forOnePhone = (example: Example): Example => () => JSON.parse(JSON.stringify(example(), (key, value) => key === 'phones' ? undefined : value));
/** The same with another number of phones. */
export const allowing = (example: Example, allowed: number): Example => () => { const answers = example(), full = answers.usage.phones.inUse === answers.usage.phones.allowed; answers.access.entitlements[0].phones = allowed; Object.assign(answers.usage.phones, { allowed, ...full && { inUse: allowed } }); return answers; };

type Case = { example?: Example | null; guest?: boolean; sells?: boolean; signup?: boolean; redeem?: [object, number] | null; joins?: boolean };
/** The service as one window sees it. Every answer is [body, status]; `state` can be changed while the page is open. */
export function phoneService({ example = null, guest = true, sells = true, signup = true, redeem = null, joins = false }: Case = {}) {
  // `moved`: an account was made for this guest on another phone. Then the session here is over.
  const state = { example, moved: false, who: joins ? empty : customerId, disconnects: [] as unknown[], credentials: [] as unknown[], redeemed: 0 };
  const answer = (url: URL, sent: () => unknown): [body: unknown, status?: number] => {
    const path = url.pathname.replace('/api/v2/', '/api/'), answers = state.who === customerId ? state.example?.() : undefined, site = { id: siteId, name: 'Kuwadzana' };
    if (path === '/api/capabilities') return [{ demo: false, allowanceContractVersion: 2, paymentMode: 'sandbox', paymentCheckout: true, vouchers: true, receiptPairing: true, agentCashPairing: true, staffSales: true, deliverySms: false, networkAccess: true, mobileCookies: false }];
    if (path === '/api/bundles') return [{ products: onSale(sells), candidate: false }];
    if (path === '/api/help') return [{ articles: [] }];
    if (path === '/api/sites') return [{ sites: [site], purchaseContext: purchaseContext([site]) }];
    if (path === '/api/payments/methods') return [{ enabled: true, methods: [{ code: 'STRIPE_CARD', name: 'Card', currency: 'USD', minMinor: 50, maxMinor: 50000 }] }];
    if (path === '/api/onesa/availability') return [{ origin: url.origin, signup }];
    if (path === '/api/network/sites') return [{ accessPoints: [{ nasId, siteId, siteName: 'Kuwadzana', name: 'Shop hotspot', loginUrl: login + '/login' }] }];
    if (state.moved && /^\/api\/(session|orders|usage|access|recovery|customer|vouchers|network\/(session|credentials|disconnect))/.test(path)) return [path === '/api/session' ? { error: 'onesa_sign_in_required', guest: true } : { error: 'not_authenticated' }, 401];
    if (path === '/api/session') return [{ customerId: state.who, guest, email: guest ? undefined : 'customer@example.invalid' }];
    if (path === '/api/orders') return [{ customerId: state.who, orders: [] }];
    if (path === '/api/customer/invoices') return [{ invoices: [], hasMore: false, nextOffset: null }];
    if (path === '/api/recovery/status') return [{ configured: false }];
    if (path === '/api/vouchers/redeem' && redeem) { state.redeemed++; if (redeem[1] === 200) state.who = customerId; return redeem; }
    if (path === '/api/network/disconnect') { state.disconnects.push(sent()); return [{ state: 'disconnect_pending' }, 202]; }
    if (path === '/api/network/credentials') { state.credentials.push(sent()); return [{ siteId, nasId, username: 'private-user', password: 'private-password', expiresAt: new Date(Date.now() + 120_000).toISOString(), loginUrl: login + '/login', accessContractVersion: 2 }]; }
    const activity = url.searchParams.get('view') === 'activity';
    if (path === '/api/access') return [answers?.access ?? { customerId: state.who, entitlements: [], hasMore: false, nextOffset: null }];
    if (path === '/api/network/session') return [answers?.session ?? { customerId: state.who, session: null, purchaseContext: purchaseContext([site]) }];
    if (path === '/api/usage' && answers) return [activity ? answers.activity : answers.usage];
    if (path === '/api/usage' && activity) return [accountActivity(state.who)];
    if (path === '/api/usage') return [{ ...usageSnapshot('0', { customerId: state.who, allowanceBytes: '0' }), contractVersion: 2, hasUsableAllowance: false, timeOnly: { active: [], queued: [] }, entitlementUpdates: [] }];
    return [{ error: 'not_found' }, 404];
  };
  return { state, answer };
}

/** A browser at the hotspot, with that service behind it. */
export async function phone(page: Page, options?: Case) {
  const { state, answer } = phoneService(options), watched = Object.assign(state, { routed: 0 });
  await page.setViewportSize({ width: 390, height: 760 });
  await page.route(login + '/**', async route => {
    if (route.request().resourceType() !== 'document') return route.abort('failed');
    watched.routed++; await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Router</title>' });
  });
  await page.route('**/api/**', route => {
    const [body, status = 200] = answer(new URL(route.request().url()), () => route.request().postDataJSON());
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return watched;
}
