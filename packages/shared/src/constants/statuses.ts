/**
 * Status vocabularies used across the system. Stored as `text` in Postgres and validated
 * with the Zod enums in `../schemas/enums.ts`, so adding a value needs no migration.
 * Spec references are to docs/PHASE_1_SPEC.md.
 */

export const RUN_MODES = ["live", "dry_run", "test"] as const;

/** Spec §6.1 (initial) and §6.2 (after the LinkedIn check). */
export const LINKEDIN_STATUSES = [
  "present_needs_existence_check",
  "missing",
  "linkedin_live",
  "linkedin_not_found",
  "linkedin_unknown",
  "linkedin_error",
] as const;

/** Result of a single LinkedIn lookup (subset of LINKEDIN_STATUSES). */
export const LINKEDIN_RESULT_STATUSES = [
  "linkedin_live",
  "linkedin_not_found",
  "linkedin_unknown",
  "linkedin_error",
] as const;

/** Spec §6.1 (initial) and §6.4 (after verification). */
export const EMAIL_STATUSES = [
  "masked_needs_verification",
  "full_needs_verification",
  "missing",
  "verified",
  "multiple_valid_manual_review",
  "catch_all_manual_review",
  "no_valid_email",
  "verification_deferred",
] as const;

/** Per-candidate verification verdict (spec §6.4). `pending` = not yet checked. */
export const VERIFICATION_STATUSES = [
  "pending",
  "safe",
  "risky",
  "invalid",
  "catch_all",
  "unknown",
] as const;

export const VERIFICATION_VERDICTS = ["safe", "risky", "invalid", "catch_all", "unknown"] as const;

export const CANDIDATE_SOURCES = [
  "pattern",
  "parallel",
  "website",
  "manual",
  /** Email finder databases, the last step after guesses and Parallel (MARKEYE-102). */
  "prospeo",
  "hunter",
  /** A public page other than the firm's own site (directory, press). */
  "public_web",
] as const;

/** Spec §6.3. `firstinitiallast` from the master prompt is identical to `flast`. */
export const EMAIL_PATTERNS = [
  "first",
  "firstlast",
  "first.last",
  "flast",
  "first_last",
  "lastfirst",
  "last",
] as const;

/** Spec §6.5 (Phase 1 hygiene outcome). */
export const NEXT_ACTIONS = [
  "ready_for_phase_2",
  "needs_enrichment",
  "manual_review",
  "exclude",
  "no_valid_email",
] as const;

export const VERIFY_MODES = ["exhaustive", "learned_order"] as const;

/** Ordered failover chain (ADR 0001). */
export const VERIFIER_NAMES = ["bouncer", "emailable", "kickbox", "zerobounce"] as const;

export const PROVIDER_NAMES = [
  "brightdata",
  "parallel",
  ...VERIFIER_NAMES,
  "airtable",
  /** LinkedIn outreach (ADR 0004): HeyReach sends, Slack alerts the owner. */
  "heyreach",
  "slack",
] as const;

/** LinkedIn connection request status, in Neon and the Airtable `li_request_status` field (ADR 0004). */
export const LI_REQUEST_STATUSES = [
  "not_sent",
  "scheduled",
  "sent",
  "sent_manually",
  "already_connected",
  "accepted",
  "skipped_owner_hold",
  "pending_expired",
  "failed",
] as const;

/** LinkedIn outreach mode, separate from RUN_MODE; live only when both are live (ADR 0004). */
export const OUTREACH_MODES = ["live", "dry_run"] as const;

export const PROVIDER_HEALTH_STATES = [
  "available",
  "cooling_down",
  "exhausted",
  "misconfigured",
] as const;

/** Why a provider could not give a verdict; each triggers failover (ADR 0001). */
export const UNAVAILABLE_REASONS = [
  "rate_limited",
  "server_error",
  "timeout",
  "auth",
  "out_of_credits",
] as const;

export const AGENT_NAMES = [
  "normalizer",
  "linkedin",
  "email_reconstruction",
  "email_verification",
  "hygiene_outcome",
  "lead_scoring",
  "airtable_sync",
] as const;

export const AGENT_RUN_STATUSES = ["running", "succeeded", "failed", "skipped"] as const;
export const HYGIENE_STATUSES = ["pending", "running", "complete", "failed"] as const;
/**
 * `owner_edit` (MARKEYE-153): the owner changed this row in Airtable and Neon has not taken
 * the edit yet. No sweep writes such a row and it is not sent; the Airtable import copies the
 * edit and syncs the row.
 */
export const AIRTABLE_SYNC_STATUSES = [
  "pending",
  "synced",
  "failed",
  "skipped",
  "owner_edit",
] as const;
export const RESEARCH_STATUSES = [
  "not_started",
  "in_progress",
  "complete",
  "skipped",
  "failed",
] as const;
export const IMPORT_STATUSES = ["uploaded", "processing", "complete", "failed"] as const;

/** Values seen in the source CSV's campaign_status column. Unknown values are allowed. */
export const KNOWN_CAMPAIGN_STATUSES = [
  "no_reply",
  "hot_lead",
  "not_interested",
  "out_of_office",
  "email_changed",
] as const;

/** Generic role local-parts that are never promoted to verified_email (spec §6.3). */
export const ROLE_LOCAL_PARTS: ReadonlySet<string> = new Set([
  "info",
  "hello",
  "admin",
  "support",
  "contact",
  "office",
  "team",
  "sales",
  "accounts",
  "accounting",
  "billing",
  "mail",
  "hr",
  "help",
  "enquiries",
  "inquiries",
  "service",
  "noreply",
  "no-reply",
]);
