-- A definitive first-request validation rejection is distinct from a timeout
-- or an uncertain replay. Retain its provider request ID without raw messages,
-- credentials, customer payment data, or a fabricated payment reference.
ALTER TABLE provider_payment_attempts
 ADD COLUMN initiation_failure_code text,
 ADD COLUMN initiation_provider_request_id text,
 ADD CONSTRAINT provider_initiation_rejection_evidence CHECK (
  (initiation_failure_code IS NULL AND initiation_provider_request_id IS NULL)
  OR (provider IN ('stripe','stripe_test') AND initiation_failure_code IS NOT NULL AND initiation_failure_code='amount_too_small'
   AND initiation_provider_request_id IS NOT NULL AND initiation_provider_request_id ~ '^req_[A-Za-z0-9]{1,128}$')
 );
