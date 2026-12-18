-- Customers no longer check their ID, so nothing from their checks is kept: the records go, with the link from
-- each check they started to their account. Without a checked ID they get no account number of their own
-- either; top-ups made to one stay, as the money they are.
ALTER TABLE "deposits" DROP CONSTRAINT "deposits_fixed_account_id_fixed_accounts_id_fk";--> statement-breakpoint
ALTER TABLE "deposits" DROP COLUMN "fixed_account_id";--> statement-breakpoint
DROP TABLE "customer_verifications";--> statement-breakpoint
DROP TABLE "fixed_accounts";--> statement-breakpoint
DELETE FROM "identity_references" WHERE "reference" LIKE 'cid-%';--> statement-breakpoint
DELETE FROM "identity_attempts" WHERE "reference" LIKE 'cid-%';
