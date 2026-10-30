/**
 * Neon Postgres schema — mirrors docs/DATABASE_SCHEMA.md. Status columns are `text`;
 * allowed values are the Zod enums in @hygiene/shared (no migration needed to add one).
 * Generate migrations with `pnpm db:generate`; never edit an applied migration.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();
const updatedAt = () =>
  ts("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

export const leads = pgTable(
  "leads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: text("lead_id").notNull(),
    fullName: text("full_name"),
    firstName: text("first_name"),
    middleName: text("middle_name"),
    lastName: text("last_name"),
    jobTitle: text("job_title"),
    companyName: text("company_name"),
    companyDomain: text("company_domain"),
    companyWebsite: text("company_website"),
    linkedinUrl: text("linkedin_url"),
    linkedinStatus: text("linkedin_status").notNull(),
    emailRaw: text("email_raw"),
    emailMasked: boolean("email_masked").notNull().default(false),
    emailDomain: text("email_domain"),
    emailLocalMasked: text("email_local_masked"),
    emailFirstInitial: text("email_first_initial"),
    emailStatus: text("email_status").notNull(),
    verifiedEmail: text("verified_email"),
    country: text("country"),
    campaignStatus: text("campaign_status"),
    priorEmailsSent: integer("prior_emails_sent").notNull().default(0),
    priorReplies: integer("prior_replies").notNull().default(0),
    latestSentAt: ts("latest_sent_at"),
    latestReplyAt: ts("latest_reply_at"),
    previousContext: text("previous_context"),
    // Scoring columns — deferred to Phase 2, stay null in Phase 1.
    fitScore: integer("fit_score"),
    intentScore: integer("intent_score"),
    totalScore: integer("total_score"),
    tier: text("tier"),
    campaignTrack: text("campaign_track"),
    signalType: text("signal_type"),
    signalStrength: text("signal_strength"),
    scoreReasons: jsonb("score_reasons"),
    researchStatus: text("research_status").notNull().default("not_started"),
    nextAction: text("next_action"),
    notes: text("notes"),
    hygieneStatus: text("hygiene_status").notNull().default("pending"),
    lastHygieneRunAt: ts("last_hygiene_run_at"),
    airtableRecordId: text("airtable_record_id"),
    airtableSyncStatus: text("airtable_sync_status").notNull().default("pending"),
    lastSyncedAt: ts("last_synced_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("leads_lead_id_uq").on(t.leadId),
    index("leads_email_domain_idx").on(t.emailDomain),
    index("leads_linkedin_url_idx").on(t.linkedinUrl),
    index("leads_tier_idx").on(t.tier),
    index("leads_email_status_idx").on(t.emailStatus),
    index("leads_next_action_idx").on(t.nextAction),
    index("leads_airtable_failed_idx")
      .on(t.airtableSyncStatus)
      .where(sql`${t.airtableSyncStatus} = 'failed'`),
  ],
);

export const linkedinResults = pgTable(
  "linkedin_results",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    status: text("status").notNull(),
    profileFullName: text("profile_full_name"),
    profileTitle: text("profile_title"),
    profileCompany: text("profile_company"),
    profileLocation: text("profile_location"),
    publicIdentifier: text("public_identifier"),
    intentSignals: jsonb("intent_signals"),
    providerRequestId: text("provider_request_id"),
    rawResponse: jsonb("raw_response"),
    checkedAt: ts("checked_at").notNull().defaultNow(),
  },
  (t) => [
    index("linkedin_results_lead_id_idx").on(t.leadId),
    index("linkedin_results_lead_checked_idx").on(t.leadId, t.checkedAt.desc()),
  ],
);

export const emailCandidates = pgTable(
  "email_candidates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    candidateEmail: text("candidate_email").notNull(),
    pattern: text("pattern"),
    source: text("source").notNull(),
    confidenceScore: integer("confidence_score").notNull(),
    verificationStatus: text("verification_status").notNull().default("pending"),
    verificationProvider: text("verification_provider"),
    providerResponse: jsonb("provider_response"),
    isRoleAddress: boolean("is_role_address").notNull().default(false),
    isSelected: boolean("is_selected").notNull().default(false),
    checkedAt: ts("checked_at"),
  },
  (t) => [
    uniqueIndex("email_candidates_lead_email_uq").on(t.leadId, t.candidateEmail),
    uniqueIndex("email_candidates_one_selected_uq")
      .on(t.leadId)
      .where(sql`${t.isSelected}`),
    index("email_candidates_lead_id_idx").on(t.leadId),
  ],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id").references(() => leads.id, { onDelete: "cascade" }),
    agentName: text("agent_name").notNull(),
    status: text("status").notNull(),
    runKey: text("run_key"),
    mode: text("mode").notNull(),
    input: jsonb("input"),
    output: jsonb("output"),
    error: text("error"),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    index("agent_runs_lead_started_idx").on(t.leadId, t.startedAt.desc()),
    index("agent_runs_run_key_idx").on(t.runKey),
  ],
);

export const providerResponses = pgTable(
  "provider_responses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id").references(() => leads.id, { onDelete: "set null" }),
    provider: text("provider").notNull(),
    endpoint: text("endpoint").notNull(),
    requestHash: text("request_hash").notNull(),
    requestPayload: jsonb("request_payload"),
    responsePayload: jsonb("response_payload"),
    statusCode: integer("status_code"),
    success: boolean("success").notNull(),
    creditsUsed: integer("credits_used").notNull().default(0),
    durationMs: integer("duration_ms"),
    createdAt: createdAt(),
  },
  (t) => [
    index("provider_responses_lead_id_idx").on(t.leadId),
    index("provider_responses_cache_idx")
      .on(t.requestHash, t.createdAt.desc())
      .where(sql`${t.success}`),
    index("provider_responses_provider_created_idx").on(t.provider, t.createdAt),
  ],
);

export const csvImports = pgTable(
  "csv_imports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    filename: text("filename"),
    contentSha256: text("content_sha256").notNull(),
    csvText: text("csv_text").notNull(),
    status: text("status").notNull().default("uploaded"),
    options: jsonb("options"),
    summary: jsonb("summary"),
    invalidRows: jsonb("invalid_rows"),
    createdAt: createdAt(),
    finishedAt: ts("finished_at"),
  },
  (t) => [index("csv_imports_sha_idx").on(t.contentSha256)],
);

export const providerHealth = pgTable("provider_health", {
  provider: text("provider").primaryKey(),
  state: text("state").notNull().default("available"),
  cooldownUntil: ts("cooldown_until"),
  lastError: text("last_error"),
  creditsRemaining: integer("credits_remaining"),
  updatedAt: updatedAt(),
});

/**
 * LinkedIn outreach state (ADR 0004): one row per lead and mode, so dry-run rows never mix
 * with live ones and the hygiene `leads` row and its Airtable sync stay untouched. `hold`
 * is the owner's stop switch and only ever goes from false to true.
 */
