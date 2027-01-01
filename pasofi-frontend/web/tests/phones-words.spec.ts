import { expect, test } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { phonesAtOnce, sameCodeOnEachPhone, severalPhones, termsWithPhones } from '../src/staff/phones';

test('staff pages and paper name the number of phones only when it is more than one', () => {
  const week = { byte_limit: '10000000000' };
  for (const phones of [2, 3, 4, 5]) {
    expect(severalPhones({ phones })).toBe(phones); expect(phonesAtOnce({ phones })).toBe(`${phones} phones at once`);
    expect(sameCodeOnEachPhone({ phones })).toBe('Enter the same code on each phone.'); expect(termsWithPhones({ ...week, phones }, 604800)).toBe(`10 GB · 7 days · ${phones} phones at once`);
  }
  // One phone, a service without the number, and an answer that is no number of phones.
  for (const phones of [undefined, null, 1, 0, 6, 2.5, '3'] as (number | undefined)[]) {
    expect(severalPhones({ phones })).toBe(0); expect(phonesAtOnce({ phones })).toBe(''); expect(sameCodeOnEachPhone({ phones })).toBe('');
    expect(termsWithPhones({ ...week, phones }, 604800)).toBe('10 GB · 7 days');
  }
});

// A bundle may be for several phones. Rules, help, staff pages and paper must not promise or threaten one phone for everybody.
test('no staff page, rule, help answer or receipt still speaks of one phone at a time', () => {
  const root = new URL('../../../', import.meta.url), staff = 'pasofi-frontend/web/src/staff/', read = (file: string) => readFileSync(new URL(file, root), 'utf8');
  const files = [...readdirSync(new URL(staff, root)).filter(name => /\.tsx?$/.test(name)).map(name => staff + name),
    ...['web', 'mobile'].flatMap(app => ['Policies.tsx', 'PolicyHelp.ts', 'HelpChat.tsx', 'help-chat.ts'].map(name => `pasofi-frontend/${app}/src/${name}`)),
    'pasofi-backend/services/assistant-service/src/help.ts', 'pasofi-backend/services/assistant-service/src/help-chat.ts', 'pasofi-backend/local-tools/print-worker/receipt.mjs',
    'pasofi-frontend/mobile/android/app/src/main/java/onesa/pasofi/netum/ReceiptClaim.java', 'pasofi-frontend/mobile/ios/App/App/Netum/PasoFiNativeReceipt.swift'];
  // Comments are not read by customers, and the routers' rule is about adding one device per change.
  const old = files.flatMap(file => read(file).split('\n').filter(line => !/^\s*(\/\/|\/?\*)|one_device_per_change/.test(line))
    .filter(line => /\b(one|only one|single) (active |hotspot |wi-fi )*(phone|device|connection)\b[^.'"]*\b(at a time|at once|per customer|can be (active|connected))|\bone at a time\b/i.test(line)).map(line => `${file}: ${line.trim().slice(0, 200)}`));
  expect(old).toEqual([]);
  for (const app of ['web', 'mobile']) expect(read(`pasofi-frontend/${app}/src/Policies.tsx`)).toContain('Each bundle says how many phones can be online at once. Where it says nothing, it is one. A laptop or tablet counts as a phone.');
});
