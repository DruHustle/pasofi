-- Pre-printed voucher cards. An administrator prints a batch of A4 sheets for
-- one published bundle. Each card carries its own private code but is worth
-- nothing until an approved agent scans it and records the cash sale. The sale
-- then issues that card's code as the sale's voucher; existing stock, shift,
-- cash, invoice, refund and redemption rules are unchanged.
CREATE TABLE voucher_card_batches (
 id uuid PRIMARY KEY,
 actor_id uuid NOT NULL,
 request_key uuid NOT NULL,
 request_hash bytea NOT NULL CHECK(octet_length(request_hash)=32),
 bundle_id text NOT NULL REFERENCES bundle_versions(id),
 agent_id uuid,
 quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 500),
 label text NOT NULL UNIQUE CHECK(label ~ '^[A-HJ-NP-Z2-9]{4}$'),
 reason text NOT NULL CHECK(char_length(reason) BETWEEN 10 AND 500),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(actor_id,request_key)
);
CREATE TABLE voucher_cards (
 id uuid PRIMARY KEY,
 batch_id uuid NOT NULL REFERENCES voucher_card_batches(id),
 number integer NOT NULL CHECK(number BETWEEN 1 AND 500),
 code_hash bytea NOT NULL UNIQUE CHECK(octet_length(code_hash)=32),
 code_cipher bytea NOT NULL,
 code_iv bytea NOT NULL CHECK(octet_length(code_iv)=12),
 code_tag bytea NOT NULL CHECK(octet_length(code_tag)=16),
 key_id text NOT NULL,
 state text NOT NULL DEFAULT 'printed' CHECK(state IN ('printed','sold','void')),
 sale_id uuid UNIQUE REFERENCES agent_sales(id),
 sold_at timestamptz,
 voided_at timestamptz,
 voided_by uuid,
 void_reason text CHECK(void_reason IS NULL OR char_length(void_reason) BETWEEN 10 AND 500),
 UNIQUE(batch_id,number),
 CHECK((state='sold')=(sale_id IS NOT NULL AND sold_at IS NOT NULL)),
 CHECK((state='void')=(voided_at IS NOT NULL AND voided_by IS NOT NULL AND void_reason IS NOT NULL))
);
CREATE INDEX voucher_cards_batch_state ON voucher_cards(batch_id,state);

-- A card sale is a deliberate, unpaired handoff like paper delivery.
ALTER TABLE agent_sales DROP CONSTRAINT agent_sales_delivery_check;
ALTER TABLE agent_sales ADD CONSTRAINT agent_sales_delivery_check
 CHECK(delivery IN ('receipt','sms','both','paper','card'));
ALTER TABLE agent_sale_deliveries DROP CONSTRAINT agent_sale_deliveries_channel_check;
ALTER TABLE agent_sale_deliveries ADD CONSTRAINT agent_sale_deliveries_channel_check
 CHECK(channel IN ('receipt','sms','both','paper','card'));
ALTER TABLE agent_sale_deliveries ADD CONSTRAINT card_receipt_is_unpaired
 CHECK(channel<>'card' OR paired_customer_id IS NULL);
