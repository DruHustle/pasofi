import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const suffixes = { identity: 'identity', 'prepaid-access': 'prepaid_access', network: 'network', notification: 'notification', assistant: 'assistant' };
const ecoCashSecrets = ['ECOCASH_API_PASSWORD', 'ECOCASH_MERCHANT_PIN'];
const assistantSecrets = ['PASOFI_ASSISTANT_ONESA_SESSION', 'PASOFI_ASSISTANT_ONESA_CSRF'];
const secrets = ['INTERNAL_IDENTITY_SECRET', 'SESSION_CREATION_SECRET', 'STAFF_MFA_ENCRYPTION_KEY', 'STAFF_RESET_SMTP_PASSWORD', 'PASOFI_ONESA_CLIENT_SECRET', 'INTERNAL_EVENTS_SECRET', 'INTERNAL_NETWORK_SECRET', 'INTERNAL_DELIVERY_SECRET', 'VOUCHER_DELIVERY_KEYS_JSON', 'RADIUS_CREDENTIAL_KEYS', 'SENDAI_API_KEY', 'RESEND_API_KEY', 'INVOICE_EMAIL_RELAY_SECRET', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', ...ecoCashSecrets, ...assistantSecrets];

const startupSettings = [
  'AGENT_COMMISSION_BPS', 'ALLOWANCE_CONTRACT_V2_ENABLED', 'CASH_APPROVED_SITE_IDS_JSON', 'CASH_CURRENCIES',
  'CASH_CUSTOMER_GO', 'COMMERCE_ENABLED', 'CUSTOMER_NETWORK_ENABLED', 'ECOCASH_CHECKOUT_ENABLED',
  'ECOCASH_MANUAL_ENABLED', 'ECOCASH_MANUAL_HOURS', 'ECOCASH_MANUAL_NAME', 'ECOCASH_MANUAL_NUMBER', 'ECOCASH_MANUAL_SITE_IDS_JSON',
  'ECOCASH_MERCHANT_CREDITS_ENABLED', 'PAYMENTS_ENABLED', 'PAYMENT_MODE', 'PAYMENT_PROVIDER', 'RADIUS_QUALIFIED',
  'ROLE_PREFIX', 'ROUTER_CONTROL_QUALIFIED', 'ROUTER_FLEET_ENABLED', 'ROUTER_FLEET_WRITE_ENABLED', 'SERVICE',
  'SMS_DELIVERY_ENABLED', 'TIME_ONLY_NETWORK_ENABLED', 'TIME_ONLY_NETWORK_SITE_IDS_JSON', 'TIME_ONLY_SALES_ENABLED',
  'TRUST_PROXY_CIDRS', 'VOUCHER_REDEMPTION_WHILE_SALES_PAUSED',
];

class ConfigurationConflict extends Error {}

// Compose mounts this entrypoint on its own. Normalize only the reviewed
// settings before producing the environment expected by the deployed services.
function resolveStartupSettings(env) {
  const resolved = {};
  for (const setting of startupSettings) {
    const canonical = `PASOFI_${setting}`;
    const value = env[canonical];
    if (value === undefined) continue;
    const legacy = `PAMOFI_${setting}`;
    if (env[legacy] !== undefined && env[legacy] !== value) {
      throw new ConfigurationConflict(`Conflicting configuration for ${canonical} and ${legacy}.`);
    }
    resolved[legacy] = value;
  }
  return resolved;
}

async function secretFile(name) {
  const path = process.env[`${name}_FILE`];
  if (!path || process.env[name]) throw Error('Each credential requires only its explicit secret file.');
  const value = (await readFile(path, 'utf8')).replace(/\r?\n$/, '');
  if (!value || value.length > 65536 || value.includes('\0') || /[\r\n]/.test(value)) throw Error('Invalid secret file.');
  return value;
}

async function main() {
  if (process.env.APP_ENV !== 'production' || process.env.NODE_ENV !== 'production') throw Error('Production entrypoint requires explicit production environment.');
  Object.assign(process.env, resolveStartupSettings(process.env));
  const service = process.env.PAMOFI_SERVICE, suffix = suffixes[service], prefix = process.env.PAMOFI_ROLE_PREFIX || 'pamofi';
  if (!suffix || !/^[a-z][a-z0-9_]{0,24}$/.test(prefix)) throw Error('Explicit valid service and database role prefix required.');
  const action = process.argv[2] || 'serve';
  if (!['serve', 'migrate', 'bootstrap-staff'].includes(action) || (action === 'bootstrap-staff' && service !== 'identity')) throw Error('Invalid service action.');
  const migration = action !== 'serve', owner = `${prefix}_${suffix}_owner`, runtime = `${prefix}_${suffix}_runtime`;
  if (service === 'assistant' && !migration) {
    const chatRequested = process.env.PASOFI_ASSISTANT_CHAT_ENABLED === 'true';
    const invalidSecret = assistantSecrets.find(name => Object.hasOwn(process.env, name) ||
      (chatRequested && !process.env[`${name}_FILE`]));
    if (invalidSecret) {
      console.error(`Production AI Help requires a protected ${invalidSecret}_FILE.`);
      process.exitCode = 1;
      return;
    }
  }
  if (service === 'prepaid-access' && !migration) {
    const checkoutRequested = process.env.PAMOFI_ECOCASH_CHECKOUT_ENABLED === 'true';
    const invalidSecret = ecoCashSecrets.find(name => Object.hasOwn(process.env, name) ||
      (checkoutRequested && !process.env[`${name}_FILE`]));
    if (invalidSecret) {
      console.error(`Production EcoCash requires a protected ${invalidSecret}_FILE.`);
      process.exitCode = 1;
      return;
    }
  }
  const url = new URL(await secretFile(migration ? 'MIGRATION_DATABASE_URL' : 'DATABASE_URL'));
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.username !== (migration ? `${prefix}_${suffix}_migrate` : runtime) || url.pathname !== `/${prefix}_${suffix}` || url.search || url.hash || !url.password) throw Error('Database secret does not match the required service role and database.');
  process.env.DATABASE_URL = url.toString();
  delete process.env.PGOPTIONS;
  if (migration) process.env.PGOPTIONS = `-c role=${owner} -c search_path=public`;
  for (const name of secrets) if (process.env[`${name}_FILE`]) process.env[name] = await secretFile(name);
  if (!migration) { await import(pathToFileURL(resolve('dist/server.js')).href); return; }
  if (action === 'bootstrap-staff') {
    const { bootstrapMain } = await import(pathToFileURL(resolve('dist/bootstrap-staff.js')).href);
    await bootstrapMain(process.argv.slice(3));
    return;
  }
  await import(pathToFileURL(resolve('migrate.mjs')).href);
  // Use this service's already locked pg dependency; never import another
  // service's code. The migration module has closed its own connection pool.
  const { Pool } = createRequire(resolve('package.json'))('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000 });
  pool.on('error', () => console.error('Migration grant connection lost.'));
  try {
    const client = await pool.connect();
    try { const { applyRuntimeGrants } = await import('./apply-grants.mjs'); await applyRuntimeGrants(client, { service, owner, runtime }); }
    finally { client.release(); }
  } finally { await pool.end(); }
  console.log(`Migrations and reviewed runtime grants current for ${service}.`);
}
main().catch(error => {
  console.error(error instanceof ConfigurationConflict ? error.message
    : 'Production service startup failed; check explicit configuration, secret file access, migrations and runtime grants.');
  process.exitCode = 1;
});
