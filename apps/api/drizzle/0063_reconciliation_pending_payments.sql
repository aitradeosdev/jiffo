ALTER TABLE "reconciliation_runs" ADD COLUMN "pending_payments" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Checks before customers paid each errand counted the top-ups not yet paid or not: the same kind of money.
UPDATE "reconciliation_runs" SET "pending_payments" = "pending_deposits";
