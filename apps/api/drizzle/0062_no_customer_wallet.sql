ALTER TABLE "errands" ALTER COLUMN "pay_with" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "sender_name" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "sender_bank" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "sender_mismatch" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "unanswered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "accepting_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_accepting_agent_id_users_id_fk" FOREIGN KEY ("accepting_agent_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;