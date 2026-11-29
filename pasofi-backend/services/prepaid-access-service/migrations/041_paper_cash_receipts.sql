-- Explicit agent-to-customer paper handoff for customers without an app or
-- mobile data. Existing paired receipt, stock, cash and invoice records remain
-- unchanged; this extends only the two persisted delivery discriminators.
ALTER TABLE agent_sales DROP CONSTRAINT agent_sales_delivery_check;
ALTER TABLE agent_sales ADD CONSTRAINT agent_sales_delivery_check
 CHECK(delivery IN ('receipt','sms','both','paper'));
ALTER TABLE agent_sale_deliveries DROP CONSTRAINT agent_sale_deliveries_channel_check;
ALTER TABLE agent_sale_deliveries ADD CONSTRAINT agent_sale_deliveries_channel_check
 CHECK(channel IN ('receipt','sms','both','paper'));
ALTER TABLE agent_sale_deliveries ADD CONSTRAINT paper_receipt_is_unpaired
 CHECK(channel<>'paper' OR paired_customer_id IS NULL);
