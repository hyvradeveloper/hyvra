CREATE TABLE "card_types" (
	"card_id" uuid PRIMARY KEY NOT NULL,
	"card_type" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "card_types" ADD CONSTRAINT "card_types_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE no action ON UPDATE no action;