CREATE TABLE "card_emails" (
	"card_id" uuid PRIMARY KEY NOT NULL,
	"slot" smallint NOT NULL,
	"email_hash" "bytea" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_pay_ops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_id" uuid NOT NULL,
	"user_op_hash" "bytea" NOT NULL,
	"nonce" numeric NOT NULL,
	"relay_request_id" text NOT NULL,
	"amount_in" numeric NOT NULL,
	"fee" numeric DEFAULT '0' NOT NULL,
	"result" text,
	"tx_hash" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_pay_ops_nonce_int_chk" CHECK ("card_pay_ops"."nonce" = trunc("card_pay_ops"."nonce")),
	CONSTRAINT "card_pay_ops_amount_in_int_chk" CHECK ("card_pay_ops"."amount_in" = trunc("card_pay_ops"."amount_in")),
	CONSTRAINT "card_pay_ops_fee_int_chk" CHECK ("card_pay_ops"."fee" = trunc("card_pay_ops"."fee")),
	CONSTRAINT "card_pay_ops_result_chk" CHECK ("card_pay_ops"."result" is null or "card_pay_ops"."result" in ('landed', 'reverted', 'dead'))
);
--> statement-breakpoint
CREATE TABLE "card_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"card_id" uuid,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"amount" numeric NOT NULL,
	"on_card_amount" numeric,
	"fee_due" numeric DEFAULT '0' NOT NULL,
	"fee_paid" numeric DEFAULT '0' NOT NULL,
	"network" text NOT NULL,
	"izipay_card_id" text,
	"izipay_topup_id" text,
	"payment_id" text NOT NULL,
	"pay_address" text NOT NULL,
	"pay_amount" text NOT NULL,
	"invoice_expires_at" timestamp with time zone NOT NULL,
	"email_slot" smallint,
	"max_total" numeric,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "card_payments_amount_int_chk" CHECK ("card_payments"."amount" = trunc("card_payments"."amount")),
	CONSTRAINT "card_payments_on_card_int_chk" CHECK ("card_payments"."on_card_amount" = trunc("card_payments"."on_card_amount")),
	CONSTRAINT "card_payments_fee_due_int_chk" CHECK ("card_payments"."fee_due" = trunc("card_payments"."fee_due")),
	CONSTRAINT "card_payments_fee_paid_int_chk" CHECK ("card_payments"."fee_paid" = trunc("card_payments"."fee_paid")),
	CONSTRAINT "card_payments_max_total_int_chk" CHECK ("card_payments"."max_total" = trunc("card_payments"."max_total")),
	CONSTRAINT "card_payments_kind_chk" CHECK ("card_payments"."kind" in ('issue', 'topup')),
	CONSTRAINT "card_payments_status_chk" CHECK (status in ('invoiced', 'deposited', 'processing', 'done', 'expired', 'refunded', 'review')),
	CONSTRAINT "card_payments_network_chk" CHECK ("card_payments"."network" in ('bsc', 'tron')),
	CONSTRAINT "card_payments_topup_card_chk" CHECK ("card_payments"."kind" = 'issue' or "card_payments"."card_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "card_emails" ADD CONSTRAINT "card_emails_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_pay_ops" ADD CONSTRAINT "card_pay_ops_payment_id_card_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."card_payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_payments" ADD CONSTRAINT "card_payments_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_payments" ADD CONSTRAINT "card_payments_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "card_pay_ops_hash_uq" ON "card_pay_ops" USING btree ("user_op_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "card_pay_ops_relay_uq" ON "card_pay_ops" USING btree ("relay_request_id");--> statement-breakpoint
CREATE INDEX "card_pay_ops_payment_idx" ON "card_pay_ops" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "card_payments_payment_id_uq" ON "card_payments" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "card_payments_open_issue_uq" ON "card_payments" USING btree ("account_id") WHERE kind = 'issue' and status in ('invoiced', 'deposited', 'processing', 'review');--> statement-breakpoint
CREATE UNIQUE INDEX "card_payments_open_topup_uq" ON "card_payments" USING btree ("card_id") WHERE kind = 'topup' and status in ('invoiced', 'deposited', 'processing', 'review');--> statement-breakpoint
CREATE INDEX "card_payments_status_idx" ON "card_payments" USING btree ("status");