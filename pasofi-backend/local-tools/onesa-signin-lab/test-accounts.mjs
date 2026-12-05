#!/usr/bin/env node
// Lists, and on request deletes, throwaway test accounts in the Onesa Auth0
// tenant. Onesa has a single (production) tenant, so any manual sign-up test
// leaves a real account behind; this keeps that tidy.
//   node pasofi-backend/local-tools/onesa-signin-lab/test-accounts.mjs            # list only
//   node pasofi-backend/local-tools/onesa-signin-lab/test-accounts.mjs --delete   # delete the listed accounts
// Uses the logged-in `auth0` CLI. Only accounts on known disposable-mail domains
// or with test-only address patterns are ever selected; @onesa.eu addresses never are.
import { execFileSync } from 'node:child_process';

const disposableDomains = ['euploading.com', 'mailinator.com', 'fldubai.com', 'guerrillamail.com', 'sharklasers.com', 'yopmail.com', 'tempmail.dev', 'mail.tm', 'staff.pamofi.test', 'lab.pasofi.test'];
const testPatterns = [/^pamofi-test-/, /^onesa-auth-check-/, /^pasofi-signup-test-/];
function auth0(args) {
  try { return execFileSync('auth0', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) {
    const reason = String(error.stderr || '');
    if (/session_expired|not logged in|re-authenticate/i.test(reason)) { console.error("The auth0 CLI is not signed in. Run 'auth0 login' and try again."); process.exit(2); }
    throw Error(`auth0 ${args.slice(0, 2).join(' ')} failed: ${reason.trim().slice(0, 300)}`);
  }
}

const users = [];
for (let page = 0; page < 20; page++) {
  const batch = JSON.parse(auth0(['api', 'get', `users?per_page=100&page=${page}&fields=user_id,email,created_at,last_login&include_fields=true`]) || '[]');
  users.push(...batch);
  if (batch.length < 100) break;
}
const selected = users.filter(user => {
  const email = String(user.email || '').toLowerCase(), [local, domain] = email.split('@');
  if (!domain || domain === 'onesa.eu' || domain.endsWith('.onesa.eu')) return false;
  return disposableDomains.includes(domain) || testPatterns.some(pattern => pattern.test(local));
});
console.log(`${users.length} accounts in the tenant; ${selected.length} look like throwaway test accounts.`);
for (const user of selected) console.log(`  ${user.user_id}  ${user.email}  created ${String(user.created_at).slice(0, 10)}  last login ${String(user.last_login || 'never').slice(0, 10)}`);

if (process.argv.includes('--delete') && selected.length) {
  let failed = 0;
  for (const user of selected) {
    try { auth0(['users', 'delete', user.user_id, '--force']); console.log(`deleted ${user.email}`); }
    catch { failed++; console.error(`could not delete ${user.email}`); }
  }
  process.exitCode = failed ? 1 : 0;
} else if (selected.length) {
  console.log('Nothing deleted. Re-run with --delete to remove these accounts.');
}
