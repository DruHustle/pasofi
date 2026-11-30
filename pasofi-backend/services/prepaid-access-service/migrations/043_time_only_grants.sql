-- Depends on 042_allowance_types.sql: entitlement mode and numeric consumption.
-- Keep all existing grants metered. A time-only grant has no byte reservation.
ALTER TABLE access_grants
 ADD COLUMN allowance_type text NOT NULL DEFAULT 'metered'
   CHECK(allowance_type IN ('metered','time_only')),
 ADD COLUMN access_contract_version smallint NOT NULL DEFAULT 1
   CHECK(access_contract_version IN (1,2));
ALTER TABLE access_grants ALTER COLUMN reserved_bytes DROP NOT NULL;
-- The historical multi-column CHECK has a server-generated name. Select it
-- by its exact two-column dependency set, refusing missing/ambiguous history.
DO $$
DECLARE old_constraint text;
BEGIN
 SELECT conname INTO STRICT old_constraint FROM pg_constraint
 WHERE conrelid='access_grants'::regclass AND contype='c' AND cardinality(conkey)=2
  AND conkey @> ARRAY[
   (SELECT attnum FROM pg_attribute WHERE attrelid='access_grants'::regclass AND attname='charged_bytes'),
   (SELECT attnum FROM pg_attribute WHERE attrelid='access_grants'::regclass AND attname='reserved_bytes')
  ]::smallint[];
 EXECUTE format('ALTER TABLE access_grants DROP CONSTRAINT %I',old_constraint);
END;
$$;
ALTER TABLE access_grants ALTER COLUMN charged_bytes TYPE numeric USING charged_bytes::numeric;
ALTER TABLE access_grants ADD CONSTRAINT access_grant_allowance_shape CHECK(
 (allowance_type='metered' AND reserved_bytes IS NOT NULL AND reserved_bytes>0) OR
 (allowance_type='time_only' AND reserved_bytes IS NULL AND access_contract_version=2)
);
ALTER TABLE access_grants ADD CONSTRAINT access_grant_measured_usage CHECK(
 charged_bytes>=0 AND charged_bytes=trunc(charged_bytes) AND charged_bytes NOT IN ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric) AND
 (allowance_type='time_only' OR charged_bytes<=reserved_bytes)
);
ALTER TABLE network_operator_resolutions ALTER COLUMN additional_bytes TYPE numeric USING additional_bytes::numeric;
ALTER TABLE network_operator_resolutions ADD CONSTRAINT network_resolution_integer_usage
 CHECK(additional_bytes=trunc(additional_bytes) AND additional_bytes NOT IN ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric));

CREATE FUNCTION preserve_access_grant_allowance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND ROW(NEW.allowance_type,NEW.access_contract_version,NEW.entitlement_id,NEW.reserved_bytes)
   IS DISTINCT FROM ROW(OLD.allowance_type,OLD.access_contract_version,OLD.entitlement_id,OLD.reserved_bytes) THEN
  RAISE EXCEPTION 'Grant allowance terms are immutable'
    USING ERRCODE='23514',CONSTRAINT='access_grant_allowance_immutable';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM purchase_entitlements e WHERE e.id=NEW.entitlement_id AND e.allowance_type=NEW.allowance_type) THEN
  RAISE EXCEPTION 'Grant allowance must match its entitlement'
    USING ERRCODE='23514',CONSTRAINT='access_grant_allowance_entitlement';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER access_grants_preserve_allowance BEFORE INSERT OR UPDATE ON access_grants
 FOR EACH ROW EXECUTE FUNCTION preserve_access_grant_allowance();
