-- How many phones may use one bundle at once. The number is a term like price, data
-- and days: it stands on the bundle version, every sale keeps its own copy, and a
-- bundle that was bought never gets fewer phones than it was bought with.
ALTER TABLE bundle_versions ADD COLUMN phones smallint NOT NULL DEFAULT 1 CHECK (phones BETWEEN 1 AND 5);
ALTER TABLE purchase_orders ADD COLUMN phones smallint NOT NULL DEFAULT 1 CHECK (phones BETWEEN 1 AND 5);
ALTER TABLE agent_sales ADD COLUMN phones smallint NOT NULL DEFAULT 1 CHECK (phones BETWEEN 1 AND 5);
ALTER TABLE agent_checkouts ADD COLUMN phones smallint NOT NULL DEFAULT 1 CHECK (phones BETWEEN 1 AND 5);
ALTER TABLE receipt_pairings ADD COLUMN phones smallint NOT NULL DEFAULT 1 CHECK (phones BETWEEN 1 AND 5);
ALTER TABLE voucher_card_batches ADD COLUMN phones smallint NOT NULL DEFAULT 1 CHECK (phones BETWEEN 1 AND 5);
ALTER TABLE purchase_entitlements ADD COLUMN phones smallint NOT NULL DEFAULT 1 CHECK (phones BETWEEN 1 AND 5);

UPDATE bundle_versions b SET phones=t.phones FROM (VALUES
 ('flex',2),('week',3),('unlimited-week-v1',3),('fortnight',4),
 ('three-week-v1',5),('month-80gb-v1',5),('unlimited-month-v1',5)) t(id,phones) WHERE b.id=t.id;

-- Everything sold and not finished. Finished bundles keep 1: nobody can use them any more.
UPDATE voucher_card_batches c SET phones=b.phones FROM bundle_versions b WHERE b.id=c.bundle_id AND b.phones>1;
UPDATE purchase_entitlements e SET phones=b.phones FROM bundle_versions b
 WHERE b.id=e.bundle_id AND b.phones>1 AND e.revoked_at IS NULL
  AND (e.allowance_type='time_only' OR e.consumed_bytes<e.byte_limit)
  AND (e.activated_at IS NULL AND e.start_by>=now() OR e.activated_at+make_interval(secs=>e.validity_seconds)>now())
  AND NOT EXISTS(SELECT 1 FROM issued_vouchers v WHERE v.id=e.source_voucher_id AND v.bench_issue_id IS NOT NULL);
UPDATE purchase_orders o SET phones=b.phones FROM bundle_versions b
 WHERE b.id=o.bundle_id AND b.phones>1
  AND (NOT EXISTS(SELECT 1 FROM purchase_entitlements e WHERE e.order_id=o.id) AND o.expired_unused_at IS NULL
   OR EXISTS(SELECT 1 FROM purchase_entitlements e WHERE e.order_id=o.id AND e.phones>1));
UPDATE agent_sales s SET phones=b.phones FROM bundle_versions b
 WHERE b.id=s.bundle_id AND b.phones>1
  AND EXISTS(SELECT 1 FROM issued_vouchers v LEFT JOIN purchase_entitlements e ON e.source_voucher_id=v.id
   WHERE v.sale_id=s.id AND (v.state='valid' AND s.start_by>=now() OR e.phones>1));

-- The copy is taken here, not in every INSERT of the service: one forgotten place would
-- quietly sell one phone, and an older release that runs on this schema copies it too.
-- A higher number that the service hands over (the offer the customer has seen) stays.
CREATE FUNCTION copy_bundle_phones() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.phones := GREATEST(NEW.phones,(SELECT b.phones FROM bundle_versions b WHERE b.id=NEW.bundle_id));
 RETURN NEW;
END $$;
CREATE TRIGGER copy_bundle_phones BEFORE INSERT ON purchase_orders FOR EACH ROW EXECUTE FUNCTION copy_bundle_phones();
CREATE TRIGGER copy_bundle_phones BEFORE INSERT ON agent_sales FOR EACH ROW EXECUTE FUNCTION copy_bundle_phones();
CREATE TRIGGER copy_bundle_phones BEFORE INSERT ON agent_checkouts FOR EACH ROW EXECUTE FUNCTION copy_bundle_phones();
CREATE TRIGGER copy_bundle_phones BEFORE INSERT ON receipt_pairings FOR EACH ROW EXECUTE FUNCTION copy_bundle_phones();
CREATE TRIGGER copy_bundle_phones BEFORE INSERT ON voucher_card_batches FOR EACH ROW EXECUTE FUNCTION copy_bundle_phones();

