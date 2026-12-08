CREATE TABLE "usdc_inflows" (
	"chain_id" integer NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"from_address" "bytea" NOT NULL,
	"to_address" "bytea" NOT NULL,
	"amount" numeric NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "usdc_inflows_chain_id_tx_hash_log_index_pk" PRIMARY KEY("chain_id","tx_hash","log_index"),
	CONSTRAINT "usdc_inflows_amount_int_chk" CHECK ("usdc_inflows"."amount" = trunc("usdc_inflows"."amount"))
);
--> statement-breakpoint
CREATE INDEX "usdc_inflows_to_at_idx" ON "usdc_inflows" USING btree ("to_address","at");