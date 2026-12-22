-- RFC 2866 direction fix. Acct-Input-Octets are the customer's upload and
-- Acct-Output-Octets their download. Until this release the RADIUS adapter
-- sent them the other way round, so every existing grant holds the customer's
-- download in upload_high/stop_upload and their upload in
-- download_high/stop_download. Its late_usage details use the same labels.
--
-- Existing rows keep their counters and are marked instead of swapped.
-- Migrations run while the previous ledger still serves accounting, and an
-- open session's per-direction high-water marks must stay comparable with
-- its next Interim. Swapping them would look like both counters going
-- backwards. Charging uses the sum of both directions and does not change.
--
-- The default stays true so a grant issued by the previous ledger during the
-- rollout is marked too. The new ledger writes false explicitly.
ALTER TABLE access_grants ADD COLUMN octet_labels_reversed boolean NOT NULL DEFAULT true;
COMMENT ON COLUMN access_grants.octet_labels_reversed IS
 'True for grants recorded before the RFC 2866 direction fix: upload_high, stop_upload and late_usage detail.upload hold the customer''s download, and the download fields hold their upload. Admin APIs and operator resolutions use the customer''s direction.';
