/**
 * Airtable fields for LinkedIn outreach (ADR 0004, MARKEYE-148).
 *
 * - `readOwnerFields` reads the owner's switch (`linkedin_status`) and `li_request_status` for
 *   one lead right before a send.
 * - `writeOutreachFields` upserts only `lead_id` and the three outreach-owned fields. They are
 *   not in SYSTEM_OWNED_FIELDS, so the hygiene sync never overwrites them, and this writer
 *   never touches any other field.
 * - `listOwnerSentManually` lists leads the owner marked `sent_manually` by hand.
 *
 * Every call goes through callProvider (fixtures in dry run). Stored payloads hold lead ids
 * and statuses only.
 */
import type { LiRequestStatus } from "@hygiene/shared";
import { z } from "zod";
import { HttpError, TimeoutError } from "../lib/errors";
import type { OwnerFields } from "../agents/linkedin-outreach.agent";
import { AIRTABLE_BATCH_SIZE, type AirtableConfig } from "./airtable.service";
import { callProvider, type CallContext } from "./provider-client";

/** The only fields the outreach writer sets, besides the `lead_id` merge key. */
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
    records: z
      .array(
        z.object({ id: z.string().nullish(), fields: z.record(z.string(), z.unknown()) }).loose(),
      )
      .default([]),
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
  /** External lead id (the Airtable merge key). */
  leadId: string;
  status: LiRequestStatus;
  sentAt: Date | null;
  acceptedAt: Date | null;
}

export interface OutreachWriteResult {
  leadId: string;
  status: "synced" | "failed";
  error?: string;
}

function errorText(error: unknown): string {
  if (error instanceof HttpError) return `HTTP ${String(error.status)}`;
  if (error instanceof TimeoutError || error instanceof TypeError) return error.message;
  return String(error);
}

/**
 * Upserts the outreach fields on `lead_id`, 10 records per request. Never throws: a failed
 * batch comes back as `failed` rows so the send result still stands.
 */
export async function writeOutreachFields(
  cfg: AirtableConfig,
  rows: readonly OutreachFieldsRow[],
  ctx: CallContext,
): Promise<OutreachWriteResult[]> {
  const out: OutreachWriteResult[] = [];
  for (let i = 0; i < rows.length; i += AIRTABLE_BATCH_SIZE) {
    const batch = rows.slice(i, i + AIRTABLE_BATCH_SIZE);
    const records = batch.map((r) => ({
      fields: {
        lead_id: r.leadId,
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
        body: { performUpsert: { fieldsToMergeOn: ["lead_id"] }, records, typecast: true },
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
 * Reads pages of 100 up to SENT_MANUALLY_MAX_PAGES. Throws on a failed call.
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
    if (!parsed.success) break;
    for (const r of parsed.data.records) {
      const id = text.parse(r.fields["lead_id"]);
      if (id) ids.push(id);
    }
    offset = parsed.data.offset ?? null;
    if (!offset) break;
  }
  return ids;
}
