-- Customers no longer check their ID, so nothing from their checks is kept: the records go, with the link from
-- each check they started to their account. Without a checked ID they get no account number of their own
-- either; top-ups made to one stay, as the money they are.
-- An own account number a payments provider issued takes transfers until it is closed there, and this table is
-- the only record of whose it is. So none may be open at a real provider when it goes: the fake bank of
-- development issues none anyone can pay into.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "fixed_accounts" WHERE "provider" <> 'fake' AND "status" <> 'failed') THEN
    RAISE EXCEPTION 'Customers still have own account numbers open at a payments provider. Close each at its provider, and keep a list of whose each was, then delete their rows from fixed_accounts and migrate again.';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "deposits" DROP CONSTRAINT "deposits_fixed_account_id_fixed_accounts_id_fk";--> statement-breakpoint
ALTER TABLE "deposits" DROP COLUMN "fixed_account_id";--> statement-breakpoint
DROP TABLE "customer_verifications";--> statement-breakpoint
DROP TABLE "fixed_accounts";--> statement-breakpoint
DELETE FROM "identity_references" WHERE "reference" LIKE 'cid-%';--> statement-breakpoint
DELETE FROM "identity_attempts" WHERE "reference" LIKE 'cid-%';