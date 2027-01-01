-- A guest's window that was opened again by entering the voucher it had redeemed. Support
-- can see these sessions, and only five of them open for one guest in a day.
ALTER TABLE customer_sessions ADD COLUMN opened_by_voucher boolean NOT NULL DEFAULT false;
