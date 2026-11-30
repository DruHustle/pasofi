-- Historical commercial terms remain metered. New time-only versions have an
-- explicit mode and no byte cap; null must never stand for a missing metered cap.
DO $$
DECLARE target text;
BEGIN
 FOREACH target IN ARRAY ARRAY['bundle_versions','purchase_orders','purchase_entitlements','agent_sales','agent_checkouts'] LOOP
  EXECUTE format('ALTER TABLE %I ADD COLUMN allowance_type text NOT NULL DEFAULT ''metered''',target);
  EXECUTE format('ALTER TABLE %I ALTER COLUMN byte_limit DROP NOT NULL',target);
  EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK ((allowance_type=''metered'' AND byte_limit IS NOT NULL AND byte_limit>0) OR (allowance_type=''time_only'' AND byte_limit IS NULL))',target,target||'_allowance_terms');
 END LOOP;
END;
$$;

-- The historical multi-column CHECK has a server-generated name. Select it
-- by its exact two-column dependency set, refusing missing/ambiguous history.
DO $$
DECLARE old_constraint text;
BEGIN
 SELECT conname INTO STRICT old_constraint FROM pg_constraint
 WHERE conrelid='purchase_entitlements'::regclass AND contype='c' AND cardinality(conkey)=2
  AND conkey @> ARRAY[
   (SELECT attnum FROM pg_attribute WHERE attrelid='purchase_entitlements'::regclass AND attname='consumed_bytes'),
   (SELECT attnum FROM pg_attribute WHERE attrelid='purchase_entitlements'::regclass AND attname='byte_limit')
  ]::smallint[];
 EXECUTE format('ALTER TABLE purchase_entitlements DROP CONSTRAINT %I',old_constraint);
END;
$$;
ALTER TABLE purchase_entitlements ALTER COLUMN consumed_bytes TYPE numeric;
ALTER TABLE purchase_entitlements ADD CONSTRAINT purchase_entitlements_consumption CHECK (
 consumed_bytes>=0 AND consumed_bytes=trunc(consumed_bytes)
 AND consumed_bytes NOT IN ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)
 AND (allowance_type='time_only' OR consumed_bytes<=byte_limit));

ALTER TABLE receipt_pairings ADD COLUMN allowance_type text NOT NULL DEFAULT 'metered';
ALTER TABLE receipt_pairings DROP CONSTRAINT receipt_pairing_quote;
ALTER TABLE receipt_pairings ADD CONSTRAINT receipt_pairing_quote CHECK (
 (allowance_type='metered' AND bundle_id IS NULL AND site_id IS NULL AND site_name IS NULL AND price_minor IS NULL AND currency IS NULL AND byte_limit IS NULL AND validity_seconds IS NULL)
 OR (bundle_id IS NOT NULL AND site_id IS NOT NULL AND site_name IS NOT NULL AND price_minor IS NOT NULL AND price_minor>0
  AND currency IS NOT NULL AND currency ~ '^[A-Z]{3}$' AND validity_seconds IS NOT NULL AND validity_seconds>0
  AND ((allowance_type='metered' AND byte_limit IS NOT NULL AND byte_limit>0) OR (allowance_type='time_only' AND byte_limit IS NULL))));

-- EcoCash credits remain simulation-only; their optional snapshot uses the same
-- explicit terms when a reviewed credit is mapped to a bundle.
ALTER TABLE ecocash_credits ADD COLUMN allowance_type text NOT NULL DEFAULT 'metered';
DO $$
DECLARE old_constraint text;
BEGIN
 SELECT conname INTO STRICT old_constraint FROM pg_constraint
 WHERE conrelid='ecocash_credits'::regclass AND contype='c'
  AND pg_get_constraintdef(oid) LIKE '%num_nonnulls(bundle_id, byte_limit, validity_seconds, start_by)%';
 EXECUTE format('ALTER TABLE ecocash_credits DROP CONSTRAINT %I',old_constraint);
