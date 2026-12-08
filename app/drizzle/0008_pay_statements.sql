CREATE TABLE "account_transfers" (
	"chain_id" integer NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"counterparty" "bytea" NOT NULL,
	"amount" numeric NOT NULL,
	"block_number" bigint NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "account_transfers_chain_id_tx_hash_log_index_account_id_pk" PRIMARY KEY("chain_id","tx_hash","log_index","account_id"),
	CONSTRAINT "account_transfers_amount_int_chk" CHECK ("account_transfers"."amount" = trunc("account_transfers"."amount")),
	CONSTRAINT "account_transfers_kind_chk" CHECK ("account_transfers"."kind" in ('pay_in', 'pay_out', 'fund_in'))
);
--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_transfers_account_at_idx" ON "account_transfers" USING btree ("account_id","at");