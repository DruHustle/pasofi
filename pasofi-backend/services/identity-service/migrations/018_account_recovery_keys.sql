-- A signed-in customer can create a recovery key for their own account. Keys that
-- guests made in older apps never open an account.
ALTER TABLE customer_recovery ADD COLUMN member boolean NOT NULL DEFAULT false;
-- A session opened with such a key, without the email and password. It ends when the
-- key is replaced or the account is closed.
ALTER TABLE customer_sessions ADD COLUMN recovered boolean NOT NULL DEFAULT false;
