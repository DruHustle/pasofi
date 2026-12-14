-- Bench allowances have their own provenance and never create agent sales or invoices.
CREATE TABLE bench_voucher_issues (
 id uuid PRIMARY KEY,
 site_id uuid NOT NULL REFERENCES sales_locations(id),
 issued_by text NOT NULL DEFAULT session_user,
 issued_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE issued_vouchers ADD COLUMN bench_issue_id uuid UNIQUE REFERENCES bench_voucher_issues(id);
ALTER TABLE issued_vouchers DROP CONSTRAINT voucher_one_funding_source;
ALTER TABLE issued_vouchers ADD CONSTRAINT voucher_one_funding_source
 CHECK (num_nonnulls(sale_id, ecocash_credit_id, bench_issue_id) = 1);

-- The deployed RADIUS authority can be pinned independently of the web service.
-- Enforce site binding also at the common reservation write boundary.
CREATE FUNCTION enforce_bench_grant_site() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM purchase_entitlements e
            JOIN issued_vouchers v ON v.id=e.source_voucher_id
            JOIN bench_voucher_issues b ON b.id=v.bench_issue_id
            WHERE e.id=NEW.entitlement_id AND b.site_id<>NEW.site_id) THEN
   RAISE EXCEPTION 'bench voucher site mismatch';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER bench_grant_site BEFORE INSERT OR UPDATE OF site_id, entitlement_id ON access_grants
 FOR EACH ROW EXECUTE FUNCTION enforce_bench_grant_site();
