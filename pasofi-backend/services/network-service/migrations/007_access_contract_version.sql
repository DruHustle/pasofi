-- Old credentials remain v1. Capability is bound to the stored credential,
-- never accepted from a browser field or an arbitrary RADIUS login attribute.
ALTER TABLE radius_credentials ADD COLUMN access_contract_version smallint NOT NULL DEFAULT 1
 CHECK(access_contract_version IN (1,2));
CREATE FUNCTION preserve_radius_credential_contract() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.access_contract_version IS DISTINCT FROM OLD.access_contract_version THEN
  RAISE EXCEPTION 'Credential access contract is immutable'
    USING ERRCODE='23514',CONSTRAINT='radius_credential_contract_immutable';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER radius_credentials_preserve_contract BEFORE UPDATE ON radius_credentials
 FOR EACH ROW EXECUTE FUNCTION preserve_radius_credential_contract();
