import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('both platforms build the same version', () => {
  const gradle = read('android/app/build.gradle'), xcode = read('ios/App/App.xcodeproj/project.pbxproj');
  const name = gradle.match(/versionName "([^"]+)"/)?.[1], build = gradle.match(/versionCode (\d+)/)?.[1];
  assert.match(name, /^\d+\.\d+\.\d+$/);
  assert.deepEqual([...new Set([...xcode.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map(match => match[1]))], [name]);
  assert.deepEqual([...new Set([...xcode.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)].map(match => match[1]))], [build]);
});

test('the Android router help page is bundled, runs no script and leads back into the app', () => {
  const page = read('android/app/src/main/java/onesa/pasofi/RouterLoginPages.java').match(/HELP_PAGE = "([^"]+)"/)[1];
  const html = read('public' + page);
  assert.doesNotMatch(html, /<script|\son\w+=|https?:\/\//i);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /<a href="\/#wifi">Return to PasoFi<\/a>/);
});

test('Android never continues past a certificate error', () => {
  const client = read('android/app/src/main/java/onesa/pasofi/PasoFiWebViewClient.java');
  assert.match(client, /onReceivedSslError/);
  assert.match(client, /handler\.cancel\(\)/);
  assert.doesNotMatch(client, /\.proceed\(/);
});

test('the iOS privacy manifest declares what the account keeps and no tracking', () => {
  const manifest = read('ios/App/App/PrivacyInfo.xcprivacy');
  assert.match(manifest, /<key>NSPrivacyTracking<\/key>\s*<false\/>/);
  const types = [...manifest.matchAll(/<string>NSPrivacyCollectedDataType([A-Z][A-Za-z]+)<\/string>/g)].map(match => match[1]).filter(type => !type.startsWith('Purpose'));
  assert.deepEqual(types.sort(), ['EmailAddress', 'PhoneNumber', 'PurchaseHistory', 'UserID']);
  assert.doesNotMatch(manifest, /<key>NSPrivacyCollectedDataTypeTracking<\/key>\s*<true\/>/);
});

test('iOS names the app PasoFi in its own prompts, such as the sign-in one', () => {
  const plist = read('ios/App/App/Info.plist');
  for (const key of ['CFBundleName', 'CFBundleDisplayName']) assert.match(plist, new RegExp(`<key>${key}</key>\\s*<string>PasoFi</string>`));
});

// Before an existing account opens, the app checks what a guest still holds. A
// read that the installed app refuses would count as a purchase for everyone.
test('both installed apps let the guest purchase check through their request rules', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const check = read('src/guest-purchases.ts');
  const reads = [...check.matchAll(/api(?:Read)?<.+?>\(['`](\/api\/[^'`]+)['`], (?:signal|\{ signal \})\)/g)].map(match => match[1].replace('${order.id}', id));
  // Every read ends with its question, and those of the check repeat themselves on a bad line; none goes past that.
  assert.equal([...check.matchAll(/\/api\//g)].length, reads.length);
  assert.deepEqual([...reads].sort(), ['/api/customer/invoices?limit=100', '/api/customer/invoices?limit=100', '/api/orders', `/api/orders/${id}/status`, '/api/usage', '/api/usage']);
  const swift = read('ios/App/App/CustomerApiPolicy.swift'), java = read('android/app/src/main/java/onesa/pasofi/CustomerApiPolicy.java');
  const uuid = swift.match(/static let uuid = "([^"]+)"/)[1];
  // The rules themselves are string expressions that both languages share with JavaScript.
  const appleRoutes = new Function('uuid', 'return ' + swift.match(/let getPatterns = (\[.+\])/)[1])(uuid).map(rule => new RegExp(`^(?:${rule})$`));
  const androidRules = [...java.matchAll(/if \(method\.equals\("GET"\)\) return ([^;]+);/g)].map(match => new Function('path', 'UUID', 'return ' + match[1]));
  assert.equal(androidRules.length, 2);
  const android = path => androidRules[path.startsWith('/api/v2/') ? 0 : 1]({ equals: value => path === value, matches: rule => new RegExp(rule).test(path) }, uuid);
  // The bundle routes have a second version; receipts have one.
  for (const path of reads.flatMap(path => [path, ...(path.includes('/invoices') ? [] : [path.replace('/api/', '/api/v2/')])])) {
    const [route, query] = path.split('?');
    assert.ok(appleRoutes.some(rule => rule.test(route)), `iOS refuses ${route}`);
    assert.ok(android(route), `Android refuses ${route}`);
    assert.ok(query === undefined || query === 'limit=100', query);
  }
  assert.ok(!appleRoutes.some(rule => rule.test('/api/staff/sales'))); assert.ok(!android('/api/staff/sales'));
  assert.match(swift, /\["\/api\/access", "\/api\/customer\/invoices", "\/api\/usage"\]\.contains\(route\), \["limit", "offset"\]\.contains\(name\)/);
  assert.match(swift, /name == "limit" \? \(1\.\.\.100\)\.contains\(number\)/);
  assert.match(java, /path\.equals\("\/api\/customer\/invoices"\)\) \{ fields\.put\("limit", limit\)/);
  assert.match('100', new RegExp(`^${java.match(/String limit = "([^"]+)"/)[1]}$`));
});
