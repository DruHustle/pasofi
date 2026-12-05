-- Agents work at any enabled physical site and choose it per shift and sale.
-- Their stock is therefore one pool per agent and bundle, not per site.
CREATE TABLE agent_stock (
 agent_id uuid NOT NULL,
 bundle_id text NOT NULL REFERENCES bundle_versions(id),
 quantity integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
 PRIMARY KEY (agent_id, bundle_id)
);
INSERT INTO agent_stock(agent_id, bundle_id, quantity)
 SELECT agent_id, bundle_id, sum(quantity)::integer FROM agent_site_inventory GROUP BY agent_id, bundle_id;
-- The merged units now live only in agent_stock. Zeroing the per-site rows
-- (kept for history) means an older build rolled back over this migration
-- fails closed with out_of_stock instead of selling the same units twice.
UPDATE agent_site_inventory SET quantity = 0 WHERE quantity <> 0;
-- New allocations are to the agent, not to a site.
ALTER TABLE inventory_allocations ALTER COLUMN site_id DROP NOT NULL;

-- A purchase made away from PasoFi Wi-Fi is recorded against one reserved
-- "Online" location. It is never offered to agents, shifts or cash sales.
ALTER TABLE sales_locations ADD COLUMN kind text NOT NULL DEFAULT 'physical' CHECK (kind IN ('physical', 'online'));
CREATE UNIQUE INDEX sales_locations_one_online ON sales_locations(kind) WHERE kind = 'online';
INSERT INTO sales_locations(id, name, enabled, kind)
 VALUES ('0a11e000-0000-4000-8000-000000000001', 'Online', true, 'online')
 ON CONFLICT (id) DO NOTHING;
