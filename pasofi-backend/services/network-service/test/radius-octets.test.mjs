import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountingOctets } from '../dist/radius-app.js';

const attr = value => ({value:[value]});
const counters = (input, output, inputGigawords = 0, outputGigawords = 0) => ({
  'Acct-Input-Octets':attr(input),'Acct-Input-Gigawords':attr(inputGigawords),
  'Acct-Output-Octets':attr(output),'Acct-Output-Gigawords':attr(outputGigawords),
});

test('Acct-Input is the customer upload and Acct-Output their download (RFC 2866)', () => {
  // G0, 21 Dec 2026, RouterOS 7.25.1 HotSpot: an iPhone App Store download.
  // /ip hotspot active showed bytes-in 588,523 and bytes-out 11,708,394.
  assert.deepEqual(accountingOctets(counters(588523, 11708394), 'Interim-Update'), {upload:588523n, download:11708394n});
  assert.deepEqual(accountingOctets(counters(10, 0, 0, 1), 'Stop'), {upload:10n, download:4294967296n});
  assert.deepEqual(accountingOctets(counters(0xffffffff, 1, 0xffffffff, 2), 'Interim-Update'), {upload:(1n << 64n) - 1n, download:(2n << 32n) + 1n});
});

test('Start carries no usage and interim/stop require both high words', () => {
  assert.deepEqual(accountingOctets({}, 'Start'), {upload:0n, download:0n});
  for (const name of ['Acct-Input-Gigawords', 'Acct-Output-Gigawords', 'Acct-Input-Octets', 'Acct-Output-Octets']) {
    const body = counters(1, 2); delete body[name];
    assert.throws(() => accountingOctets(body, 'Interim-Update'), undefined, name);
  }
  assert.throws(() => accountingOctets(counters(4294967296, 0), 'Stop'));
});
