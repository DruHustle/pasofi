import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { phoneCount, phonesAfter, phonesAtOnce } from '../src/bundle-terms.ts';
import { nextPhones, otherPhones, phonesElsewhere, phonesHere } from '../src/phones-in-use.ts';
import { phonesOf, sharedPhones, validUsageSnapshot } from '../src/usage-contract.ts';
import { allPlacesTaken } from '../../../pasofi-backend/services/prepaid-access-service/test/fixtures/phones-contract/all-places-taken.ts';
import { nextForFive } from '../../../pasofi-backend/services/prepaid-access-service/test/fixtures/phones-contract/next-for-five.ts';
import { placeFree } from '../../../pasofi-backend/services/prepaid-access-service/test/fixtures/phones-contract/place-free.ts';
import { thisPhoneOnline } from '../../../pasofi-backend/services/prepaid-access-service/test/fixtures/phones-contract/this-phone-online.ts';

const examples = { allPlacesTaken, nextForFive, placeFree, thisPhoneOnline };

test('the number of phones is said only when the service sends a real one', () => {
  for (const terms of [null, undefined, {}, { phones: null }, { phones: 0 }, { phones: 1.5 }, { phones: '3' }, { phones: -1 }]) { assert.equal(phoneCount(terms), undefined); assert.equal(phonesAfter(terms), ''); }
  assert.deepEqual([1, 2, 3, 4, 5].map(phonesAtOnce), ['1 phone', '2 phones at once', '3 phones at once', '4 phones at once', '5 phones at once']);
  assert.equal(phonesAfter({ phones: 3 }), ' · 3 phones at once');
});

test('phones in use are read only from a complete answer, and shared means more than one', () => {
  for (const phones of [undefined, null, {}, { allowed: 3 }, { allowed: 0, inUse: 0, thisPhone: false }, { allowed: 3, inUse: -1, thisPhone: false }, { allowed: 3, inUse: 1 }, { allowed: '3', inUse: 1, thisPhone: true }]) assert.equal(phonesOf({ phones }), null);
  assert.equal(phonesOf(null), null);
  assert.deepEqual(phonesOf({ phones: { allowed: 1, inUse: 1, thisPhone: true, next: 5 } }), { allowed: 1, inUse: 1, thisPhone: true, next: 5 });
  // A next bundle for as many phones, or fewer, is nothing to announce.
  for (const next of [1, 3, 'five', null]) assert.deepEqual(phonesOf({ phones: { allowed: 3, inUse: 1, thisPhone: true, next } }), { allowed: 3, inUse: 1, thisPhone: true });
  assert.equal(sharedPhones({ phones: { allowed: 1, inUse: 1, thisPhone: true } }), null);
  assert.equal(sharedPhones({ phones: { allowed: 2, inUse: 0, thisPhone: false } }).allowed, 2);
});

test('the words for this phone, another phone and a full bundle', () => {
  for (const allowed of [2, 3, 4, 5]) {
    assert.equal(phonesHere({ allowed, inUse: 2, thisPhone: true }), `In use on 2 of ${allowed} phones`);
    assert.equal(phonesElsewhere({ allowed, inUse: 0, thisPhone: false }), null);
    const full = phonesElsewhere({ allowed, inUse: allowed, thisPhone: false });
    assert.equal(full.title, `In use on ${allowed} phones`); assert.equal(full.text, 'Tap Connect this phone. The next page lets you move the Wi-Fi here.');
    if (allowed > 2) assert.deepEqual(phonesElsewhere({ allowed, inUse: 1, thisPhone: false }), { full: false, title: `In use on 1 of ${allowed} phones`, text: 'If this phone is already online, you do not need to do anything.' });
  }
  assert.equal(otherPhones({ allowed: 3, inUse: 2, thisPhone: true }), 1); assert.equal(otherPhones({ allowed: 3, inUse: 2, thisPhone: false }), 2); assert.equal(otherPhones({ allowed: 3, inUse: 0, thisPhone: true }), 0);
  assert.equal(nextPhones(5), 'Your next bundle works on 5 phones. It starts when this one ends.');
});

test('the check in the published pages and apps accepts the new answers', () => {
  // This check is the same in every published version, and it refuses a balance it does not understand.
  for (const [name, example] of Object.entries(examples)) {
    const { usage } = example(); assert.ok(usage.phones, name); assert.equal(validUsageSnapshot(usage, 2), true, name);
    const { phones: _, ...before } = usage; assert.equal(validUsageSnapshot(before, 2), true, `${name} without the field`); assert.equal(phonesOf(before), null);
  }
});

test('the old sentences about one phone stand only where the service sends no number of phones', () => {
  // Left: the file. Right: what its line, or the line above, asks first. The policies have their own test.
  const branch = { 'CustomerAccess.tsx': /phonesAfter\(product\) \|\|/, 'MobileApp.tsx': /id: 'devices'/, 'MobileCatalogue.tsx': /some\(phoneCount\)/ };
  const src = new URL('../src/', import.meta.url), found = {};
  for (const file of readdirSync(src).filter(name => /\.tsx?$/.test(name) && !/^(Policies|Staff|Admin)/.test(name))) {
    const lines = readFileSync(new URL(file, src), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (/^\s*(\/\/|\/?\*)/.test(line) || !/\bone at a time\b|\bone (?:device|phone) (?:can be connected )?at a time\b|only one (?:device|phone)|one active connection/i.test(line)) return;
      (found[file] ??= []).push(branch[file]?.test(`${lines[index - 1] ?? ''}\n${line}`) ?? false);
    });
  }
  // Help shows the other answer as soon as a bundle on sale says its number.
  assert.match(readFileSync(new URL('MobileApp.tsx', src), 'utf8'), /severalPhones && 'id' in item && item\.id === 'devices' \? severalDevices : item\.a/);
  assert.deepEqual(found, Object.fromEntries(Object.keys(branch).map(file => [file, [true]])));
});
