INSERT INTO bundle_versions(id,price_minor,currency,byte_limit,validity_seconds,published,allowance_type,phones) VALUES
 ('lab-duo',100,'USD',500000000,86400,true,'metered',2),('lab-five',100,'USD',500000000,86400,true,'metered',5),
 ('lab-duo-3mb',100,'USD',3000000,86400,true,'metered',2),('lab-five-3mb',100,'USD',3000000,86400,true,'metered',5),
 ('lab-duo-50mb',100,'USD',50000000,86400,true,'metered',2),('lab-five-50mb',100,'USD',50000000,86400,true,'metered',5),
 ('lab-five-4min',100,'USD',NULL,240,true,'time_only',5),('lab-five-open',100,'USD',NULL,86400,true,'time_only',5) ON CONFLICT DO NOTHING;
INSERT INTO agent_inventory(agent_id,bundle_id,quantity) SELECT '00000000-0000-4000-8000-0000000000a1',id,100 FROM bundle_versions WHERE id LIKE 'lab-duo%' OR id LIKE 'lab-five%' ON CONFLICT DO NOTHING;
INSERT INTO agent_stock(agent_id,bundle_id,quantity) SELECT '00000000-0000-4000-8000-0000000000a1',id,100 FROM bundle_versions WHERE id LIKE 'lab-duo%' OR id LIKE 'lab-five%' ON CONFLICT DO NOTHING;
