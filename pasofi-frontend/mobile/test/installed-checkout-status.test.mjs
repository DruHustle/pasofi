import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('installed Android checkout observer positions targets clear of fixed app chrome', () => {
  const result = spawnSync('python3', [fileURLToPath(new URL('../scripts/test-installed-checkout-status.py', import.meta.url))], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
});

// The observer runs only against an installed app. Changed wording would stop it there first.
test('the installed Android observer waits for sentences the app still shows on their own', () => {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const observer = read('scripts/installed-checkout-status.py'), account = read('src/CustomerAccess.tsx'), signIn = read('src/OnesaSignIn.tsx');
  assert.match(observer, /locate\("You are not signed in\.", exact=True/); assert.match(observer, /visible\("You are not signed in\.", exact=True\)/);
  assert.match(account, /<p>You are not signed in\.<\/p>/);
  assert.match(observer, /locate\("The sign-up page could not be opened\.", exact=True/);
  const [, button] = observer.match(/ACCOUNT_BUTTON = "([^"]+)"/) ?? [];
  assert.ok(button && read('src/MobileCustomer.tsx').includes('>' + button + '</button>'), 'the account button the observer taps');
  assert.match(signIn, /setMessage\(`The \$\{create \? 'sign-up' : 'sign-in'\} page could not be opened\.`\)/);
});
