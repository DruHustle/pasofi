import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  allowanceApiPath, allowanceContractVersion, allowanceDataLabel,
  decodeAllowanceResponse, observeAllowanceCapabilities,
} from '../src/allowance-contract.ts';

test('web and mobile share the scanner, the voucher form and the success mark', async () => {
  for (const name of ['CodeScanner.tsx', 'code-scanner.css', 'VoucherForm.tsx', 'SuccessMark.tsx', 'success-mark.css'])
    assert.equal(await readFile(new URL(`../src/${name}`, import.meta.url), 'utf8'), await readFile(new URL(`../../mobile/src/${name}`, import.meta.url), 'utf8'), name);
});

test('styles that both on-demand workspaces use come with the page itself', async () => {
  const page = await readFile(new URL('../src/main.tsx', import.meta.url), 'utf8');
  for (const name of ['code-scanner.css', 'success-mark.css']) assert.ok(page.includes(`import './${name}';`), name);
});

test('web and mobile share the same explicit allowance and route contract', async () => {
  assert.equal(await readFile(new URL('../src/allowance-contract.ts', import.meta.url), 'utf8'),
    await readFile(new URL('../../mobile/src/allowance-contract.ts', import.meta.url), 'utf8'));
});
test('legacy finite terms normalize without changing the original retry record', () => {
  const raw = { order: { byte_limit: '75000000000' }, quote: { byteLimit: '2000000000' } };
  assert.deepEqual(decodeAllowanceResponse(raw, 1), {
    order: { allowance_type: 'metered', byte_limit: '75000000000' },
    quote: { allowanceType: 'metered', byteLimit: '2000000000' },
  });
  assert.equal(raw.order.allowance_type, undefined);
  assert.equal(raw.quote.allowanceType, undefined);
});
test('null requires explicit time-only mode and v2; unknown or untagged v2 terms fail closed', () => {
  const timed = { products: [{ allowance_type: 'time_only', byte_limit: null }] };
  assert.deepEqual(decodeAllowanceResponse(timed, 2), timed);
  for (const version of [1, 2]) {
    for (const terms of [{ byte_limit: null }, { allowance_type: 'metered', byte_limit: null },
      { allowance_type: 'unlimited', byte_limit: '999999' }, { allowance_type: 'time_only', byte_limit: '999999' },
      { allowanceType: 'time_only', byteLimit: '0' }, { allowanceType: 'metered', byteLimit: 'Infinity' }]) {
      assert.throws(() => decodeAllowanceResponse({ quote: terms }, version), /invalid_allowance_contract/);
    }
  }
  assert.throws(() => decodeAllowanceResponse(timed, 1), /invalid_allowance_contract/);
  assert.throws(() => decodeAllowanceResponse({ byte_limit: '12' }, 2), /invalid_allowance_contract/);
  assert.throws(() => decodeAllowanceResponse({ byteLimit: '12' }, 2), /invalid_allowance_contract/);
});
test('unlimited is textual while finite data retains exact decimal bytes', () => {
  assert.equal(allowanceDataLabel({ allowance_type: 'time_only', byte_limit: null }), 'Unlimited data');
  assert.equal(allowanceDataLabel({ allowanceType: 'time_only', byteLimit: null }), 'Unlimited data');
  assert.equal(allowanceDataLabel({ byte_limit: '2000000000' }), '2 GB');
  assert.equal(allowanceDataLabel({ byteLimit: '9007199254740993' }), '9,007,199.254740993 GB');
});
test('only explicit advertised v2 changes exact commercial routes', () => {
  observeAllowanceCapabilities({ demo: false });
  assert.equal(allowanceContractVersion(), 1);
  assert.equal(allowanceApiPath('/api/bundles'), '/api/bundles');
  observeAllowanceCapabilities({ demo: false, allowanceContractVersion: 2 });
  const id = '11111111-1111-4111-8111-111111111111';
  for (const path of ['/api/bundles', '/api/access?limit=10', '/api/usage?view=activity',
    '/api/orders?requestKey=abcdefghijklmnop', `/api/orders/${id}/status`, '/api/payments/methods',
    `/api/orders/${id}/demo-confirm`, '/api/agent-checkouts/preview', '/api/receipt-pairings', `/api/receipt-pairings/${id}/cancel`,
    '/api/vouchers/redeem', '/api/network/credentials', '/api/staff/inventory', '/api/staff/sales', '/api/staff/sales/search',
    `/api/staff/sales/${id}/receipt`, '/api/admin/inventory/allocations', '/api/admin/inventory/returns', '/api/admin/bundles/unlimited-day-v1']) {
    assert.equal(allowanceApiPath(path), path.replace('/api/', '/api/v2/'));
  }
  for (const path of ['/api/session', '/api/recovery', '/api/handoff/redeem', '/api/onesa/native-session', '/api/onesa/close-account', '/api/onesa/verification-email',
    '/api/customer/invoices', '/api/network/sites', '/api/network/session', '/api/network/disconnect',
    '/api/staff/session', '/api/admin/routers',
    `/api/staff/sales/${id}/resend`, '/api/orders/not-a-uuid/status', '/api/v2/session', '/api/usage/anything']) {
    assert.equal(allowanceApiPath(path), path);
  }
  observeAllowanceCapabilities({ demo: false, allowanceContractVersion: 3 });
  assert.equal(allowanceApiPath('/api/bundles'), '/api/bundles');
});
