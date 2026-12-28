-- Taking stock back from an agent, and giving several bundles in one request.
-- Both stay in inventory_allocations with one row per bundle, so the table's
-- grants do not change. Existing rows and an older build keep the defaults.
ALTER TABLE inventory_allocations
 ADD COLUMN kind text NOT NULL DEFAULT 'allocate' CHECK (kind IN ('allocate', 'return')),
 ADD COLUMN batch_key uuid;
-- The rows of one request share its key and name each bundle once.
CREATE UNIQUE INDEX inventory_allocations_batch ON inventory_allocations(actor_id, batch_key, bundle_id)
 WHERE batch_key IS NOT NULL;

-- The day's takings and the newest sales are read by the time of the sale.
CREATE INDEX agent_sales_sold ON agent_sales(sold_at DESC, id DESC);
