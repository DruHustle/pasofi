-- A bundle quote can be issued before the customer chooses an agent.
-- The existing trigger keeps its terms and any legacy location immutable.
-- The committed agent sale carries the final location.
ALTER TABLE receipt_pairings
 DROP CONSTRAINT receipt_pairing_quote,
 ADD CONSTRAINT receipt_pairing_quote CHECK (
  (allowance_type='metered' AND bundle_id IS NULL AND site_id IS NULL AND site_name IS NULL
   AND price_minor IS NULL AND currency IS NULL AND byte_limit IS NULL AND validity_seconds IS NULL)
  OR (bundle_id IS NOT NULL AND (site_id IS NULL) = (site_name IS NULL)
   AND price_minor IS NOT NULL AND price_minor>0 AND currency IS NOT NULL AND currency ~ '^[A-Z]{3}$'
   AND validity_seconds IS NOT NULL AND validity_seconds>0
   AND ((allowance_type='metered' AND byte_limit IS NOT NULL AND byte_limit>0)
    OR (allowance_type='time_only' AND byte_limit IS NULL))));
