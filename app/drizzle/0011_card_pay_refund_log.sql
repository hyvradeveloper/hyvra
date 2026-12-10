ALTER TABLE "card_payments" ADD COLUMN "refund_tx_hash" text;--> statement-breakpoint
ALTER TABLE "card_payments" ADD COLUMN "refund_log_index" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "card_payments_refund_log_uq" ON "card_payments" USING btree ("refund_tx_hash","refund_log_index");