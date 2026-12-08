CREATE TABLE "passkeys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"credential_id" text NOT NULL,
	"rp_id" text NOT NULL,
	"pub_x" text NOT NULL,
	"pub_y" text NOT NULL,
	"device_pubkey" text NOT NULL,
	"counter" integer DEFAULT 0 NOT NULL,
	"address" text NOT NULL,
	"salt" numeric(78, 0) DEFAULT '0' NOT NULL,
	"deployed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sponsor_budget" (
	"key" text PRIMARY KEY NOT NULL,
	"spent_micros" bigint DEFAULT 0 NOT NULL,
	"reserved_micros" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sponsor_spend" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"prep_id" text NOT NULL,
	"account_id" text NOT NULL,
	"purpose" text NOT NULL,
	"day" date NOT NULL,
	"user_op_hash" text,
	"status" text NOT NULL,
	"reserved_micros" bigint NOT NULL,
	"actual_micros" bigint,
	"hype_usd_micros" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "passkeys_credential_id_uq" ON "passkeys" USING btree ("credential_id");--> statement-breakpoint
CREATE INDEX "passkeys_address_idx" ON "passkeys" USING btree ("address");--> statement-breakpoint
CREATE UNIQUE INDEX "sponsor_spend_prep_uq" ON "sponsor_spend" USING btree ("prep_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sponsor_spend_hash_uq" ON "sponsor_spend" USING btree ("user_op_hash");--> statement-breakpoint
CREATE INDEX "sponsor_spend_account_day_idx" ON "sponsor_spend" USING btree ("account_id","day");--> statement-breakpoint
CREATE INDEX "sponsor_spend_status_idx" ON "sponsor_spend" USING btree ("status");