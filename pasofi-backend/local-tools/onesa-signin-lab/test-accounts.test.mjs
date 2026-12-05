import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isReviewCandidate, reviewAccounts } from './test-accounts.mjs';

test('email heuristics are only candidates and exclude Onesa and malformed addresses', () => {
  for (const email of ['customer@mailinator.com', 'pasofi-signup-test-123@example.com']) {
    assert.equal(isReviewCandidate({ email }), true);
  }
  for (const email of ['pasofi-signup-test-123@onesa.eu', 'pamofi-test-1@staff.onesa.eu', 'user@@mailinator.com', 'user@ mailinator.com', 'user@example.com']) {
    assert.equal(isReviewCandidate({ email }), false);
  }
});

test('old delete option and every unknown option are rejected before invoking Auth0', () => {
  for (const args of [['--delete'], ['--force'], ['anything']]) {
    assert.equal(reviewAccounts(args, { run() { assert.fail('CLI must not run'); }, err() {} }), 2);
  }
});

test('default mode uses only read requests and reports candidates without deletion', () => {
  const calls = [], output = [];
  const result = reviewAccounts([], {
    run(command, args) {
      calls.push([command, ...args]);
      return JSON.stringify([{ user_id: 'synthetic-1', email: 'real-customer@mailinator.com' }, { user_id: 'synthetic-2', email: 'pamofi-test-1@onesa.eu' }]);
    }, out: line => output.push(line), err: line => assert.fail(line),
  });
  assert.equal(result, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), ['auth0', 'api', 'get']);
  assert.match(output.join('\n'), /not confirmed QA accounts/);
  assert.match(output.join('\n'), /Nothing deleted/);
  assert.doesNotMatch(output.join('\n'), /synthetic-2/);
});

test('listing failures are fail-closed and redact child diagnostics', () => {
  const errors = [];
  assert.equal(reviewAccounts([], { run() { throw Error('sensitive child diagnostic'); }, err: x => errors.push(x) }), 2);
  assert.doesNotMatch(errors.join('\n'), /sensitive child diagnostic/);
});
