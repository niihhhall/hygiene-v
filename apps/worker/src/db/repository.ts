/**
 * Persistence contract. Two implementations must behave identically (enforced by
 * test/db/repository.contract.test.ts): `DrizzleRepository` (Neon in production, PGlite in
 * tests) and `MemoryRepository` (dry-run script and unit tests).
 *
 * Neon's HTTP driver has no interactive transactions, so every method is a single atomic
 * statement or is safe to repeat (idempotent upserts).
 */
import type {
  AgentName,
  AgentRunStatus,
  CandidateDraft,
  EmailPattern,
  ImportStatus,
  ListLeadsQuery,
  NormalizedLead,
  ProviderHealthState,
  RunMode,
  VerificationStatus,
} from "@hygiene/shared";
import type {
  AgentRunRow,
  CsvImportRow,
  EmailCandidateRow,
  LeadRow,
  LinkedInResultRow,
  NewLinkedInResultRow,
  ProviderHealthRow,
  ProviderResponseRow,
} from "./schema";

/** Columns written by agents after normalization (hygiene results). */
export type LeadPatch = Partial<
  Pick<
    LeadRow,
    | "linkedinUrl"
    | "linkedinStatus"
    | "emailStatus"
    | "verifiedEmail"
    | "researchStatus"
    | "nextAction"
    | "notes"
    | "hygieneStatus"
    | "lastHygieneRunAt"
    | "airtableRecordId"
    | "airtableSyncStatus"
    | "lastSyncedAt"
  >
>;

export type CandidatePatch = Partial<
  Pick<
    EmailCandidateRow,
    "verificationStatus" | "verificationProvider" | "providerResponse" | "checkedAt"
  >
>;

export interface UpsertLeadResult {
  lead: LeadRow;
  inserted: boolean;
}

export interface NewProviderResponse {
  leadId: string | null;
  provider: string;
  endpoint: string;
  requestHash: string;
  requestPayload: unknown;
  responsePayload: unknown;
  statusCode: number | null;
  success: boolean;
  creditsUsed: number;
  durationMs: number | null;
}

export interface NewAgentRun {
  leadId: string | null;
  agentName: AgentName;
  runKey: string | null;
  mode: RunMode;
  input: unknown;
}

export interface FinishAgentRun {
  status: Exclude<AgentRunStatus, "running">;
  output?: unknown;
  error?: string | null;
}

export interface PatternStat {
  pattern: EmailPattern;
  status: VerificationStatus;
  count: number;
}

export interface ProviderHealthUpdate {
  state: ProviderHealthState;
  cooldownUntil?: Date | null;
  lastError?: string | null;
  creditsRemaining?: number | null;
}

export interface AirtableSyncResultRow {
  /** Internal lead uuid. */
  id: string;
  status: "synced" | "failed";
  /** Airtable record id; null keeps the stored one. */
  recordId: string | null;
}

export interface Repository {
  // ---- leads ----
  /** Insert or update CSV-derived fields by lead_id. Hygiene results are never overwritten. */
  upsertLead(lead: NormalizedLead): Promise<UpsertLeadResult>;
  /**
   * Same as `upsertLead` for many leads in a few statements (bulk import). Results are in
   * input order. lead_ids must be unique (deduplicate first); duplicates are rejected.
   */
  upsertLeads(leads: readonly NormalizedLead[]): Promise<UpsertLeadResult[]>;
  /** Leads with these external ids, in no particular order; unknown ids are skipped. */
  listLeadsByLeadIds(leadIds: readonly string[]): Promise<LeadRow[]>;
  /** Records Airtable sync outcomes for many leads at once. */
  setAirtableSyncResults(results: readonly AirtableSyncResultRow[], syncedAt: Date): Promise<void>;
  getLeadByLeadId(leadId: string): Promise<LeadRow | null>;
  getLeadById(id: string): Promise<LeadRow | null>;
  updateLead(id: string, patch: LeadPatch): Promise<LeadRow>;
  listLeads(query: ListLeadsQuery): Promise<{ rows: LeadRow[]; total: number }>;
  listLeadsBySyncStatus(status: "failed" | "pending", limit: number): Promise<LeadRow[]>;

  // ---- email candidates ----
  /** Adds new candidates; existing (lead, email) pairs keep their verification state. */
  upsertCandidates(leadId: string, drafts: readonly CandidateDraft[]): Promise<EmailCandidateRow[]>;
  listCandidates(leadId: string): Promise<EmailCandidateRow[]>;
  updateCandidate(id: string, patch: CandidatePatch): Promise<EmailCandidateRow>;
  /** Marks exactly one candidate selected (or none when null), atomically. */
  selectCandidate(leadId: string, candidateId: string | null): Promise<void>;
  /** Latest final verification of this address on any lead (cross-lead cache). */
  findVerifiedCandidateByEmail(email: string): Promise<EmailCandidateRow | null>;
  /** Pattern × status counts over checked pattern candidates (learned order). */
  patternStats(): Promise<PatternStat[]>;

