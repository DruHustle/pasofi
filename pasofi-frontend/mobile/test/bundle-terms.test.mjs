import test from 'node:test';
import assert from 'node:assert/strict';
import { bundleTerms } from '../src/bundle-terms.ts';

// Customers recognise a bundle by what it gives them, as on the bundle cards,
// never by its internal ID such as "flex" or "month-80gb-v1".
test('metered bundles read as data and validity', () => {
  assert.equal(bundleTerms({ byte_limit: '5000000000' }, 604800), '5 GB · 7 days');
  assert.equal(bundleTerms({ allowance_type: 'metered', byte_limit: '80000000000' }, 2592000), '80 GB · 30 days');
  assert.equal(bundleTerms({ byteLimit: '2000000000' }, 259200), '2 GB · 3 days');
});

test('unlimited bundles read as unlimited data and their time', () => {
  assert.equal(bundleTerms({ allowance_type: 'time_only', byte_limit: null }, 1800), 'Unlimited data · 30 minutes');
  assert.equal(bundleTerms({ allowanceType: 'time_only', byteLimit: null }, 86400), 'Unlimited data · 1 day');
});