END;
$$;
ALTER TABLE ecocash_credits ADD CONSTRAINT ecocash_credit_terms CHECK (
 (allowance_type='metered' AND bundle_id IS NULL AND byte_limit IS NULL AND validity_seconds IS NULL AND start_by IS NULL)
 OR (bundle_id IS NOT NULL AND validity_seconds IS NOT NULL AND validity_seconds>0 AND start_by IS NOT NULL
  AND ((allowance_type='metered' AND byte_limit IS NOT NULL AND byte_limit>0) OR (allowance_type='time_only' AND byte_limit IS NULL))));

CREATE FUNCTION preserve_allowance_mode() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.allowance_type IS DISTINCT FROM OLD.allowance_type THEN
  RAISE EXCEPTION 'The allowance mode is part of immutable commercial terms' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;
DO $$
DECLARE target text;
BEGIN
 FOREACH target IN ARRAY ARRAY['bundle_versions','purchase_orders','purchase_entitlements','agent_sales','ecocash_credits'] LOOP
  EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OF allowance_type ON %I FOR EACH ROW EXECUTE FUNCTION preserve_allowance_mode()',target||'_allowance_immutable',target);
 END LOOP;
END;
$$;

-- Assigned retail prices, held unpublished until contract/client and actual
-- site qualification. These inserts never modify a historical bundle version.
INSERT INTO bundle_versions(id,price_minor,currency,allowance_type,byte_limit,validity_seconds,published) VALUES
 ('unlimited-30m-v1',50,'USD','time_only',NULL,1800,false),
 ('unlimited-1h-v1',75,'USD','time_only',NULL,3600,false),
 ('unlimited-5h-v1',150,'USD','time_only',NULL,18000,false),
 ('unlimited-day-v1',200,'USD','time_only',NULL,86400,false),
 ('unlimited-week-v1',600,'USD','time_only',NULL,604800,false),
 ('unlimited-month-v1',1500,'USD','time_only',NULL,2592000,false);


CREATE OR REPLACE FUNCTION preserve_agent_checkout() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE purchase purchase_orders%ROWTYPE;
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.order_id IS NOT NULL OR NEW.stock_state<>'none' OR NEW.commission_review OR NEW.closed_at IS NOT NULL THEN
   RAISE EXCEPTION 'agent checkout must begin unclaimed without stock or payment evidence'
    USING ERRCODE='23514',CONSTRAINT='agent_checkout_initial_state';
  END IF;
  RETURN NEW;
 END IF;
 IF (to_jsonb(NEW)-ARRAY['order_id','claimed_at','stock_state','reserved_at','consumed_at','released_at','fulfilled_charge_id','commission_review','closed_at'])
 IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['order_id','claimed_at','stock_state','reserved_at','consumed_at','released_at','fulfilled_charge_id','commission_review','closed_at'])
 OR (OLD.order_id IS NOT NULL AND ROW(NEW.order_id,NEW.claimed_at) IS DISTINCT FROM ROW(OLD.order_id,OLD.claimed_at))
 OR (OLD.reserved_at IS NOT NULL AND NEW.reserved_at IS DISTINCT FROM OLD.reserved_at)
 OR (OLD.fulfilled_charge_id IS NOT NULL AND ROW(NEW.fulfilled_charge_id,NEW.consumed_at) IS DISTINCT FROM ROW(OLD.fulfilled_charge_id,OLD.consumed_at))
 OR (OLD.closed_at IS NOT NULL AND ROW(NEW.closed_at,NEW.released_at) IS DISTINCT FROM ROW(OLD.closed_at,OLD.released_at))
 OR (OLD.commission_review AND NOT NEW.commission_review)
 OR NOT (NEW.stock_state=OLD.stock_state OR (OLD.stock_state='none' AND NEW.stock_state='reserved') OR (OLD.stock_state='reserved' AND NEW.stock_state IN ('consumed','released')))
 THEN
  RAISE EXCEPTION 'agent checkout binding and stock history are immutable'
   USING ERRCODE='23514',CONSTRAINT='immutable_agent_checkout';
 END IF;
 IF OLD.order_id IS NULL AND NEW.order_id IS NOT NULL THEN
  SELECT * INTO purchase FROM purchase_orders WHERE id=NEW.order_id FOR UPDATE;
  IF NOT FOUND OR purchase.purchase_mode<>'checkout' OR purchase.status<>'awaiting_payment'
   OR purchase.expired_unused_at IS NOT NULL OR purchase.created_at<NEW.created_at
   OR ROW(purchase.bundle_id,purchase.price_minor,purchase.currency,purchase.byte_limit,purchase.validity_seconds,purchase.allowance_type)
      IS DISTINCT FROM ROW(NEW.bundle_id,NEW.price_minor,NEW.currency,NEW.byte_limit,NEW.validity_seconds,NEW.allowance_type)
   OR EXISTS(SELECT 1 FROM provider_payment_attempts WHERE order_id=NEW.order_id)
   OR EXISTS(SELECT 1 FROM verified_charges WHERE order_id=NEW.order_id)
   OR EXISTS(SELECT 1 FROM purchase_entitlements WHERE order_id=NEW.order_id)
  THEN
   RAISE EXCEPTION 'agent attribution must bind before payment starts'
    USING ERRCODE='23514',CONSTRAINT='agent_checkout_order_binding';
  END IF;
 END IF;
 RETURN NEW;
