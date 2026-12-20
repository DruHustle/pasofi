-- Network reviews look up late usage per grant on every read and settlement.
CREATE INDEX IF NOT EXISTS grant_reconciliation_late_usage
  ON grant_reconciliation_events (grant_id, observed_at)
  WHERE kind = 'late_usage';
