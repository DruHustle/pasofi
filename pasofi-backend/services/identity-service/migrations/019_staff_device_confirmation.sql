-- Staff confirm a protected step with the lock of the device they work on. Only the public key is
-- stored. It belongs to one staff sign-in and goes with it, so a customer sign-in can never hold one.
-- refused_since is when Onesa began to refuse the renewal of a staff sign-in; a good renewal clears it.
ALTER TABLE onesa_session_renewals
  ADD COLUMN passkey_id text,
  ADD COLUMN passkey_key text,
  ADD COLUMN refused_since timestamptz,
  ADD CHECK ((passkey_id IS NULL) = (passkey_key IS NULL)),
  ADD CHECK (passkey_id IS NULL OR staff_mfa_at IS NOT NULL);
