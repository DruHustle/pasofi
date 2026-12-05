CREATE TABLE receipt_printers (
 id uuid PRIMARY KEY,
 site_id uuid NOT NULL REFERENCES sales_locations(id),
 name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
 transport text NOT NULL CHECK (transport IN ('system','epson_epos')),
 address inet,
 paper_width smallint NOT NULL CHECK (paper_width IN (58,80)),
 copies smallint NOT NULL CHECK (copies BETWEEN 1 AND 5),
 auto_print boolean NOT NULL DEFAULT false,
 is_default boolean NOT NULL DEFAULT false,
 enabled boolean NOT NULL DEFAULT false,
 removed_at timestamptz,
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 creation_hash bytea NOT NULL CHECK (octet_length(creation_hash)=32),
 credential_hash bytea UNIQUE CHECK (octet_length(credential_hash)=32),
 last_seen_at timestamptz,
 device_status text,
 device_status_at timestamptz,
 UNIQUE (id,site_id,transport),
 CHECK ((transport='system') = (address IS NULL)),
 CHECK (address IS NULL OR (masklen(address)=32 AND
   (address <<= inet '10.0.0.0/8' OR address <<= inet '172.16.0.0/12' OR address <<= inet '192.168.0.0/16'))),
 CHECK (transport='epson_epos' OR credential_hash IS NULL),
 CHECK (NOT is_default OR enabled),
 CHECK (removed_at IS NULL OR (NOT enabled AND credential_hash IS NULL))
);
CREATE UNIQUE INDEX one_default_receipt_printer_per_site ON receipt_printers(site_id)
 WHERE is_default AND enabled AND removed_at IS NULL;
CREATE INDEX receipt_printers_by_site ON receipt_printers(site_id) WHERE removed_at IS NULL;

CREATE TABLE receipt_print_jobs (
 id uuid PRIMARY KEY,
 site_id uuid NOT NULL,
 printer_id uuid NOT NULL,
 sale_id uuid REFERENCES agent_sales(id),
 voucher_id uuid REFERENCES issued_vouchers(id),
 requested_by uuid NOT NULL,
 request_key uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('test','receipt')),
 reprint boolean NOT NULL,
 transport text NOT NULL,
 paper_width smallint NOT NULL CHECK (paper_width IN (58,80)),
 copies smallint NOT NULL CHECK (copies BETWEEN 1 AND 5),
 status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','printing','confirmed','failed','unknown')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 started_at timestamptz,
 lease_expires_at timestamptz,
 claim_token_hash bytea CHECK (octet_length(claim_token_hash)=32),
 completed_at timestamptz,
 error_code text,
 FOREIGN KEY (printer_id,site_id,transport) REFERENCES receipt_printers(id,site_id,transport),
 UNIQUE (requested_by,request_key),
 CHECK ((kind='test' AND sale_id IS NULL AND voucher_id IS NULL AND NOT reprint) OR
        (kind='receipt' AND sale_id IS NOT NULL AND voucher_id IS NOT NULL)),
 CHECK ((started_at IS NULL) = (lease_expires_at IS NULL)),
 CHECK (lease_expires_at IS NULL OR lease_expires_at>started_at),
 CHECK ((started_at IS NOT NULL AND transport='epson_epos') = (claim_token_hash IS NOT NULL)),
 CHECK ((status IN ('confirmed','failed','unknown')) = (completed_at IS NOT NULL)),
 CHECK ((status IN ('failed','unknown')) = (error_code IS NOT NULL)),
 CHECK (status NOT IN ('printing','confirmed','unknown') OR started_at IS NOT NULL),
 CHECK (status<>'queued' OR started_at IS NULL),
 CHECK (status<>'confirmed' OR transport='epson_epos')
);
CREATE UNIQUE INDEX first_receipt_print_per_sale ON receipt_print_jobs(sale_id)
 WHERE kind='receipt' AND NOT reprint;
CREATE UNIQUE INDEX pending_receipt_print_per_sale ON receipt_print_jobs(sale_id)
 WHERE kind='receipt' AND status IN ('queued','printing');
CREATE UNIQUE INDEX one_active_receipt_print_per_printer ON receipt_print_jobs(printer_id)
 WHERE status='printing';
CREATE INDEX receipt_print_jobs_queue ON receipt_print_jobs(printer_id,created_at,id) WHERE status='queued';
CREATE INDEX receipt_print_jobs_site_history ON receipt_print_jobs(site_id,created_at DESC,id DESC);
CREATE INDEX receipt_print_jobs_sale_history ON receipt_print_jobs(sale_id,created_at DESC,id DESC);

CREATE FUNCTION guard_receipt_print_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' AND NEW.status='queued' THEN
  RETURN NEW;
 END IF;
 IF TG_OP='UPDATE' AND (
   (OLD.status='queued' AND NEW.status IN ('printing','failed')) OR
   (OLD.status='printing' AND NEW.status IN ('confirmed','failed','unknown'))
 ) AND
    (OLD.id,OLD.site_id,OLD.printer_id,OLD.sale_id,OLD.voucher_id,OLD.requested_by,
     OLD.request_key,OLD.kind,OLD.reprint,OLD.transport,OLD.paper_width,OLD.copies,OLD.created_at)
     IS NOT DISTINCT FROM
    (NEW.id,NEW.site_id,NEW.printer_id,NEW.sale_id,NEW.voucher_id,NEW.requested_by,
     NEW.request_key,NEW.kind,NEW.reprint,NEW.transport,NEW.paper_width,NEW.copies,NEW.created_at)
    AND (OLD.status='queued' OR
         (OLD.started_at,OLD.lease_expires_at,OLD.claim_token_hash) IS NOT DISTINCT FROM
         (NEW.started_at,NEW.lease_expires_at,NEW.claim_token_hash)) THEN
  RETURN NEW;
 END IF;
 RAISE EXCEPTION 'invalid receipt print transition' USING ERRCODE='check_violation';
END;
$$;
CREATE TRIGGER receipt_print_job_state_guard BEFORE INSERT OR UPDATE ON receipt_print_jobs
 FOR EACH ROW EXECUTE FUNCTION guard_receipt_print_job();
