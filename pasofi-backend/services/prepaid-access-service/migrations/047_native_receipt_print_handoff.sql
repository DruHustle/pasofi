CREATE TABLE receipt_native_print_handoffs (
 job_id uuid PRIMARY KEY REFERENCES receipt_print_jobs(id) ON DELETE CASCADE,
 ticket_hash bytea NOT NULL UNIQUE CHECK (octet_length(ticket_hash)=32),
 issued_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,
 claimed_at timestamptz,
 CHECK (expires_at>issued_at),
 CHECK (claimed_at IS NULL OR (claimed_at>=issued_at AND claimed_at<expires_at))
);
