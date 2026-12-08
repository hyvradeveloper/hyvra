CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"address" "bytea" NOT NULL,
	"number" char(8),
	"device_pubkey" "bytea",
	"tier" smallint DEFAULT 0 NOT NULL,
	"frozen" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accounts_address_unique" UNIQUE("address"),
	CONSTRAINT "accounts_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor" text,
	"action" text NOT NULL,
	"subject" text,
	"details" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "card_balances" (
	"card_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"balance" numeric NOT NULL,
	CONSTRAINT "card_balances_card_id_at_pk" PRIMARY KEY("card_id","at"),
	CONSTRAINT "card_balances_balance_int_chk" CHECK ("card_balances"."balance" = trunc("card_balances"."balance"))
);
--> statement-breakpoint
CREATE TABLE "card_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"card_id" uuid,
	"account_id" uuid NOT NULL,
	"reload_order_id" bigint,
	"kind" text NOT NULL,
	"amount" numeric,
	"provider_txn_id" text,
	"status" text NOT NULL,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_operations_amount_int_chk" CHECK ("card_operations"."amount" = trunc("card_operations"."amount"))
);
--> statement-breakpoint
CREATE TABLE "card_txns" (
	"id" text PRIMARY KEY NOT NULL,
	"card_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"amount" numeric NOT NULL,
	"currency" char(3) NOT NULL,
	"mcc" char(4),
	"merchant" text,
	"status" text NOT NULL,
	"eligible" boolean DEFAULT false NOT NULL,
	CONSTRAINT "card_txns_amount_int_chk" CHECK ("card_txns"."amount" = trunc("card_txns"."amount"))
);
--> statement-breakpoint
CREATE TABLE "card_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_scope" text DEFAULT '' NOT NULL,
	"provider_event_id" text NOT NULL,
	"event_at" timestamp with time zone,
	"payload_hash" text NOT NULL,
	"type" text,
	"payload" jsonb,
	"processed_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_card_id" text,
	"card_ref" "bytea",
	"status" text NOT NULL,
	"last4" char(4),
	CONSTRAINT "cards_provider_card_id_unique" UNIQUE("provider_card_id"),
	CONSTRAINT "cards_card_ref_unique" UNIQUE("card_ref")
);
--> statement-breakpoint
CREATE TABLE "eligibility" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"stock_ok" boolean DEFAULT false NOT NULL,
	"country_ip" char(2),
	"residence_sig" "bytea",
	"checked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "epoch_files" (
	"epoch" integer PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "epoch_routes" (
	"epoch" integer NOT NULL,
	"route" text NOT NULL,
	"usd" numeric NOT NULL,
	"units" numeric NOT NULL,
	"exec_price" numeric,
	"tx" "bytea",
	"root" "bytea",
	CONSTRAINT "epoch_routes_epoch_route_pk" PRIMARY KEY("epoch","route"),
	CONSTRAINT "epoch_routes_usd_int_chk" CHECK ("epoch_routes"."usd" = trunc("epoch_routes"."usd")),
	CONSTRAINT "epoch_routes_units_int_chk" CHECK ("epoch_routes"."units" = trunc("epoch_routes"."units")),
	CONSTRAINT "epoch_routes_exec_price_int_chk" CHECK ("epoch_routes"."exec_price" = trunc("epoch_routes"."exec_price"))
);
--> statement-breakpoint
CREATE TABLE "epochs" (
	"epoch" integer PRIMARY KEY NOT NULL,
	"pool_usd" numeric,
	"demand_usd" numeric,
	"scale" numeric,
	"status" text NOT NULL,
	"published_cid" text,
	CONSTRAINT "epochs_pool_usd_int_chk" CHECK ("epochs"."pool_usd" = trunc("epochs"."pool_usd")),
	CONSTRAINT "epochs_demand_usd_int_chk" CHECK ("epochs"."demand_usd" = trunc("epochs"."demand_usd")),
	CONSTRAINT "epochs_scale_int_chk" CHECK ("epochs"."scale" = trunc("epochs"."scale"))
);
--> statement-breakpoint
CREATE TABLE "floats" (
	"chain" text NOT NULL,
	"asset" text NOT NULL,
	"balance" numeric NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "floats_balance_int_chk" CHECK ("floats"."balance" = trunc("floats"."balance"))
);
--> statement-breakpoint
CREATE TABLE "hyper_links" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"hyper_address" "bytea",
	"sig" "bytea",
	"linked_at" timestamp with time zone,
	"pending_address" "bytea",
	"pending_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "indexed_logs" (
	"chain_id" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"tx_hash" text NOT NULL,
	"contract" text NOT NULL,
	"event" text NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undo" jsonb
);
--> statement-breakpoint
CREATE TABLE "kv" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"body" jsonb NOT NULL,
	"read_at" timestamp with time zone,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reload_orders" (
	"id" bigint PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"card_id" uuid,
	"amount" numeric NOT NULL,
	"fee" numeric NOT NULL,
	"status" text NOT NULL,
	"provider_ref" text,
	"auto" boolean DEFAULT false NOT NULL,
	"opened_tx" "bytea",
	"settled_tx" "bytea",
	"deadline" timestamp with time zone NOT NULL,
	CONSTRAINT "reload_orders_amount_int_chk" CHECK ("reload_orders"."amount" = trunc("reload_orders"."amount")),
	CONSTRAINT "reload_orders_fee_int_chk" CHECK ("reload_orders"."fee" = trunc("reload_orders"."fee"))
);
--> statement-breakpoint
CREATE TABLE "reward_leaves" (
	"epoch" integer NOT NULL,
	"account_id" uuid NOT NULL,
	"route" text NOT NULL,
	"usd" numeric NOT NULL,
	"units" numeric NOT NULL,
	"status" text NOT NULL,
	"ref" text,
	CONSTRAINT "reward_leaves_epoch_account_id_route_pk" PRIMARY KEY("epoch","account_id","route"),
	CONSTRAINT "reward_leaves_usd_int_chk" CHECK ("reward_leaves"."usd" = trunc("reward_leaves"."usd")),
	CONSTRAINT "reward_leaves_units_int_chk" CHECK ("reward_leaves"."units" = trunc("reward_leaves"."units"))
);
--> statement-breakpoint
CREATE TABLE "reward_prefs" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"mix" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "risk_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid,
	"kind" text NOT NULL,
	"detail" jsonb,
	"action" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid,
	"kind" text NOT NULL,
	"address" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"fresh_until" timestamp with time zone,
	"user_agent" text,
	"ip_hash" text,
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "sessions_kind_chk" CHECK ("sessions"."kind" in ('user', 'admin'))
);
--> statement-breakpoint
ALTER TABLE "card_balances" ADD CONSTRAINT "card_balances_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_operations" ADD CONSTRAINT "card_operations_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_operations" ADD CONSTRAINT "card_operations_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_txns" ADD CONSTRAINT "card_txns_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cards" ADD CONSTRAINT "cards_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eligibility" ADD CONSTRAINT "eligibility_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hyper_links" ADD CONSTRAINT "hyper_links_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reload_orders" ADD CONSTRAINT "reload_orders_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reload_orders" ADD CONSTRAINT "reload_orders_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reward_leaves" ADD CONSTRAINT "reward_leaves_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reward_prefs" ADD CONSTRAINT "reward_prefs_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_action_idx" ON "audit_log" USING btree ("action");--> statement-breakpoint
CREATE INDEX "card_operations_status_lease_idx" ON "card_operations" USING btree ("status","lease_until");--> statement-breakpoint
CREATE INDEX "card_txns_card_at_idx" ON "card_txns" USING btree ("card_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "card_webhook_events_uq" ON "card_webhook_events" USING btree ("provider_scope","provider_event_id");--> statement-breakpoint
CREATE INDEX "floats_chain_asset_at_idx" ON "floats" USING btree ("chain","asset","at");--> statement-breakpoint
CREATE UNIQUE INDEX "indexed_logs_uq" ON "indexed_logs" USING btree ("chain_id","tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "indexed_logs_block_idx" ON "indexed_logs" USING btree ("chain_id","block_number");--> statement-breakpoint
CREATE INDEX "notifications_account_at_idx" ON "notifications" USING btree ("account_id","at");--> statement-breakpoint
CREATE INDEX "reload_orders_account_idx" ON "reload_orders" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "reload_orders_status_idx" ON "reload_orders" USING btree ("status");--> statement-breakpoint
CREATE INDEX "risk_events_kind_at_idx" ON "risk_events" USING btree ("kind","at");--> statement-breakpoint
CREATE INDEX "sessions_account_idx" ON "sessions" USING btree ("account_id");