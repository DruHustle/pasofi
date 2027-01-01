-- Phones that come back online by themselves (src/known-phones.ts). Only a keyed
-- hash of a phone's Wi-Fi address is kept, one phone per customer and one
-- customer per phone. Deleted after 30 days without a connection.
CREATE TABLE known_phones (
 phone_hash bytea PRIMARY KEY CHECK (octet_length(phone_hash)=32),
 customer_id uuid NOT NULL UNIQUE,
 site_id uuid NOT NULL,
 access_contract_version smallint NOT NULL CHECK (access_contract_version IN (1,2)),
 connected_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX known_phones_age ON known_phones(connected_at);
ALTER TABLE radius_credentials ADD COLUMN phone_hash bytea CHECK (phone_hash IS NULL OR octet_length(phone_hash)=32);
-- Made for a phone that gave its address as the user name. The router then lists
-- the session under that address, never under this row's random user name.
ALTER TABLE radius_credentials ADD COLUMN by_address boolean NOT NULL DEFAULT false;
ALTER TABLE radius_credentials ADD COLUMN radius_session_id text;
-- A newer sign-in of the same phone was accepted: what the router lists under
-- this address from now on belongs to that one.
ALTER TABLE radius_credentials ADD COLUMN superseded_at timestamptz;
CREATE INDEX radius_credentials_phone ON radius_credentials(nas_id,phone_hash,created_at DESC) WHERE phone_hash IS NOT NULL;
