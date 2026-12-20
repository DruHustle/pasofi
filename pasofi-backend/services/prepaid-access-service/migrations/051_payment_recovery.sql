-- A partial refund after fulfillment keeps the customer's full bundle. Record
-- it for an operator instead of accepting it silently.
ALTER TABLE payment_reviews DROP CONSTRAINT payment_reviews_reason_check;
ALTER TABLE payment_reviews ADD CONSTRAINT payment_reviews_reason_check
 CHECK(reason IN ('duplicate_charge','consumed_reversal','provider_reference_conflict','partial_refund'));

-- Invoice issuance can no longer block access. When it fails inside the
-- fulfillment transaction only the invoice rolls back; this durable marker on
-- the verified charge tells the worker to retry. Existing rows need no marker:
-- before this release invoice and fulfillment always committed together.
ALTER TABLE verified_charges
 ADD COLUMN invoice_retry_at timestamptz,
 ADD COLUMN invoice_retry_count integer NOT NULL DEFAULT 0 CHECK(invoice_retry_count>=0),
 ADD COLUMN invoice_failure_code text CHECK(invoice_failure_code IS NULL OR invoice_failure_code ~ '^[a-z_]{1,64}$');
CREATE INDEX verified_charges_invoice_retry ON verified_charges(invoice_retry_at) WHERE invoice_retry_at IS NOT NULL;
