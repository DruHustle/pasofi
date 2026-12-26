import { readFile } from 'node:fs/promises';

const policies = JSON.parse(await readFile(new URL('./role-policies.json', import.meta.url), 'utf8'));
// Invoice numbers may advance and be read; runtime cannot rewind them with setval.
const sequencePolicies = { 'prepaid-access': { paid_invoice_number_seq: ['USAGE', 'SELECT'] } };
// Keep multi-column grants table-scoped. The printer endpoint and the job's
// payment, voucher and actor references are immutable after insertion.
const prepaidUpdates = {
  agent_checkouts: 'UPDATE (order_id, claimed_at, stock_state, reserved_at, consumed_at, released_at, fulfilled_charge_id, commission_review, closed_at)',
  receipt_printers: 'UPDATE (name, paper_width, copies, auto_print, is_default, enabled, removed_at, credential_hash, last_seen_at, device_status, device_status_at)',
  receipt_print_jobs: 'UPDATE (status, started_at, lease_expires_at, claim_token_hash, completed_at, error_code)',
  receipt_native_print_handoffs: 'UPDATE (ticket_hash, issued_at, expires_at, claimed_at)',
  agent_stock: 'UPDATE (quantity)',
  // The price, order and wallet shown to the customer never change.
  ecocash_manual_payments: 'UPDATE (state, approval_code, code_key, submissions, submitted_at, not_found_reason, checked_by, checked_at, check_key, received_minor, reversal_kind, reversal_note, reversed_by, reversed_at, reverse_key, updated_at)',
  // A card is sold or voided once; its code, batch and number never change.
  voucher_cards: 'UPDATE (state, sale_id, sold_at, voided_at, voided_by, void_reason)'
};
const identifier = value => { if (!/^[a-z][a-z0-9_]{0,62}$/.test(value)) throw Error('Invalid database identifier.'); return `"${value}"`; };

export async function applyRuntimeGrants(client, { service, owner, runtime }) {
  if (!Object.hasOwn(policies, service)) throw Error('Unknown service grant policy.');
  const policy = { schema_migrations: ['SELECT'], ...policies[service] };
  const actor = (await client.query('SELECT current_user AS name')).rows[0].name;
  if (actor !== owner) throw Error('Migrations and grants must run as the non-login object owner.');
  const tables = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(row => row.tablename);
  if (tables.some(name => !Object.hasOwn(policy, name)) || Object.keys(policy).some(name => !tables.includes(name))) throw Error('Owned schema and reviewed runtime grant manifest differ. Review every new table before releasing.');
  const sequences = (await client.query("SELECT sequencename FROM pg_sequences WHERE schemaname='public'")).rows.map(row => row.sequencename);
  const sequencePolicy = sequencePolicies[service] ?? {};
  if (sequences.some(name => !Object.hasOwn(sequencePolicy, name)) || Object.keys(sequencePolicy).some(name => !sequences.includes(name))) throw Error('Owned sequences and reviewed runtime usage policy differ.');
  await client.query('BEGIN');
  try {
    // Reset grants so this is equally safe after a rollback/forward release.
    await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, ${identifier(runtime)}`);
    // Table-level REVOKE does not remove earlier column-level privileges.
    const columns = (await client.query("SELECT DISTINCT table_name,column_name FROM information_schema.column_privileges WHERE table_schema='public' AND grantee=$1", [runtime])).rows;
    for (const column of columns) {
      const name = identifier(column.column_name);
      await client.query(`REVOKE SELECT (${name}),INSERT (${name}),UPDATE (${name}),REFERENCES (${name}) ON TABLE public.${identifier(column.table_name)} FROM ${identifier(runtime)}`);
    }
    await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, ${identifier(runtime)}`);
    await client.query(`REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM PUBLIC, ${identifier(runtime)}`);
    for (const [table, privileges] of Object.entries(policy)) {
      if (!privileges.length) continue;
      if (privileges.some(value => !/^(SELECT|INSERT|UPDATE|DELETE|UPDATE \((id|request_hash|token_hash|ecocash_reference)\))$/.test(value)
        && !(service === 'prepaid-access' && value === prepaidUpdates[table]))) throw Error('Invalid runtime grant policy.');
      await client.query(`GRANT ${privileges.join(',')} ON TABLE public.${identifier(table)} TO ${identifier(runtime)}`);
    }
    for (const [sequence, privileges] of Object.entries(sequencePolicy)) {
      if (!privileges.length || privileges.some(value => !['USAGE', 'SELECT'].includes(value))) throw Error('Invalid sequence grant policy.');
      await client.query(`GRANT ${privileges.join(',')} ON SEQUENCE public.${identifier(sequence)} TO ${identifier(runtime)}`);
    }
    if (service === 'identity' && (await client.query("SELECT to_regprocedure('public.create_managed_staff_applicant(text,uuid,text)') IS NOT NULL AS present")).rows[0].present) {
      await client.query(`GRANT EXECUTE ON FUNCTION public.create_managed_staff_applicant(text,uuid,text) TO ${identifier(runtime)}`);
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}
