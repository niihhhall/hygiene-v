CREATE TABLE "airtable_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid,
	"airtable_record_id" text NOT NULL,
	"action" text NOT NULL,
	"field" text,
	"old_value" text,
	"new_value" text,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "airtable_changes" ADD CONSTRAINT "airtable_changes_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "airtable_changes_lead_idx" ON "airtable_changes" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "airtable_changes_applied_idx" ON "airtable_changes" USING btree ("applied_at");