import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { leaveGuestKey, notePurchase, purchaseUnderWay } from '../src/purchase-notes.ts';

const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function noteAfter(path, method) {
  const saved = new Map([[leaveGuestKey, id], ['unrelated', 'kept']]);
  globalThis.sessionStorage = { removeItem: key => { saved.delete(key); } };
  try { notePurchase(path, method)(); } finally { delete globalThis.sessionStorage; }
  assert.equal(saved.get('unrelated'), 'kept');
  return saved.has(leaveGuestKey);
}

// "Sign in anyway" gives up what the guest held at that moment, and nothing bought later.
test('"Sign in anyway" ends with every request that can buy, pay for or redeem something', () => {
  for (const path of ['/api/vouchers/redeem', '/api/receipt-pairings', `/api/receipt-pairings/${id}/cancel`, '/api/orders', `/api/orders/${id}/checkout`,
    `/api/orders/${id}/ecocash-code`, `/api/orders/${id}/expire-unused`]) for (const method of ['POST', 'post']) assert.equal(noteAfter(path, method), false, `${method} ${path}`);
});

test('reading, signing in and signing out leave "Sign in anyway" as it is', () => {
  for (const path of ['/api/orders', `/api/orders/${id}/status`, `/api/receipt-pairings/${id}`]) for (const method of [undefined, 'GET', 'get']) assert.equal(noteAfter(path, method), true, `${method} ${path}`);
  for (const [path, method] of [['/api/onesa/native-session', 'POST'], ['/api/session', 'DELETE'], ['/api/session', 'POST'], ['/api/ordersheet', 'POST']]) assert.equal(noteAfter(path, method), true, `${method} ${path}`);
});

test('a phone without tab storage can still buy', () => {
  globalThis.sessionStorage = { removeItem: () => { throw Error('storage is blocked'); } };
  try { assert.doesNotThrow(() => notePurchase('/api/orders', 'POST')()); } finally { delete globalThis.sessionStorage; }
});

test('a purchase counts as under way until its request has an answer', () => {
  const voucher = notePurchase('/api/vouchers/redeem', 'POST'), order = notePurchase('/api/orders', 'POST');
  assert.equal(purchaseUnderWay(), true);
  // The same answer twice counts once.
  voucher(); voucher();
  assert.equal(purchaseUnderWay(), true);
  order();
  assert.equal(purchaseUnderWay(), false);
  notePurchase('/api/orders', 'GET')();
  assert.equal(purchaseUnderWay(), false);
});

test('every buying request in the app passes through that rule before it is sent', () => {
  const api = read('api.ts');
  const body = api.slice(api.indexOf('export async function api<T>'), api.indexOf('const readRetryDelaysMs'));
  assert.ok(body.indexOf('notePurchase(path, init?.method)') > 0 && body.indexOf('notePurchase(path, init?.method)') < body.indexOf('await request<T>('));
  assert.match(body, /await request<T>\(.*\.finally\(answered\);/);
  // The rule reads the plain address, so no screen may write the versioned one itself.
  const customer = read('CustomerAccess.tsx');
  assert.doesNotMatch(customer, /['"`]\/api\/v2\//);
  const buying = [...customer.matchAll(/api(?:<[^(]*>)?\((['`])(\/api\/[^'`]+)\1, \{ method: 'POST'/g)].map(match => match[2].replace(/\$\{[^}]+\}/g, id));
  assert.deepEqual(buying.filter(path => noteAfter(path, 'POST')).sort(), ['/api/agent-checkouts/preview']);
  for (const path of ['/api/vouchers/redeem', '/api/receipt-pairings', '/api/orders', `/api/orders/${id}/checkout`, `/api/orders/${id}/ecocash-code`]) assert.ok(buying.includes(path), path);
});
