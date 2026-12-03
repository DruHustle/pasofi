-- Replace the published $10 monthly offer without changing any issued terms.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM bundle_versions
    WHERE published AND allowance_type = 'metered' AND price_minor = 1000
      AND currency = 'USD' AND byte_limit = 75000000000 AND validity_seconds = 2592000
  ) THEN
    RETURN;
  END IF;

  INSERT INTO bundle_versions(id, price_minor, currency, allowance_type, byte_limit, validity_seconds, published)
  VALUES ('month-80gb-v1', 1000, 'USD', 'metered', 80000000000, 2592000, true)
  ON CONFLICT (id) DO NOTHING;

  UPDATE bundle_versions
  SET published = true
  WHERE id = 'month-80gb-v1' AND allowance_type = 'metered' AND price_minor = 1000
    AND currency = 'USD' AND byte_limit = 80000000000 AND validity_seconds = 2592000;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Existing 80 GB monthly bundle has different commercial terms';
  END IF;

  UPDATE bundle_versions
  SET published = false
  WHERE published AND allowance_type = 'metered' AND price_minor = 1000
    AND currency = 'USD' AND byte_limit = 75000000000 AND validity_seconds = 2592000;
END $$;