  // ---- linkedin ----
  insertLinkedInResult(row: Omit<NewLinkedInResultRow, "id">): Promise<LinkedInResultRow>;
  latestLinkedInResult(leadId: string): Promise<LinkedInResultRow | null>;

  // ---- audit ----
  startAgentRun(run: NewAgentRun): Promise<AgentRunRow>;
  /**
   * Inserts runs that are already finished (bulk import). Idempotent: an existing run with the
   * same run key, agent name and lead is replaced, so a retried import never duplicates rows.
   */
  insertFinishedAgentRuns(runs: readonly (NewAgentRun & FinishAgentRun)[]): Promise<void>;
  finishAgentRun(id: string, result: FinishAgentRun): Promise<AgentRunRow>;
  listAgentRuns(leadId: string, limit?: number): Promise<AgentRunRow[]>;

  // ---- provider responses ----
  insertProviderResponse(row: NewProviderResponse): Promise<ProviderResponseRow>;
  /** Most recent successful response with this hash created at or after `since`. */
  findCachedResponse(requestHash: string, since: Date): Promise<ProviderResponseRow | null>;
  /** Sum of credits_used for the given providers (optionally since a date). */
  creditsUsed(providers: readonly string[], since?: Date): Promise<number>;

  // ---- provider health ----
  getProviderHealth(provider: string): Promise<ProviderHealthRow | null>;
  listProviderHealth(): Promise<ProviderHealthRow[]>;
  setProviderHealth(provider: string, update: ProviderHealthUpdate): Promise<ProviderHealthRow>;

  // ---- csv imports ----
  /** Returns the existing import when identical content was uploaded before. */
  createImport(input: {
    filename: string | null;
    csvText: string;
    contentSha256: string;
    options: unknown;
  }): Promise<{
    row: CsvImportRow;
    created: boolean;
  }>;
  getImport(id: string): Promise<CsvImportRow | null>;
  updateImport(
    id: string,
    patch: Partial<
      Pick<CsvImportRow, "status" | "options" | "summary" | "invalidRows" | "finishedAt">
    > & {
      status?: ImportStatus;
    },
  ): Promise<CsvImportRow>;
}

export class NotFoundError extends Error {
  override readonly name = "NotFoundError";
  constructor(entity: string, id: string) {
    super(`${entity} not found: ${id}`);
  }
}

/** Rejects a bulk upsert with repeated lead_ids (Postgres cannot update a row twice). */
export function assertUniqueLeadIds(leads: readonly NormalizedLead[]): void {
  const seen = new Set<string>();
  for (const l of leads) {
    if (seen.has(l.lead_id)) throw new Error(`duplicate lead_id in bulk upsert: ${l.lead_id}`);
    seen.add(l.lead_id);
  }
}

/** Fields the CSV import owns; everything else on `leads` belongs to the agents. */
export function leadInsertValues(lead: NormalizedLead) {
  return {
    leadId: lead.lead_id,
    fullName: lead.full_name,
    firstName: lead.first_name,
    middleName: lead.middle_name,
    lastName: lead.last_name,
    jobTitle: lead.job_title,
    companyName: lead.company_name,
    companyDomain: lead.company_domain,
    companyWebsite: lead.company_website,
    linkedinUrl: lead.linkedin_url,
    linkedinStatus: lead.linkedin_status,
    emailRaw: lead.email_raw,
    emailMasked: lead.email_masked,
    emailDomain: lead.email_domain,
    emailLocalMasked: lead.email_local_masked,
    emailFirstInitial: lead.email_first_initial,
    emailStatus: lead.email_status,
    country: lead.country,
    campaignStatus: lead.campaign_status,
    priorEmailsSent: lead.prior_emails_sent,
    priorReplies: lead.prior_replies,
    latestSentAt: lead.latest_sent_at,
    latestReplyAt: lead.latest_reply_at,
    previousContext: lead.previous_context,
    notes: lead.notes,
  } as const;
}

/**
 * On re-import, update descriptive CSV fields but keep agent-owned state
 * (statuses after the first check, verified email, next action, sync state).
 */
export const CSV_UPDATABLE_FIELDS = [
  "fullName",
  "firstName",
  "middleName",
  "lastName",
  "jobTitle",
  "companyName",
  "companyDomain",
  "companyWebsite",
  "linkedinUrl",
  "emailRaw",
  "emailMasked",
  "emailDomain",
  "emailLocalMasked",
  "emailFirstInitial",
  "country",
  "campaignStatus",
  "priorEmailsSent",
  "priorReplies",
  "latestSentAt",
  "latestReplyAt",
  "previousContext",
] as const;

/** Final (non-pending) verification statuses usable as a cross-lead cache. */
export const FINAL_VERIFICATION_STATUSES: readonly VerificationStatus[] = [
  "safe",
  "risky",
  "invalid",
  "catch_all",
];
