/**
 * Airtable fields for LinkedIn outreach (ADR 0004, MARKEYE-148).
 *
 * - `readOwnerFields` reads the owner's switch (`linkedin_status`) and `li_request_status` for
 *   one lead right before a send.
 * - `writeOutreachFields` updates only the three outreach-owned fields on the lead's existing
 *   record (by record id; it never creates one). They are not in SYSTEM_OWNED_FIELDS, so the
 *   hygiene sync never overwrites them, and this writer never touches any other field.
 * - `listOwnerSentManually` lists leads the owner marked `sent_manually` by hand.
 *
 * Every call goes through callProvider (fixtures in dry run). Stored payloads hold lead ids
 * and statuses only.
 */
import type { LiRequestStatus } from "@hygiene/shared";
import { z } from "zod";
import { HttpError, ResponseShapeError, TimeoutError } from "../lib/errors";
import type { OwnerFields } from "../agents/linkedin-outreach.agent";
import { AIRTABLE_BATCH_SIZE, type AirtableConfig } from "./airtable.service";
import { callProvider, type CallContext } from "./provider-client";

/** The only fields the outreach writer sets. */
export const OUTREACH_OWNED_FIELDS = [
  "li_request_status",
  "li_request_sent_at",
  "li_accepted_at",
] as const;

/** Most pages read when listing owner marks (100 records each). */
export const SENT_MANUALLY_MAX_PAGES = 20;

const tableUrl = (cfg: AirtableConfig) =>
  `https://api.airtable.com/v0/${encodeURIComponent(cfg.baseId)}/${encodeURIComponent(cfg.table)}`;
const auth = (cfg: AirtableConfig) => ({ authorization: `Bearer ${cfg.apiToken}` });

/** Quotes a value for an Airtable formula string: backslash and double quote are escaped. */
export function formulaString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

const text = z
  .unknown()
  .transform((v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null));

const RecordsSchema = z
  .object({
    // Required: an answer without `records` must fail closed, never read as "no marks".
    records: z.array(
      z.object({ id: z.string().nullish(), fields: z.record(z.string(), z.unknown()) }).loose(),
    ),
    offset: z.string().nullish(),
  })
  .loose();

/**
 * The owner's fields for one lead. Throws on a failed call (the caller treats that as
 * "retry later"); a lead with no Airtable record comes back as `found: false`.
 */
export async function readOwnerFields(
  cfg: AirtableConfig,
  leadId: string,
  ctx: CallContext,
): Promise<OwnerFields> {
  const q = new URLSearchParams();
  q.set("filterByFormula", `{lead_id}=${formulaString(leadId)}`);
  q.append("fields[]", "linkedin_status");
  q.append("fields[]", "li_request_status");
  q.set("maxRecords", "1");
  const res = await callProvider(ctx, {
    provider: "airtable",
    endpoint: "/v0/{base}/{table}/lookup",
    method: "GET",
    url: `${tableUrl(cfg)}?${q.toString()}`,
    headers: auth(cfg),
    payload: { leadId, fields: ["linkedin_status", "li_request_status"] },
    cacheTtlMs: 0,
  });
  const parsed = RecordsSchema.safeParse(res.body);
  const fields = parsed.success ? parsed.data.records[0]?.fields : undefined;
  if (!fields) return { found: false, linkedinStatus: null, liRequestStatus: null };
  return {
    found: true,
    linkedinStatus: text.parse(fields["linkedin_status"]),
    liRequestStatus: text.parse(fields["li_request_status"]),
  };
}

export interface OutreachFieldsRow {
  /** External lead id (used in results and logs). */
  leadId: string;
  /** The lead's existing Airtable record id. A row without one is not written. */
  recordId: string | null;
  status: LiRequestStatus;
  sentAt: Date | null;
  acceptedAt: Date | null;
}

/**
 * Statuses an owner `sent_manually` mark in Airtable replaces. A write of one of these is
 * guarded: the record is read first and left alone when the owner has marked it.
 */
export const OWNER_REPLACEABLE: readonly LiRequestStatus[] = [
  "not_sent",
  "scheduled",
  "skipped_owner_hold",
  "failed",
];

export interface OutreachWriteResult {
  leadId: string;
  /** `owner_marked`: Airtable already says `sent_manually`, so nothing was written. */
  status: "synced" | "failed" | "owner_marked";
  error?: string;
}

/**
 * Record ids (of the given ones) whose `li_request_status` is `sent_manually` right now.
 * Throws on a failed call or an unreadable answer, so the caller fails closed.
 */
async function ownerMarkedRecords(
  cfg: AirtableConfig,
  recordIds: readonly string[],
  ctx: CallContext,
): Promise<Set<string>> {
  const q = new URLSearchParams();
  const ids = recordIds.map((id) => `RECORD_ID()=${formulaString(id)}`).join(",");
  q.set("filterByFormula", `AND(OR(${ids}),{li_request_status}=${formulaString("sent_manually")})`);
  q.append("fields[]", "li_request_status");
  q.set("pageSize", "100");
  const res = await callProvider(ctx, {
    provider: "airtable",
    endpoint: "/v0/{base}/{table}/owner-guard",
    method: "GET",
    url: `${tableUrl(cfg)}?${q.toString()}`,
    headers: auth(cfg),
    payload: { recordIds },
    cacheTtlMs: 0,
  });
  const parsed = RecordsSchema.safeParse(res.body);
  if (!parsed.success) throw new ResponseShapeError("airtable", "unreadable owner-guard answer");
  // A matched record without an id cannot be excluded from the write, so fail closed.
  if (parsed.data.records.some((r) => !r.id))
    throw new ResponseShapeError("airtable", "owner-guard record without an id");
  const marked = new Set<string>();
  for (const r of parsed.data.records)
    if (r.id && text.parse(r.fields["li_request_status"]) === "sent_manually") marked.add(r.id);
  return marked;
}

