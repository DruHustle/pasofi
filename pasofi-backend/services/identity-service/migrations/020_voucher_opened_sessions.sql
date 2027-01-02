-- A guest's window that was opened again by entering the voucher it had redeemed. Support
-- can see these sessions, a guest opens only so many in a day, and they end when the guest
-- pays in another window.
ALTER TABLE customer_sessions ADD COLUMN opened_by_voucher boolean NOT NULL DEFAULT false;
