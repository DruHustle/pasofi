-- EcoCash Send Money, checked by a person.
--
-- The customer sends the exact price to PasoFi's own EcoCash number and enters
-- the approval code from their EcoCash message. A named staff member finds that
-- code in the wallet's own history and confirms it. The ordinary payment ledger
-- then adds the bundle, issues the receipt and handles a reversal.
--
-- This migration enables nothing: a new payment also needs
-- PAMOFI_ECOCASH_MANUAL_ENABLED and every gate in ecocash-manual.ts.
-- ecocash_manual_test is the demonstration identity and is never live money.
ALTER TABLE provider_payment_attempts DROP CONSTRAINT provider_payment_attempts_provider_check;
ALTER TABLE provider_payment_attempts ADD CONSTRAINT provider_payment_attempts_provider_check
 CHECK(provider IN ('pesepay','mock','stripe','stripe_test','ecocash','ecocash_test','ecocash_manual','ecocash_manual_test'));

CREATE TABLE ecocash_manual_payments (
 attempt_id uuid PRIMARY KEY REFERENCES provider_payment_attempts(id),
 order_id uuid NOT NULL REFERENCES purchase_orders(id),
 -- What the customer was told to pay, and to whom. Never rewritten when the
 -- configured wallet changes later.
 amount_minor integer NOT NULL CHECK(amount_minor>0),
 currency char(3) NOT NULL CHECK(currency='USD'),
 wallet_number text NOT NULL CHECK(wallet_number ~ '^7[0-9]{8}$'),
 wallet_name text NOT NULL CHECK(length(wallet_name) BETWEEN 2 AND 80),
 state text NOT NULL DEFAULT 'awaiting_code'
  CHECK(state IN ('awaiting_code','to_check','not_found','confirmed','cancelled','reversed')),
 -- approval_code is what staff compare with the wallet history. code_key folds
 -- separators and look-alike characters, so O/0 or I/1 cannot reuse a payment.
 approval_code text CHECK(approval_code ~ '^[A-Z0-9][A-Z0-9.-]{6,38}[A-Z0-9]$'),
 code_key text CHECK(code_key ~ '^[A-Z0-9]{8,40}$'),
 submissions smallint NOT NULL DEFAULT 0 CHECK(submissions BETWEEN 0 AND 5),
 submitted_at timestamptz,
 not_found_reason text CHECK(not_found_reason IN ('code_not_found','wrong_amount','code_used')),
 checked_by uuid,
 checked_at timestamptz,
 check_key uuid,
 received_minor integer CHECK(received_minor>0),
 reversal_kind text CHECK(reversal_kind IN ('money_returned','confirmed_by_mistake')),
 reversal_note text CHECK(length(reversal_note) BETWEEN 10 AND 500),
 reversed_by uuid,
 reversed_at timestamptz,
 reverse_key uuid,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((approval_code IS NULL AND code_key IS NULL AND submitted_at IS NULL AND submissions=0)
  OR (approval_code IS NOT NULL AND code_key IS NOT NULL AND submitted_at IS NOT NULL AND submissions>0)),
 CHECK(state IN ('awaiting_code','cancelled') OR submissions>0),
 CHECK((state='not_found')=(not_found_reason IS NOT NULL) OR state='cancelled'),
 CHECK((checked_by IS NULL)=(checked_at IS NULL) AND (checked_by IS NULL)=(check_key IS NULL)),
 -- A bundle is only ever released for at least its full price.
 CHECK((state IN ('confirmed','reversed'))=(received_minor IS NOT NULL)),
 CHECK(received_minor IS NULL OR (received_minor>=amount_minor AND checked_by IS NOT NULL)),
 CHECK((state='reversed')=(reversed_by IS NOT NULL) AND (reversed_by IS NULL)=(reversed_at IS NULL)
  AND (reversed_by IS NULL)=(reverse_key IS NULL) AND (reversed_by IS NULL)=(reversal_kind IS NULL)
  AND (reversed_by IS NULL)=(reversal_note IS NULL))
);
-- One EcoCash payment buys one bundle. A payment confirmed by mistake for the
-- wrong customer frees its code for the person who really paid.
CREATE UNIQUE INDEX ecocash_manual_code_used_once ON ecocash_manual_payments(code_key)
 WHERE state='confirmed' OR (state='reversed' AND reversal_kind='money_returned');
CREATE INDEX ecocash_manual_code_lookup ON ecocash_manual_payments(code_key) WHERE code_key IS NOT NULL;
CREATE INDEX ecocash_manual_waiting ON ecocash_manual_payments(submitted_at,attempt_id) WHERE state='to_check';
CREATE INDEX ecocash_manual_checked ON ecocash_manual_payments(checked_at DESC,attempt_id DESC) WHERE checked_at IS NOT NULL;
CREATE INDEX ecocash_manual_unused ON ecocash_manual_payments(updated_at,attempt_id) WHERE state IN ('awaiting_code','not_found');
CREATE INDEX ecocash_manual_order ON ecocash_manual_payments(order_id);

CREATE FUNCTION preserve_ecocash_manual_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF ROW(NEW.attempt_id,NEW.order_id,NEW.amount_minor,NEW.currency,NEW.wallet_number,NEW.wallet_name,NEW.created_at)
  IS DISTINCT FROM ROW(OLD.attempt_id,OLD.order_id,OLD.amount_minor,OLD.currency,OLD.wallet_number,OLD.wallet_name,OLD.created_at)
 OR (NEW.state<>OLD.state AND NOT (
     (OLD.state='awaiting_code' AND NEW.state IN ('to_check','cancelled'))
  OR (OLD.state='to_check' AND NEW.state IN ('confirmed','not_found'))
  OR (OLD.state='not_found' AND NEW.state IN ('to_check','confirmed','cancelled'))
  OR (OLD.state='confirmed' AND NEW.state='reversed')))
 OR (OLD.state IN ('cancelled','reversed') AND NEW IS DISTINCT FROM OLD)
 OR (OLD.state='confirmed' AND ROW(NEW.approval_code,NEW.code_key,NEW.submissions,NEW.submitted_at,NEW.checked_by,NEW.checked_at,NEW.check_key,NEW.received_minor)
  IS DISTINCT FROM ROW(OLD.approval_code,OLD.code_key,OLD.submissions,OLD.submitted_at,OLD.checked_by,OLD.checked_at,OLD.check_key,OLD.received_minor))
 -- A changed code is always a new submission, so staff can tell that it changed.
 OR (NEW.approval_code IS DISTINCT FROM OLD.approval_code AND NEW.submissions<>OLD.submissions+1)
 OR NEW.submissions<OLD.submissions THEN
  RAISE EXCEPTION 'EcoCash payment evidence and decisions are immutable' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER ecocash_manual_payment_immutable BEFORE UPDATE ON ecocash_manual_payments
 FOR EACH ROW EXECUTE FUNCTION preserve_ecocash_manual_payment();
