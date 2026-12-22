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
