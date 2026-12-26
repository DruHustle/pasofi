-- A page that promises to keep guest purchases says so when a sign-in starts.
-- If that browser has a guest by the time the sign-in returns, it starts again.
ALTER TABLE customer_onesa_flows ADD COLUMN keeps_guest boolean NOT NULL DEFAULT false;
