-- Accounting-On revokes every live credential of the restarting NAS. Keep that
-- update to the live rows so it stays fast as credential history grows.
CREATE INDEX IF NOT EXISTS radius_credentials_live_by_nas ON radius_credentials(nas_id) WHERE revoked_at IS NULL;
