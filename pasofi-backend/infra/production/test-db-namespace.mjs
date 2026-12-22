// Disposable rehearsal. Neither the old nor new names can be supplied by callers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const services = {
  identity: 'identity', 'prepaid-access': 'prepaid_access', network: 'network',
  notification: 'notification', assistant: 'assistant',
};
const prepaidPackage = new URL('../../services/prepaid-access-service/package.json', import.meta.url);
const entrypoint = fileURLToPath(new URL('./entrypoint.mjs', import.meta.url));
const namespaceId = randomBytes(8).toString('hex');
const prefixes = { old: `pamofiq_${namespaceId}`, next: `pasofiq_${namespaceId}` };
const password = () => randomBytes(32).toString('hex');
const identifier = value => {
  assert.match(value, /^[a-z][a-z0-9_]{0,62}$/);
  return `"${value}"`;
};
const literalPassword = value => {
  assert.match(value, /^[a-f0-9]{64}$/);
  return `'${value}'`;
};
const nameMap = prefix => Object.fromEntries(Object.entries(services).map(([service, suffix]) => {
  const database = `${prefix}_${suffix}`;
  return [service, { database, owner: `${database}_owner`, migrate: `${database}_migrate`, runtime: `${database}_runtime` }];
}));
const source = nameMap(prefixes.old);
const destination = nameMap(prefixes.next);
const serviceLogins = Object.fromEntries(Object.keys(source).map(service => [service, { migrate: password(), runtime: password() }]));
const bootstrap = { old: `${prefixes.old}_bootstrap`, next: `${prefixes.next}_bootstrap`, password: password() };
const md5 = { old: `${prefixes.old}_md5`, next: `${prefixes.next}_md5`, password: password() };
const credential = (base, database, username, secret) => {
  const url = new URL(base);
  url.pathname = `/${database}`;
  url.username = username;
  url.password = secret;
  return url;
};

function testAdmin() {
  assert.equal(process.argv.length, 2, 'The rehearsal accepts no deployment arguments.');
  assert.equal(process.env.PASOFI_TEST_CONFIRM_ISOLATED, '1', 'Confirm the database is disposable.');
  const url = URL.parse(process.env.PASOFI_TEST_BOOTSTRAP_DATABASE_URL);
  assert.ok(url && ['postgresql:', 'postgres:'].includes(url.protocol) &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    url.port && url.username && !url.search && !url.hash && url.pathname === '/postgres',
  'Use an explicit loopback superuser connection to the disposable postgres database.');
  return url;
}

