import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

// Tests own their database. In production the service may only do what role-policies.json
// grants, and a statement outside it fails there for the first time.
test('the service uses only the database rights that production grants it', async () => {
  const policies = JSON.parse(await readFile(new URL('../../../infra/production/role-policies.json', import.meta.url), 'utf8')).identity;
  const source = new URL('../src/', import.meta.url), used = new Set();
  for (const file of (await readdir(source)).filter(name => name.endsWith('.ts') && name !== 'bootstrap-staff.ts')) {
    const code = await readFile(new URL(file, source), 'utf8');
    for (const [, statement, table] of code.matchAll(/\b(DELETE FROM|INSERT INTO|UPDATE)\s+([a-z_]+)(?=[\s(])/g))
      if (Object.hasOwn(policies, table)) used.add(`${statement.split(' ')[0]} ${table}`);
  }
  assert.ok(used.has('INSERT customers') && used.has('UPDATE customer_recovery') && used.has('DELETE customer_onesa_flows'), 'the statements are found');
  const refused = [...used].filter(entry => {
    const [right, table] = entry.split(' ');
    return !policies[table].some(granted => granted === right || granted.startsWith(right + ' ('));
  });
  assert.deepEqual(refused, []);
});