export const linkedinOutreach = pgTable(
  "linkedin_outreach",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    mode: text("mode").notNull(),
    status: text("status").notNull().default("not_sent"),
    hold: boolean("hold").notNull().default(false),
    holdReason: text("hold_reason"),
    planDay: text("plan_day"),
    plannedFor: ts("planned_for"),
    addAttemptedAt: ts("add_attempted_at"),
    requestSentAt: ts("request_sent_at"),
    /** When the row became sent or sent_manually; the 21-day expiry counts from here. */
    pendingSince: ts("pending_since"),
    acceptedAt: ts("accepted_at"),
    alertedAt: ts("alerted_at"),
    lastCheckedAt: ts("last_checked_at"),
    detail: text("detail"),
    airtableSyncStatus: text("airtable_sync_status").notNull().default("pending"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("linkedin_outreach_lead_mode_uq").on(t.leadId, t.mode),
    index("linkedin_outreach_mode_status_idx").on(t.mode, t.status),
    index("linkedin_outreach_mode_sent_idx").on(t.mode, t.requestSentAt),
  ],
);

export type LeadRow = typeof leads.$inferSelect;
export type NewLeadRow = typeof leads.$inferInsert;
export type LinkedInResultRow = typeof linkedinResults.$inferSelect;
export type NewLinkedInResultRow = typeof linkedinResults.$inferInsert;
export type EmailCandidateRow = typeof emailCandidates.$inferSelect;
export type NewEmailCandidateRow = typeof emailCandidates.$inferInsert;
export type AgentRunRow = typeof agentRuns.$inferSelect;
export type NewAgentRunRow = typeof agentRuns.$inferInsert;
export type ProviderResponseRow = typeof providerResponses.$inferSelect;
export type NewProviderResponseRow = typeof providerResponses.$inferInsert;
export type CsvImportRow = typeof csvImports.$inferSelect;
export type NewCsvImportRow = typeof csvImports.$inferInsert;
export type ProviderHealthRow = typeof providerHealth.$inferSelect;
export type LinkedinOutreachRow = typeof linkedinOutreach.$inferSelect;
export type NewLinkedinOutreachRow = typeof linkedinOutreach.$inferInsert;

/**
 * Every change taken from Airtable into Neon (MARKEYE-153): owner edits to watched lead
 * fields and rows the owner created in Airtable. Append-only audit log.
 */
export const airtableChanges = pgTable(
  "airtable_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id").references(() => leads.id, { onDelete: "cascade" }),
    airtableRecordId: text("airtable_record_id").notNull(),
    /** updated | created | duplicate | needs_details | invalid */
    action: text("action").notNull(),
    field: text("field"),
    oldValue: text("old_value"),
    newValue: text("new_value"),
    appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("airtable_changes_lead_idx").on(t.leadId),
    index("airtable_changes_applied_idx").on(t.appliedAt),
  ],
);

export type AirtableChangeRow = typeof airtableChanges.$inferSelect;
export type NewAirtableChangeRow = typeof airtableChanges.$inferInsert;
