CREATE TABLE "hl_deliveries" (
	"epoch" integer NOT NULL,
	"account_id" uuid NOT NULL,
	"destination" "bytea",
	"amount" numeric NOT NULL,
	"remainder" numeric DEFAULT '0' NOT NULL,
	"activation_micros" numeric DEFAULT '0' NOT NULL,
	"nonce_ms" bigint NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"hl_hash" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hl_deliveries_epoch_account_id_pk" PRIMARY KEY("epoch","account_id"),
	CONSTRAINT "hl_deliveries_amount_int_chk" CHECK ("hl_deliveries"."amount" = trunc("hl_deliveries"."amount")),
	CONSTRAINT "hl_deliveries_remainder_int_chk" CHECK ("hl_deliveries"."remainder" = trunc("hl_deliveries"."remainder")),
	CONSTRAINT "hl_deliveries_activation_int_chk" CHECK ("hl_deliveries"."activation_micros" = trunc("hl_deliveries"."activation_micros")),
	CONSTRAINT "hl_deliveries_status_chk" CHECK ("hl_deliveries"."status" in ('pending', 'sent', 'confirmed', 'fallback'))
);
--> statement-breakpoint
ALTER TABLE "hl_deliveries" ADD CONSTRAINT "hl_deliveries_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hl_deliveries_status_idx" ON "hl_deliveries" USING btree ("status");