function errorText(error: unknown): string {
  if (error instanceof HttpError) return `HTTP ${String(error.status)}`;
  if (error instanceof TimeoutError || error instanceof TypeError) return error.message;
  return String(error);
}

/**
 * Updates the outreach fields on each lead's existing Airtable record (by record id), 10
 * records per request. It never creates a record: a stub row with no `linkedin_status`
 * would read as an owner hold before the send. A row without a record id comes back as
 * `failed`. Never throws: a failed batch comes back as `failed` rows so the send result
 * still stands.
 *
 * Owner guard: a row whose new status is in OWNER_REPLACEABLE is first checked in
 * Airtable. When the owner has marked it `sent_manually` since the caller last read the
 * marks, it is not written and comes back as `owner_marked`. If that check fails, the
 * whole batch comes back `failed` (nothing written). Airtable has no conditional update,
 * so the read sits right before the write to keep the gap as short as possible.
 */
export async function writeOutreachFields(
  cfg: AirtableConfig,
  rows: readonly OutreachFieldsRow[],
  ctx: CallContext,
): Promise<OutreachWriteResult[]> {
  const out: OutreachWriteResult[] = [];
  const withRecord: (OutreachFieldsRow & { recordId: string })[] = [];
  for (const r of rows) {
    if (r.recordId) withRecord.push({ ...r, recordId: r.recordId });
    else out.push({ leadId: r.leadId, status: "failed", error: "no Airtable record id" });
  }
  for (let i = 0; i < withRecord.length; i += AIRTABLE_BATCH_SIZE) {
    const slice = withRecord.slice(i, i + AIRTABLE_BATCH_SIZE);
    const guarded = slice.filter((r) => OWNER_REPLACEABLE.includes(r.status));
    let marked = new Set<string>();
    if (guarded.length) {
      try {
        marked = await ownerMarkedRecords(
          cfg,
          guarded.map((r) => r.recordId),
          ctx,
        );
      } catch (error) {
        const message = `owner guard: ${errorText(error)}`;
        for (const r of slice) out.push({ leadId: r.leadId, status: "failed", error: message });
        continue;
      }
    }
    const batch: typeof slice = [];
    for (const r of slice) {
      if (marked.has(r.recordId) && OWNER_REPLACEABLE.includes(r.status))
        out.push({ leadId: r.leadId, status: "owner_marked" });
      else batch.push(r);
    }
    if (!batch.length) continue;
    const records = batch.map((r) => ({
      id: r.recordId,
      fields: {
        li_request_status: r.status,
        li_request_sent_at: r.sentAt ? r.sentAt.toISOString() : null,
        li_accepted_at: r.acceptedAt ? r.acceptedAt.toISOString() : null,
      },
    }));
    try {
      await callProvider(ctx, {
        provider: "airtable",
        endpoint: "/v0/{base}/{table}/outreach",
        method: "PATCH",
        url: tableUrl(cfg),
        headers: auth(cfg),
        body: { records, typecast: true },
        payload: {
          rows: batch.map((r) => ({ leadId: r.leadId, status: r.status })),
          fields: OUTREACH_OWNED_FIELDS,
        },
        cacheTtlMs: 0,
      });
      for (const r of batch) out.push({ leadId: r.leadId, status: "synced" });
    } catch (error) {
      const message = errorText(error);
      for (const r of batch) out.push({ leadId: r.leadId, status: "failed", error: message });
    }
  }
  return out;
}

/**
 * External lead ids whose Airtable `li_request_status` the owner set to `sent_manually`.
 * Reads pages of 100 up to SENT_MANUALLY_MAX_PAGES. Throws on a failed call, an unreadable
 * page, or more pages than that (never returns a partial list).
 */
export async function listOwnerSentManually(
  cfg: AirtableConfig,
  ctx: CallContext,
): Promise<string[]> {
  const ids: string[] = [];
  let offset: string | null = null;
  for (let page = 0; page < SENT_MANUALLY_MAX_PAGES; page++) {
    const q = new URLSearchParams();
    q.set("filterByFormula", `{li_request_status}=${formulaString("sent_manually")}`);
    q.append("fields[]", "lead_id");
    q.set("pageSize", "100");
    if (offset) q.set("offset", offset);
    const res = await callProvider(ctx, {
      provider: "airtable",
      endpoint: "/v0/{base}/{table}/sent-manually",
      method: "GET",
      url: `${tableUrl(cfg)}?${q.toString()}`,
      headers: auth(cfg),
      payload: { page, offset },
      cacheTtlMs: 0,
    });
    const parsed = RecordsSchema.safeParse(res.body);
    // A partial list would let planning overwrite the marks it missed, so fail closed.
    if (!parsed.success) throw new ResponseShapeError("airtable", "unreadable sent_manually page");
    for (const r of parsed.data.records) {
      const id = text.parse(r.fields["lead_id"]);
      if (id) ids.push(id);
    }
    offset = parsed.data.offset ?? null;
    if (!offset) return ids;
  }
  throw new ResponseShapeError(
    "airtable",
    `more than ${String(SENT_MANUALLY_MAX_PAGES)} pages of sent_manually marks`,
  );
}
