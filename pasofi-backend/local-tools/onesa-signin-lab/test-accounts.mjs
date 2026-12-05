#!/usr/bin/env node
// Read-only review of possible QA accounts. An email pattern is not proof of
// ownership: a real customer may use a disposable address. Never delete here.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const disposableDomains = ['euploading.com', 'mailinator.com', 'fldubai.com', 'guerrillamail.com', 'sharklasers.com', 'yopmail.com', 'tempmail.dev', 'mail.tm', 'staff.pamofi.test', 'lab.pasofi.test'];
const testPatterns = [/^pamofi-test-/, /^onesa-auth-check-/, /^pasofi-signup-test-/];

export function isReviewCandidate(user) {
  const email = String(user?.email || '').toLowerCase();
  const parts = email.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1] || /\s/.test(email)) return false;
  const [local, domain] = parts;
  if (domain === 'onesa.eu' || domain.endsWith('.onesa.eu')) return false;
  return disposableDomains.includes(domain) || testPatterns.some(pattern => pattern.test(local));
}

export function reviewAccounts(args, { run = execFileSync, out = console.log, err = console.error } = {}) {
  if (args.length) {
    err('Read-only account review: no options or deletion are supported. Verify exact test-account ownership separately.');
    return 2;
  }
  try {
    const users = [];
    let complete = false;
    for (let page = 0; page < 10; page++) {
      const query = `users?per_page=100&page=${page}&fields=user_id,email,created_at,last_login&include_fields=true`;
      const batch = JSON.parse(run('auth0', ['api', 'get', query], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
      if (!Array.isArray(batch)) throw Error('Invalid listing response');
      users.push(...batch);
      if (batch.length < 100) { complete = true; break; }
    }
    const selected = users.filter(isReviewCandidate);
    out(`${users.length} accounts inspected; ${selected.length} candidates for manual review (not confirmed QA accounts).`);
    if (!complete) out('Listing reached its page limit; inventory may be incomplete.');
    for (const user of selected) out(`  ${JSON.stringify({ id: user.user_id, email: user.email, created: user.created_at, lastLogin: user.last_login })}`);
    out('Nothing deleted. Verify each candidate against an independently retained test creation record.');
    return 0;
  } catch {
    err('Account listing failed. Check the authorized Auth0 CLI session and tenant; no account was changed.');
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = reviewAccounts(process.argv.slice(2));
}
