-- A PasoFi-login customer who deleted their account in the app. The sign-in
-- mapping stays as a tombstone, so every existing federated-account rule keeps
-- the account closed (no guest recovery, no new session). The provider user ID
-- is kept only until the provider confirms the login was deleted.
CREATE TABLE customer_account_closures (
  customer_id uuid PRIMARY KEY REFERENCES customers(id),
  provider_subject text,
  closed_at timestamptz NOT NULL DEFAULT now(),
  provider_deleted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  CHECK ((provider_subject IS NULL) = (provider_deleted_at IS NOT NULL))
);
CREATE INDEX customer_account_closures_pending ON customer_account_closures(closed_at) WHERE provider_deleted_at IS NULL;
