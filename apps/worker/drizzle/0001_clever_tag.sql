CREATE TABLE "linkedin_outreach" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"status" text DEFAULT 'not_sent' NOT NULL,
	"hold" boolean DEFAULT false NOT NULL,
	"hold_reason" text,
	"plan_day" text,
	"planned_for" timestamp with time zone,
	"add_attempted_at" timestamp with time zone,
	"request_sent_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"alerted_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"detail" text,
	"airtable_sync_status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "linkedin_outreach" ADD CONSTRAINT "linkedin_outreach_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "linkedin_outreach_lead_mode_uq" ON "linkedin_outreach" USING btree ("lead_id","mode");--> statement-breakpoint
CREATE INDEX "linkedin_outreach_mode_status_idx" ON "linkedin_outreach" USING btree ("mode","status");--> statement-breakpoint
CREATE INDEX "linkedin_outreach_mode_sent_idx" ON "linkedin_outreach" USING btree ("mode","request_sent_at");