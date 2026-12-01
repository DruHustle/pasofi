-- Maintenance only. Connect to postgres using an independent cluster administrator.
-- Stop clients and timers before calling. Cluster backups and secret files are external.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
SELECT set_config('pasofi.rename_direction', :'direction', true);
SELECT set_config('pasofi.rename_bootstrap', :'include_bootstrap', true);
DO $cutover$
DECLARE
    direction text := current_setting('pasofi.rename_direction');
    with_bootstrap text := current_setting('pasofi.rename_bootstrap');
    source_prefix text;
    target_prefix text;
    suffix text;
    role_suffix text;
    db_suffixes text[] := ARRAY['identity','prepaid_access','network','notification','assistant'];
    roles text[] := ARRAY[]::text[];
    old_name text;
    new_name text;
BEGIN
    IF current_database() <> 'postgres' OR direction NOT IN ('forward','rollback') OR with_bootstrap NOT IN ('yes','no') THEN
        RAISE EXCEPTION 'Specify direction=forward|rollback and include_bootstrap=yes|no on the postgres maintenance database';
    END IF;
    source_prefix := CASE WHEN direction='forward' THEN 'pamofi_' ELSE 'pasofi_' END;
    target_prefix := CASE WHEN direction='forward' THEN 'pasofi_' ELSE 'pamofi_' END;
    PERFORM pg_advisory_xact_lock(hashtextextended('PasoFi catalog rename',0));
    FOREACH suffix IN ARRAY db_suffixes LOOP
        old_name := source_prefix || suffix;
        new_name := target_prefix || suffix;
        IF NOT EXISTS (SELECT FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba
                       WHERE d.datname=old_name AND r.rolname=old_name || '_owner')
            OR EXISTS (SELECT FROM pg_database WHERE datname=new_name)
            OR EXISTS (SELECT FROM pg_stat_activity WHERE datname=old_name)
            OR EXISTS (SELECT FROM pg_prepared_xacts WHERE database=old_name) THEN
            RAISE EXCEPTION 'Catalog ownership, destination name or drained-connection preflight failed for %', suffix;
        END IF;
        FOREACH role_suffix IN ARRAY ARRAY['_owner','_migrate','_runtime'] LOOP
            roles := array_append(roles,suffix || role_suffix);
        END LOOP;
    END LOOP;
    IF with_bootstrap='yes' THEN roles := array_append(roles,'bootstrap'); END IF;
    FOREACH suffix IN ARRAY roles LOOP
        old_name := source_prefix || suffix;
        new_name := target_prefix || suffix;
        IF NOT EXISTS (SELECT FROM pg_authid WHERE rolname=old_name)
            OR EXISTS (SELECT FROM pg_roles WHERE rolname=new_name)
            OR EXISTS (SELECT FROM pg_authid WHERE rolname=old_name AND rolpassword LIKE 'md5%')
            OR EXISTS (SELECT FROM pg_stat_activity WHERE usename=old_name) THEN
            RAISE EXCEPTION 'Role preflight failed for %. Check collisions, open sessions and password format.', suffix;
        END IF;
    END LOOP;
    -- ALTER retains object OIDs, role grants, object ownership, and catalog data.
    FOREACH suffix IN ARRAY db_suffixes LOOP
        EXECUTE format('ALTER DATABASE %I RENAME TO %I',source_prefix||suffix,target_prefix||suffix);
    END LOOP;
    FOREACH suffix IN ARRAY roles LOOP
        EXECUTE format('ALTER ROLE %I RENAME TO %I',source_prefix||suffix,target_prefix||suffix);
    END LOOP;
END $cutover$;
COMMIT;
