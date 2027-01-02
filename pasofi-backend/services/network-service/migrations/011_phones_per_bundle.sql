-- Several phones of one customer may be known at a site, and each keeps the key of the
-- browser window it was joined with.
ALTER TABLE known_phones DROP CONSTRAINT known_phones_customer_id_key;
CREATE INDEX known_phones_customer ON known_phones(customer_id,site_id,connected_at DESC);
ALTER TABLE known_phones ADD COLUMN window_key bytea CHECK (octet_length(window_key)=32);
ALTER TABLE radius_credentials ADD COLUMN window_key bytea CHECK (octet_length(window_key)=32);