END;
$$;


CREATE OR REPLACE FUNCTION guard_agent_checkout_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE purchase purchase_orders%ROWTYPE; attribution agent_checkouts%ROWTYPE;
BEGIN
 SELECT * INTO purchase FROM purchase_orders WHERE id=NEW.order_id FOR UPDATE;
 SELECT * INTO attribution FROM agent_checkouts WHERE order_id=NEW.order_id FOR UPDATE;
 IF NOT FOUND THEN RETURN NEW; END IF;
 IF attribution.closed_at IS NOT NULL OR attribution.stock_state<>'reserved'
 OR purchase.customer_id<>NEW.customer_id OR attribution.site_id<>NEW.site_id
 OR purchase.purchase_mode<>'checkout' OR purchase.status<>'awaiting_payment'
 OR ROW(purchase.bundle_id,purchase.price_minor,purchase.currency,purchase.byte_limit,purchase.validity_seconds,purchase.allowance_type)
    IS DISTINCT FROM ROW(attribution.bundle_id,attribution.price_minor,attribution.currency,attribution.byte_limit,attribution.validity_seconds,attribution.allowance_type)
 OR NEW.method_code<>'STRIPE_CARD'
 OR NEW.provider<>(CASE WHEN attribution.simulation THEN 'stripe_test' ELSE 'stripe' END)
 THEN
  RAISE EXCEPTION 'agent checkout does not accept this payment attempt'
   USING ERRCODE='23514',CONSTRAINT='agent_checkout_attempt_binding';
 END IF;
 RETURN NEW;
END;
$$;


-- An old process cannot initiate a provider charge for unsupported terms during
-- a mixed-version rollout. Exact replay retains the attempt's original version.
ALTER TABLE provider_payment_attempts ADD COLUMN allowance_contract_version smallint NOT NULL DEFAULT 1
 CHECK (allowance_contract_version IN (1,2));
CREATE FUNCTION guard_payment_allowance_contract() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE mode text;
BEGIN
 IF TG_OP='UPDATE' AND NEW.allowance_contract_version IS DISTINCT FROM OLD.allowance_contract_version THEN
  RAISE EXCEPTION 'Payment allowance contract is immutable' USING ERRCODE='23514';
 END IF;
 SELECT allowance_type INTO mode FROM purchase_orders WHERE id=NEW.order_id;
 IF mode='time_only' AND NEW.allowance_contract_version<>2 THEN
  RAISE EXCEPTION 'Time-only payment requires allowance contract 2' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER provider_allowance_contract BEFORE INSERT OR UPDATE OF order_id,allowance_contract_version
 ON provider_payment_attempts FOR EACH ROW EXECUTE FUNCTION guard_payment_allowance_contract();
