/**
 * Airtable review sync (spec §7, ADR 0002, MARKEYE-64).
 *
 * One-way Neon → Airtable. Upserts on `lead_id` via the Airtable Web API
 * (PATCH /v0/{baseId}/{table} with performUpsert.fieldsToMergeOn, max 10 records per request).
 * Writes SYSTEM-OWNED fields only — reviewer fields are never in the payload, so manual edits
 * there are never overwritten. Failures are returned, never thrown into the workflow.
 */
import type { AirtableSyncResultRow, Repository } from "../db/repository";
import type { LeadRow } from "../db/schema";
import { HttpError, TimeoutError } from "../lib/errors";
import { systemClock, type Clock } from "../lib/utils";
import type { ReviewSink, ReviewSyncResult } from "../pipeline/services";
import { callProvider, type CallContext } from "./provider-client";

/** ADR 0002 — the only fields this system writes. */
export const SYSTEM_OWNED_FIELDS = [
  "lead_id",
  "full_name",
  "job_title",
  "company_name",
  "company_domain",
  "linkedin_url",
  "linkedin_status",
  "email_status",
  "verified_email",
  "fit_score",
  "intent_score",
  "total_score",
  "tier",
  "campaign_track",
  "signal_type",
  "signal_strength",
  "next_action",
  "notes",
  "last_synced_at",
] as const;

/** Never written by sync; created manually in the base for reviewers. */
export const REVIEWER_OWNED_FIELDS = ["reviewer_notes", "review_status", "override_email"] as const;

export const AIRTABLE_BATCH_SIZE = 10;

export interface AirtableConfig {
  apiToken: string;
  baseId: string;
  table: string;
}

export function toAirtableFields(
  lead: LeadRow,
  syncedAt: Date,
): Record<(typeof SYSTEM_OWNED_FIELDS)[number], string | number | null> {
  return {
    lead_id: lead.leadId,
    full_name: lead.fullName,
    job_title: lead.jobTitle,
    company_name: lead.companyName,
    company_domain: lead.companyDomain,
    linkedin_url: lead.linkedinUrl,
    linkedin_status: lead.linkedinStatus,
    email_status: lead.emailStatus,
    verified_email: lead.verifiedEmail,
    fit_score: lead.fitScore,
    intent_score: lead.intentScore,
    total_score: lead.totalScore,
    tier: lead.tier,
    campaign_track: lead.campaignTrack,
    signal_type: lead.signalType,
    signal_strength: lead.signalStrength,
    next_action: lead.nextAction,
    notes: lead.notes,
    last_synced_at: syncedAt.toISOString(),
  };
}

export interface BatchSyncResult {
  leadId: string;
  status: "synced" | "failed";
  recordId: string | null;
  error?: string;
}

/** Upserts up to 10 leads in one request. */
export async function upsertAirtableBatch(
  cfg: AirtableConfig,
  leads: readonly LeadRow[],
  ctx: CallContext,
  clock: Clock = systemClock,
): Promise<BatchSyncResult[]> {
  if (leads.length > AIRTABLE_BATCH_SIZE)
    throw new RangeError(`Airtable accepts at most ${AIRTABLE_BATCH_SIZE} records per request`);
  if (!leads.length) return [];
  const syncedAt = new Date(clock.now());
  const records = leads.map((l) => ({ fields: toAirtableFields(l, syncedAt) }));
  try {
    const res = await callProvider(ctx, {
      provider: "airtable",
      endpoint: `/v0/{base}/{table}`,
      method: "PATCH",
      url: `https://api.airtable.com/v0/${encodeURIComponent(cfg.baseId)}/${encodeURIComponent(cfg.table)}`,
      headers: { authorization: `Bearer ${cfg.apiToken}` },
      body: { performUpsert: { fieldsToMergeOn: ["lead_id"] }, records, typecast: true },
      // Stored payload: ids + statuses only (no names/emails), enough to audit what was sent.
      payload: {
        leadIds: leads.map((l) => l.leadId),
        fields: SYSTEM_OWNED_FIELDS,
        syncedAt: syncedAt.toISOString(),
      },
      cacheTtlMs: 0,
    });
    const returned =
      (res.body as { records?: { id?: string; fields?: { lead_id?: string } }[] } | null)
        ?.records ?? [];
    const idFor = new Map(returned.map((r) => [r.fields?.lead_id, r.id ?? null]));
    return leads.map((l) => ({
      leadId: l.leadId,
      status: "synced",
      recordId: idFor.get(l.leadId) ?? l.airtableRecordId ?? null,
    }));
  } catch (error) {
    const message =
      error instanceof HttpError
        ? `HTTP ${error.status}`
        : error instanceof TimeoutError || error instanceof TypeError
          ? error.message
          : String(error);
    return leads.map((l) => ({
      leadId: l.leadId,
      status: "failed",
      recordId: null,
      error: message,
    }));
  }
}

/** ReviewSink used by the hygiene workflow (one lead at a time). */
export function createAirtableSink(
  cfg: AirtableConfig,
  repo: Repository,
  clock: Clock = systemClock,
): ReviewSink {
  return {
    async syncLead(leadId: string, ctx: CallContext): Promise<ReviewSyncResult> {
      const lead = await repo.getLeadByLeadId(leadId);
      if (!lead) return { status: "skipped", error: "lead not found" };
      const [r] = await upsertAirtableBatch(cfg, [lead], ctx, clock);
      return r?.status === "synced"
        ? { status: "synced", recordId: r.recordId }
        : { status: "failed", error: r?.error ?? "unknown" };
    },
  };
}

export interface AirtableSyncSummary {
  attempted: number;
  synced: number;
  failed: number;
}

/**
 * Upserts the given leads in batches of 10 and records each lead's sync status, record id
 * and sync time. Failures are counted and stored, never thrown.
 */
export async function syncLeadsToAirtable(
  cfg: AirtableConfig,
  repo: Repository,
  leads: readonly LeadRow[],
  ctx: CallContext,
  clock: Clock = systemClock,
): Promise<AirtableSyncSummary> {
  const outcomes: AirtableSyncResultRow[] = [];
  for (let i = 0; i < leads.length; i += AIRTABLE_BATCH_SIZE) {
    const batch = leads.slice(i, i + AIRTABLE_BATCH_SIZE);
    for (const r of await upsertAirtableBatch(cfg, batch, ctx, clock)) {
      const lead = batch.find((l) => l.leadId === r.leadId);
      if (lead) outcomes.push({ id: lead.id, status: r.status, recordId: r.recordId });
    }
  }
  // One write for all outcomes. If it fails, Airtable already has the rows (upsert on
  // lead_id) and a rerun or the retry sweep records them; nothing is duplicated.
  await repo.setAirtableSyncResults(outcomes, new Date(clock.now()));
  const synced = outcomes.filter((o) => o.status === "synced").length;
  return { attempted: leads.length, synced, failed: outcomes.length - synced };
}

/** Retry sweep: re-sync leads whose last sync failed or never ran (MARKEYE-65). */
export async function sweepAirtable(
  cfg: AirtableConfig,
  repo: Repository,
  ctx: CallContext,
  options: { limit?: number; clock?: Clock } = {},
): Promise<AirtableSyncSummary> {
  const limit = options.limit ?? 50;
  const due = [
    ...(await repo.listLeadsBySyncStatus("failed", limit)),
    ...(await repo.listLeadsBySyncStatus("pending", limit)),
  ]
    .filter((l) => l.hygieneStatus === "complete")
    .slice(0, limit);
  return syncLeadsToAirtable(cfg, repo, due, ctx, options.clock ?? systemClock);
}
