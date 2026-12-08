CREATE TABLE "autoreload_rules" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"card_id" uuid NOT NULL,
	"floor" numeric NOT NULL,
	"target" numeric NOT NULL,
	"daily_cap" numeric NOT NULL,
	"max_per_reload" numeric NOT NULL,
	"session_key_address" "bytea" NOT NULL,
	"session_key_enc" text,
	"expires_at" timestamp with time zone NOT NULL,
	"installed_tx" "bytea",
	"status" text NOT NULL,
	"pending_order_ref" "bytea",
	"pending_op_hash" "bytea",
	"pending_at" timestamp with time zone,
	"last_skip" text,
	"expiry_notice_at" timestamp with time zone,
	"paused_notice_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "autoreload_rules_floor_int_chk" CHECK ("autoreload_rules"."floor" = trunc("autoreload_rules"."floor")),
	CONSTRAINT "autoreload_rules_target_int_chk" CHECK ("autoreload_rules"."target" = trunc("autoreload_rules"."target")),
	CONSTRAINT "autoreload_rules_daily_cap_int_chk" CHECK ("autoreload_rules"."daily_cap" = trunc("autoreload_rules"."daily_cap")),
	CONSTRAINT "autoreload_rules_max_per_reload_int_chk" CHECK ("autoreload_rules"."max_per_reload" = trunc("autoreload_rules"."max_per_reload"))
);
--> statement-breakpoint
ALTER TABLE "autoreload_rules" ADD CONSTRAINT "autoreload_rules_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autoreload_rules" ADD CONSTRAINT "autoreload_rules_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "autoreload_rules_status_idx" ON "autoreload_rules" USING btree ("status");