-- The bundle a customer uses gets the best number of everything it was sold with.
CREATE FUNCTION entitlement_phones() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sold smallint;
BEGIN
 IF TG_OP='UPDATE' THEN
  IF NEW.phones<OLD.phones THEN RAISE EXCEPTION 'phones_of_a_sold_bundle_never_fall'; END IF;
  RETURN NEW;
 END IF;
 IF NEW.order_id IS NOT NULL THEN
  SELECT GREATEST(o.phones,(SELECT c.phones FROM agent_checkouts c WHERE c.order_id=o.id)) INTO sold
   FROM purchase_orders o WHERE o.id=NEW.order_id;
 ELSE
  SELECT GREATEST(s.phones,
    (SELECT p.phones FROM receipt_pairings p WHERE p.sale_id=s.id),
    (SELECT max(b.phones) FROM voucher_cards c JOIN voucher_card_batches b ON b.id=c.batch_id WHERE c.sale_id=s.id)) INTO sold
   FROM issued_vouchers v JOIN agent_sales s ON s.id=v.sale_id WHERE v.id=NEW.source_voucher_id;
 END IF;
 NEW.phones := GREATEST(NEW.phones,sold);
 RETURN NEW;
END $$;
CREATE TRIGGER entitlement_phones BEFORE INSERT OR UPDATE OF phones ON purchase_entitlements FOR EACH ROW EXECUTE FUNCTION entitlement_phones();

-- When the bundle became this customer's. purchased_at of a voucher is the day it was sold.
-- Existing rows get the time of this migration. New ones get the clock, not the start of the
-- transaction: a browser window that ended during the purchase has to end before the bundle.
ALTER TABLE purchase_entitlements ADD COLUMN added_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE purchase_entitlements ALTER COLUMN added_at SET DEFAULT clock_timestamp();

-- Several phones charge the same bundle, so the amount is capped where it is stored.
-- Without this the last report of a second phone fails on the consumption check, and
-- with it every later report and the Stop of that phone.
CREATE FUNCTION cap_consumed_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.consumed_bytes := LEAST(NEW.consumed_bytes,NEW.byte_limit);
 RETURN NEW;
END $$;
CREATE TRIGGER cap_consumed_bytes BEFORE UPDATE OF consumed_bytes ON purchase_entitlements FOR EACH ROW
 WHEN (NEW.allowance_type='metered' AND NEW.consumed_bytes>NEW.byte_limit AND NEW.consumed_bytes NOT IN ('NaN','Infinity')) EXECUTE FUNCTION cap_consumed_bytes();

-- phone_key: the same phone for the same customer at every site. window_key: the browser
-- or app whose sign-in details were used. Both are keyed hashes that only this service
-- compares, and both are deleted 30 days after the connection ended.
ALTER TABLE access_grants ADD COLUMN phone_key bytea CHECK (octet_length(phone_key)=32);
ALTER TABLE access_grants ADD COLUMN window_key bytea CHECK (octet_length(window_key)=32);
-- Another phone took this one's place. Counted for an hour, so that nobody swaps without end.
ALTER TABLE access_grants ADD COLUMN taken_over_at timestamptz;
-- Let in while several phones were allowed. Its late reports and its review stay a matter of
-- this one connection, also when the switch has been turned off again in the meantime.
ALTER TABLE access_grants ADD COLUMN shared boolean NOT NULL DEFAULT false;

-- The limit itself. The ledger checks it under the customer's lock; this holds it when
-- anything else writes here. Locking the bundle makes two first connections wait for each other.
DROP INDEX one_issuable_grant_per_customer;
CREATE UNIQUE INDEX one_live_grant_per_phone ON access_grants(customer_id,phone_key) WHERE state IN ('pending','active') AND phone_key IS NOT NULL;
CREATE INDEX access_grants_phone ON access_grants(customer_id,phone_key,issued_at DESC) WHERE phone_key IS NOT NULL;
CREATE INDEX access_grants_window ON access_grants(customer_id,window_key,issued_at DESC) WHERE window_key IS NOT NULL;
CREATE INDEX access_grants_taken_over ON access_grants(customer_id,taken_over_at) WHERE taken_over_at IS NOT NULL;
CREATE INDEX access_grants_forget ON access_grants(closed_at) WHERE phone_key IS NOT NULL OR window_key IS NOT NULL;
CREATE FUNCTION enforce_phones_per_bundle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allowed smallint;
BEGIN
 SELECT phones INTO allowed FROM purchase_entitlements WHERE id=NEW.entitlement_id FOR NO KEY UPDATE;
 IF (SELECT count(*) FROM access_grants WHERE entitlement_id=NEW.entitlement_id AND state IN ('pending','active'))>=allowed THEN
  RAISE EXCEPTION 'phones_per_bundle' USING ERRCODE='unique_violation',CONSTRAINT='phones_per_bundle',TABLE='access_grants';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER phones_per_bundle BEFORE INSERT ON access_grants FOR EACH ROW WHEN (NEW.state IN ('pending','active')) EXECUTE FUNCTION enforce_phones_per_bundle();
