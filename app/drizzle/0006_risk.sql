CREATE TABLE "program_state" (
	"id" text PRIMARY KEY NOT NULL,
	"active" text DEFAULT 'primary' NOT NULL,
	"orders_paused" boolean DEFAULT false NOT NULL,
	"bin" text,
	"note" text DEFAULT '' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "program_state_active_chk" CHECK ("program_state"."active" in ('primary', 'backup', 'paused'))
);
--> statement-breakpoint
CREATE TABLE "sanctioned_addresses" (
	"address" "bytea" PRIMARY KEY NOT NULL,
	"list_sha256" text NOT NULL,
	"list_date" text NOT NULL,
	"source" text DEFAULT 'ofac-sdn' NOT NULL,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL
);
