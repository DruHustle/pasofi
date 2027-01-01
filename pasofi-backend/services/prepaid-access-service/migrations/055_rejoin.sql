-- Coming back online by itself (src/rejoin.ts) and closing a lost connection sooner.
-- An older build ignores these columns.
ALTER TABLE access_grants
 -- The customer pressed Disconnect, on the router's page or on ours.
 ADD COLUMN customer_ended_at timestamptz,
 -- The phone of this open connection asked to come back online.
 ADD COLUMN rejoin_asked_at timestamptz,
 -- The router of this open connection reported a restart.
 ADD COLUMN restart_seen_at timestamptz;
