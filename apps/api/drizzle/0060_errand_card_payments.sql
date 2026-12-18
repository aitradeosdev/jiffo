-- Errands paid with a saved card: charged when an agent accepts, and again whenever the errand needs more (a
-- higher price, the item amount, a tip). What is paid stays with the errand (the errand_paid ledger account)
-- until its escrows take it, and what is left when it ends goes back to the card. One card charge at a time per
-- errand, so two agents accepting at once never charge it twice.
ALTER TABLE "errands" ADD COLUMN "pay_with" text DEFAULT 'wallet' NOT NULL;--> statement-breakpoint
ALTER TABLE "errands" ADD COLUMN "card_id" uuid;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "errand_id" uuid;--> statement-breakpoint
ALTER TABLE "errands" ADD CONSTRAINT "errands_card_id_payment_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."payment_cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_errand_id_errands_id_fk" FOREIGN KEY ("errand_id") REFERENCES "public"."errands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payments_errand_idx" ON "payments" USING btree ("errand_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_errand_charge_uq" ON "payments" USING btree ("errand_id") WHERE "payments"."status" = 'pending' and "payments"."method" = 'card';