CREATE TABLE "agent_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid,
	"agent_name" text NOT NULL,
	"status" text NOT NULL,
	"run_key" text,
	"mode" text NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "csv_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"filename" text,
	"content_sha256" text NOT NULL,
	"csv_text" text NOT NULL,
	"status" text DEFAULT 'uploaded' NOT NULL,
	"options" jsonb,
	"summary" jsonb,
	"invalid_rows" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "email_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"candidate_email" text NOT NULL,
	"pattern" text,
	"source" text NOT NULL,
	"confidence_score" integer NOT NULL,
	"verification_status" text DEFAULT 'pending' NOT NULL,
	"verification_provider" text,
	"provider_response" jsonb,
	"is_role_address" boolean DEFAULT false NOT NULL,
	"is_selected" boolean DEFAULT false NOT NULL,
	"checked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "leads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" text NOT NULL,
	"full_name" text,
	"first_name" text,
	"middle_name" text,
	"last_name" text,
	"job_title" text,
	"company_name" text,
	"company_domain" text,
	"company_website" text,
	"linkedin_url" text,
	"linkedin_status" text NOT NULL,
	"email_raw" text,
	"email_masked" boolean DEFAULT false NOT NULL,
	"email_domain" text,
	"email_local_masked" text,
	"email_first_initial" text,
	"email_status" text NOT NULL,
	"verified_email" text,
	"country" text,
	"campaign_status" text,
	"prior_emails_sent" integer DEFAULT 0 NOT NULL,
	"prior_replies" integer DEFAULT 0 NOT NULL,
	"latest_sent_at" timestamp with time zone,
	"latest_reply_at" timestamp with time zone,
	"previous_context" text,
	"fit_score" integer,
	"intent_score" integer,
	"total_score" integer,
	"tier" text,
	"campaign_track" text,
	"signal_type" text,
	"signal_strength" text,
	"score_reasons" jsonb,
	"research_status" text DEFAULT 'not_started' NOT NULL,
	"next_action" text,
	"notes" text,
	"hygiene_status" text DEFAULT 'pending' NOT NULL,
	"last_hygiene_run_at" timestamp with time zone,
	"airtable_record_id" text,
	"airtable_sync_status" text DEFAULT 'pending' NOT NULL,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "linkedin_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"status" text NOT NULL,
	"profile_full_name" text,
	"profile_title" text,
	"profile_company" text,
	"profile_location" text,
	"public_identifier" text,
	"intent_signals" jsonb,
	"provider_request_id" text,
	"raw_response" jsonb,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_health" (
	"provider" text PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'available' NOT NULL,
	"cooldown_until" timestamp with time zone,
	"last_error" text,
	"credits_remaining" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_responses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid,
	"provider" text NOT NULL,
	"endpoint" text NOT NULL,
	"request_hash" text NOT NULL,
	"request_payload" jsonb,
	"response_payload" jsonb,
	"status_code" integer,
	"success" boolean NOT NULL,
	"credits_used" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_candidates" ADD CONSTRAINT "email_candidates_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linkedin_results" ADD CONSTRAINT "linkedin_results_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_responses" ADD CONSTRAINT "provider_responses_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_runs_lead_started_idx" ON "agent_runs" USING btree ("lead_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "agent_runs_run_key_idx" ON "agent_runs" USING btree ("run_key");--> statement-breakpoint
CREATE INDEX "csv_imports_sha_idx" ON "csv_imports" USING btree ("content_sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "email_candidates_lead_email_uq" ON "email_candidates" USING btree ("lead_id","candidate_email");--> statement-breakpoint
CREATE UNIQUE INDEX "email_candidates_one_selected_uq" ON "email_candidates" USING btree ("lead_id") WHERE "email_candidates"."is_selected";--> statement-breakpoint
CREATE INDEX "email_candidates_lead_id_idx" ON "email_candidates" USING btree ("lead_id");--> statement-breakpoint
CREATE UNIQUE INDEX "leads_lead_id_uq" ON "leads" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "leads_email_domain_idx" ON "leads" USING btree ("email_domain");--> statement-breakpoint
CREATE INDEX "leads_linkedin_url_idx" ON "leads" USING btree ("linkedin_url");--> statement-breakpoint
CREATE INDEX "leads_tier_idx" ON "leads" USING btree ("tier");--> statement-breakpoint
CREATE INDEX "leads_email_status_idx" ON "leads" USING btree ("email_status");--> statement-breakpoint
CREATE INDEX "leads_next_action_idx" ON "leads" USING btree ("next_action");--> statement-breakpoint
CREATE INDEX "leads_airtable_failed_idx" ON "leads" USING btree ("airtable_sync_status") WHERE "leads"."airtable_sync_status" = 'failed';--> statement-breakpoint
CREATE INDEX "linkedin_results_lead_id_idx" ON "linkedin_results" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "linkedin_results_lead_checked_idx" ON "linkedin_results" USING btree ("lead_id","checked_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "provider_responses_lead_id_idx" ON "provider_responses" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "provider_responses_cache_idx" ON "provider_responses" USING btree ("request_hash","created_at" DESC NULLS LAST) WHERE "provider_responses"."success";--> statement-breakpoint
CREATE INDEX "provider_responses_provider_created_idx" ON "provider_responses" USING btree ("provider","created_at");