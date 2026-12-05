ALTER TABLE radius_nas ALTER COLUMN site_name SET DEFAULT 'PasoFi site';
UPDATE radius_nas SET site_name = 'PasoFi site' WHERE site_name = 'PamoFi site';