// Use the production psql script with its checked-in parameters. This test
// handles the script's single database switch while keeping PostgreSQL CLI
// dependencies outside the service packages.
function roleStatements(bootstrapSql, names, secrets) {
  const values = {
    database_name: identifier(names.database), owner_role: identifier(names.owner),
    migration_role: identifier(names.migrate), runtime_role: identifier(names.runtime),
    migration_password: literalPassword(secrets.migrate), runtime_password: literalPassword(secrets.runtime),
  };
  const sql = bootstrapSql.replace(/^--.*$/gm, '').replace(/^\\(?:set ON_ERROR_STOP on|getenv \w+ \w+)$/gm, '');
  const sections = sql.split(/^\\connect :database_name$/m);
  assert.equal(sections.length, 2, 'Expected one database switch in roles.sql.');
  return sections.map(section => {
    const rendered = section.replace(/:(["'])(\w+)\1/g, (_token, _quote, name) => {
      assert.ok(Object.hasOwn(values, name), 'Unexpected variable in roles.sql.');
      return values[name];
    });
    assert.doesNotMatch(rendered, /^\s*\\/m, 'Unexpected psql command in roles.sql.');
    return rendered.split(';').map(statement => statement.trim()).filter(Boolean);
  });
}

const normalizedAcl = column => `(SELECT array_agg(
  concat_ws(':', grantor, grantee, privilege_type, is_grantable)
  ORDER BY grantor,grantee,privilege_type,is_grantable) FROM aclexplode(${column}))`;

async function main() {
  const adminUrl = testAdmin();
  const { Client } = createRequire(prepaidPackage)('pg');
  const bootstrapSql = await readFile(new URL('./roles.sql', import.meta.url), 'utf8');
  const temporary = await mkdtemp(join(tmpdir(), 'pasofi-namespace-rehearsal-'));
  const run = async (url, work, options) => {
    const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 3000,
      host: url.hostname.replace(/^\[|\]$/g, ''), options });
    try { await client.connect(); return await work(client); }
    finally { await client.end(); }
  };
  const withRole = (names, as, service, work, owner = false) => run(
    credential(adminUrl, names.database, names[as], serviceLogins[service][as]), work,
    owner ? `-c role=${names.owner} -c search_path=public` : undefined,
  );
  const migrate = async (service, names, prefix, phase) => {
    const url = credential(adminUrl, names.database, names.migrate, serviceLogins[service].migrate);
    const manifest = join(temporary, `${phase}-${service}`);
    await writeFile(manifest, `${url}\n`, { flag: 'wx', mode: 0o600 });
    const env = {
      ...process.env, APP_ENV: 'production', NODE_ENV: 'production',
      PAMOFI_ROLE_PREFIX: prefix, PAMOFI_SERVICE: service, MIGRATION_DATABASE_URL_FILE: manifest,
    };
    delete env.DATABASE_URL;
    delete env.MIGRATION_DATABASE_URL;
    const result = spawnSync(process.execPath, [entrypoint, 'migrate'], {
      cwd: fileURLToPath(new URL(`../../services/${service}-service/`, import.meta.url)),
      env, encoding: 'utf8', timeout: 35000,
    });
    assert.equal(result.status, 0, `Migration and grant check failed for ${service} during ${phase}.`);
    assert.ok(result.stdout.includes(`Migrations and reviewed runtime grants current for ${service}.`));
  };
  const allDatabases = [...Object.values(source), ...Object.values(destination)].map(item => item.database);
  const allRoles = [...Object.values(source), ...Object.values(destination)].flatMap(({ owner, migrate, runtime }) => [owner, migrate, runtime])
    .concat(bootstrap.old, bootstrap.next, md5.old, md5.next);
  const absent = async (client, databases, roles) => {
    assert.equal((await client.query('SELECT 1 FROM pg_database WHERE datname=ANY($1::name[])', [databases])).rowCount, 0);
    assert.equal((await client.query('SELECT 1 FROM pg_roles WHERE rolname=ANY($1::name[])', [roles])).rowCount, 0);
  };
  const scheme = async (admin, role) => (await admin.query(`SELECT CASE
    WHEN rolpassword LIKE 'SCRAM-SHA-256$%' THEN 'scram' WHEN rolpassword LIKE 'md5%' THEN 'md5'
    WHEN rolpassword IS NULL THEN 'none' ELSE 'unexpected' END AS scheme FROM pg_authid WHERE rolname=$1`, [role])).rows[0]?.scheme;
  const snapshot = async (admin, namespace, bootstrapRole) => {
    const databases = Object.values(namespace).map(item => item.database);
    const roles = Object.values(namespace).flatMap(({ owner, migrate, runtime }) => [owner, migrate, runtime]).concat(bootstrapRole);
    const databaseRows = (await admin.query(`SELECT oid,datdba,datallowconn,datconnlimit,
      ${normalizedAcl('datacl')} AS acl FROM pg_database WHERE datname=ANY($1::name[]) ORDER BY oid`, [databases])).rows;
    const roleRows = (await admin.query(`SELECT oid,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,
      rolreplication,rolconnlimit,rolbypassrls FROM pg_roles WHERE rolname=ANY($1::name[]) ORDER BY oid`, [roles])).rows;
    assert.equal(databaseRows.length, 5);
    assert.equal(roleRows.length, 16);
    const { rows: memberships } = await admin.query(`SELECT * FROM pg_auth_members
      WHERE roleid=ANY($1::oid[]) OR member=ANY($1::oid[]) ORDER BY oid`, [roleRows.map(row => row.oid)]);
    assert.equal(memberships.length, 5, 'Expected one owner membership per migrator.');
    assert.ok(memberships.every(member => member.set_option && !member.inherit_option && !member.admin_option),
      'Expected explicit SET ROLE with no inheritance or admin option.');
    const schemas = {};
    for (const [service, names] of Object.entries(namespace)) {
      schemas[service] = await withRole(names, 'migrate', service, async client => {
        assert.equal((await client.query('SELECT current_user AS owner')).rows[0].owner, names.owner);
        const reads = {
          schemas: `SELECT oid,nspowner,nspname,${normalizedAcl('nspacl')} AS acl FROM pg_namespace
            WHERE nspname IN ('public','namespace_probe') ORDER BY oid`,
          relations: `SELECT r.oid,r.relnamespace,r.relowner,r.relname,r.relkind,${normalizedAcl('relacl')} AS acl
            FROM pg_class r JOIN pg_namespace n ON n.oid=r.relnamespace
            WHERE n.nspname IN ('public','namespace_probe') ORDER BY r.oid`,
          columns: `SELECT a.attrelid,a.attnum,${normalizedAcl('attacl')} AS acl FROM pg_attribute a
            JOIN pg_class r ON r.oid=a.attrelid JOIN pg_namespace n ON n.oid=r.relnamespace
            WHERE n.nspname='public' AND attacl IS NOT NULL ORDER BY a.attrelid,a.attnum`,
          routines: `SELECT p.oid,p.proowner,${normalizedAcl('proacl')} AS acl FROM pg_proc p
            JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' ORDER BY p.oid`,
          defaults: `SELECT oid,defaclrole,defaclnamespace,defaclobjtype,${normalizedAcl('defaclacl')} AS acl
            FROM pg_default_acl ORDER BY oid`,
          ledger: 'SELECT name,checksum,applied_at FROM public.schema_migrations ORDER BY name',
          evidence: 'SELECT * FROM namespace_probe.evidence ORDER BY id',
        };
        const captured = {};
        for (const [name, sql] of Object.entries(reads)) captured[name] = (await client.query(sql)).rows;
        assert.ok(captured.ledger.length);
        assert.equal(captured.evidence.length, 1);
        return captured;
      }, true);
    }
    return { databaseRows, roleRows, memberships, schemas };
  };
  const inspectRuntime = async namespace => {
    for (const [service, names] of Object.entries(namespace)) {
      await withRole(names, 'runtime', service, async client => {
        const proof = await client.query('SELECT current_user AS role, payload FROM namespace_probe.evidence');
        assert.equal(proof.rows[0].role, names.runtime);
        assert.equal(proof.rows[0].payload.service, service);
        await assert.rejects(client.query(`SET ROLE ${identifier(names.owner)}`), { code: '42501' });
        await assert.rejects(client.query('CREATE TEMP TABLE unavailable(id integer)'), { code: '42501' });
      });
      for (const other of Object.values(namespace).filter(item => item !== names)) {
        await assert.rejects(run(credential(adminUrl, other.database, names.runtime, serviceLogins[service].runtime), () => {}),
          { code: '42501' });
      }
    }
  };
  // A closed connection's server process can outlive the close by a moment. The
  // rename itself never waits: it must refuse while anything is connected.
  const drained = async (client, namespace) => {
    const databases = Object.values(namespace).map(item => item.database);
    for (let waited = 0; waited < 5_000; waited += 50) {
      const { rows } = await client.query('SELECT count(*)::int AS total FROM pg_stat_activity WHERE datname=ANY($1::name[])', [databases]);
      if (!rows[0].total) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const rename = async (client, before, after, bootstrapBefore, bootstrapAfter) => {
    const databases = Object.values(before).map(item => item.database);
    const busy = await client.query(`SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname=ANY($1::name[]))
      + (SELECT count(*) FROM pg_prepared_xacts WHERE database=ANY($1::name[])) AS total`, [databases]);
    assert.equal(busy.rows[0].total, '0', 'Drain target sessions and prepared transactions before renaming.');
    await client.query('BEGIN');
    try {
      for (const service of Object.keys(before)) {
        for (const role of ['owner', 'migrate', 'runtime']) {
          await client.query(`ALTER ROLE ${identifier(before[service][role])} RENAME TO ${identifier(after[service][role])}`);
        }
        await client.query(`ALTER DATABASE ${identifier(before[service].database)} RENAME TO ${identifier(after[service].database)}`);
      }
      await client.query(`ALTER ROLE ${identifier(bootstrapBefore)} RENAME TO ${identifier(bootstrapAfter)}`);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  };
  let owned = false;
  try {
    await run(adminUrl, async admin => {
      const { rows: [authority] } = await admin.query("SELECT current_setting('is_superuser') AS superuser, current_setting('server_version_num') AS version");
      assert.equal(authority.superuser, 'on', 'The disposable cluster requires a maintenance superuser.');
      assert.match(authority.version, /^17\d{4}$/, 'Use the production PostgreSQL major version.');
      await absent(admin, allDatabases, allRoles);
      owned = true;
      await admin.query("SET password_encryption='scram-sha-256'");
      await admin.query(`CREATE ROLE ${identifier(bootstrap.old)} LOGIN SUPERUSER PASSWORD ${literalPassword(bootstrap.password)}`);
      const bootstrapLogin = name => credential(adminUrl, 'postgres', name, bootstrap.password);
      await assert.rejects(run(credential(adminUrl, 'postgres', bootstrap.old, password()), () => {}),
        { code: '28P01' }, 'Use password authentication for the disposable cluster.');
      await run(bootstrapLogin(bootstrap.old), async initialAdministrator => {
        await assert.rejects(initialAdministrator.query(`ALTER ROLE ${identifier(bootstrap.old)} RENAME TO ${identifier(bootstrap.next)}`),
          { code: '0A000' });
        await initialAdministrator.query("SET password_encryption='scram-sha-256'");
        for (const [service, names] of Object.entries(source)) {
          const [cluster, schema] = roleStatements(bootstrapSql, names, serviceLogins[service]);
          for (const sql of cluster) await initialAdministrator.query(sql);
          await run(credential(adminUrl, names.database, bootstrap.old, bootstrap.password), async client => {
            for (const sql of schema) await client.query(sql);
          });
          await migrate(service, names, prefixes.old, 'before');
          await withRole(names, 'migrate', service, async client => {
            await client.query('CREATE SCHEMA namespace_probe; CREATE TABLE namespace_probe.evidence(id uuid PRIMARY KEY,payload jsonb NOT NULL)');
            await client.query('INSERT INTO namespace_probe.evidence VALUES ($1,$2)', [randomUUID(), { service, reference: randomUUID() }]);
            await client.query(`GRANT USAGE ON SCHEMA namespace_probe TO ${identifier(names.runtime)};
              GRANT SELECT ON TABLE namespace_probe.evidence TO ${identifier(names.runtime)}`);
          }, true);
        }
      });
      await admin.query("SET password_encryption='md5'");
      await admin.query(`CREATE ROLE ${identifier(md5.old)} LOGIN PASSWORD ${literalPassword(md5.password)}`);
      assert.equal(await scheme(admin, md5.old), 'md5');
      await admin.query(`ALTER ROLE ${identifier(md5.old)} RENAME TO ${identifier(md5.next)}`);
      assert.equal(await scheme(admin, md5.next), 'none');
      await admin.query("SET password_encryption='scram-sha-256'");
      await admin.query(`ALTER ROLE ${identifier(md5.next)} PASSWORD ${literalPassword(md5.password)}`);
      assert.equal(await scheme(admin, md5.next), 'scram');
      await admin.query(`ALTER ROLE ${identifier(md5.next)} RENAME TO ${identifier(md5.old)}`);
      assert.equal(await scheme(admin, md5.old), 'scram');

      const baseline = await snapshot(admin, source, bootstrap.old);
      const phases = [
        { prior: source, namespace: destination, before: bootstrap.old, after: bootstrap.next, prefix: prefixes.next, label: 'forward' },
        { prior: destination, namespace: source, before: bootstrap.next, after: bootstrap.old, prefix: prefixes.old, label: 'rollback' },
      ];
      // The workflow must abort before changing names while a writer is connected.
      await withRole(source.identity, 'runtime', 'identity', () => assert.rejects(
        rename(admin, source, destination, bootstrap.old, bootstrap.next), /Drain target sessions/));
      for (const phase of phases) {
        await drained(admin, phase.prior);
        await rename(admin, phase.prior, phase.namespace, phase.before, phase.after);
        await absent(admin, Object.values(phase.prior).map(item => item.database),
          Object.values(phase.prior).flatMap(({ owner, migrate, runtime }) => [owner, migrate, runtime]).concat(phase.before));
        assert.equal(await scheme(admin, phase.after), 'scram');
        await run(bootstrapLogin(phase.after), async client => {
          assert.equal((await client.query('SELECT current_user AS role')).rows[0].role, phase.after);
        });
        assert.deepEqual(await snapshot(admin, phase.namespace, phase.after), baseline);
        for (const [service, names] of Object.entries(phase.namespace)) await migrate(service, names, phase.prefix, phase.label);
        assert.deepEqual(await snapshot(admin, phase.namespace, phase.after), baseline);
        await inspectRuntime(phase.namespace);
        console.log(`Five-database ${phase.label} passed: OIDs, ownership, grants, migration ledgers, fixture rows and runtime isolation.`);
      }
      console.log('Bootstrap self-rename rejected. SCRAM logins survived both renames. MD5 was cleared and required a SCRAM reset.');
    });
  } finally {
    try {
      if (owned) await run(adminUrl, async admin => {
        for (const database of allDatabases) await admin.query(`DROP DATABASE IF EXISTS ${identifier(database)}`);
        for (const role of allRoles) await admin.query(`DROP ROLE IF EXISTS ${identifier(role)}`);
      });
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
}

main().catch(error => {
  // Avoid printing query text, database URLs, or nested connection errors.
  const summary = error.code === 'ERR_ASSERTION' && !error.generatedMessage
    ? error.message.split('\n', 1)[0] : error.code ?? error.name;
  console.error(`Database namespace rehearsal failed (${summary}).`);
  process.exitCode = 1;
});
