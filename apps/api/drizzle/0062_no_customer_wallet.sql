ALTER TABLE "errands" ALTER COLUMN "pay_with" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "sender_name" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "sender_bank" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "sender_mismatch" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "unanswered_at" timestamp with time zone;