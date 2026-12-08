/**
 * Airtable to Neon (MARKEYE-153): reads the rows the owner changed in Airtable.
 *
 * Our own sync writes `last_synced_at` in the same request as the system fields, so a watched
 * field modified more than a minute after `last_synced_at` was changed by a person. Rows the
 * owner created have no `last_synced_at`. Airtable computes this in the filter
 * (LAST_MODIFIED_TIME), so the base needs no extra column.
 */
import { z } from "zod";
import type { AirtableConfig } from "./airtable.service";
import { callProvider, type CallContext } from "./provider-client";

/** Lead fields an owner edit in Airtable is copied from. Email and score fields are not. */
export const WATCHED_FIELDS = [
  "full_name",
  "job_title",
  "company_name",
  "company_domain",
  "linkedin_url",
  "linkedin_status",
] as const;
export type WatchedField = (typeof WATCHED_FIELDS)[number];

/** Seconds after our own write that still count as our write, not an owner edit. */
export const OWN_WRITE_GRACE_SECONDS = 60;
const PAGE_SIZE = 100;
/** Safety stop only (20,000 rows): every page Airtable offers is read. */
const MAX_PAGES = 200;

export function ownerChangedFormula(): string {
  const watched = WATCHED_FIELDS.map((f) => `{${f}}`).join(",");
  return `OR({last_synced_at} = BLANK(), IS_AFTER(LAST_MODIFIED_TIME(${watched}), DATEADD({last_synced_at}, ${String(OWN_WRITE_GRACE_SECONDS)}, 'seconds')))`;
}

const text = z
  .union([z.string(), z.number(), z.null()])
  .optional()
  .transform((v) => (v === undefined || v === null ? null : String(v).trim() || null));

// Airtable list records, confirmed live (MARKEYE-74): {records: [{id, createdTime, fields}],
// offset?}; `fields` leaves out empty cells, so every field is optional.
const PageSchema = z
  .object({
    records: z.array(
      z
        .object({
          id: z.string(),
          fields: z
            .object({
              lead_id: text,
              full_name: text,
              job_title: text,
              company_name: text,
              company_domain: text,
              linkedin_url: text,
              linkedin_status: text,
            })
            .loose(),
        })
        .loose(),
    ),
    offset: z.string().optional(),
  })
  .loose();

export interface OwnerChangedRow {
  recordId: string;
  leadId: string | null;
  fields: Record<WatchedField, string | null>;
}

const tableUrl = (cfg: AirtableConfig) =>
  `https://api.airtable.com/v0/${encodeURIComponent(cfg.baseId)}/${encodeURIComponent(cfg.table)}`;

/** Rows with an owner edit to a watched field since our last sync, plus rows we never wrote. */
export async function fetchOwnerChangedRows(
  cfg: AirtableConfig,
  ctx: CallContext,
): Promise<OwnerChangedRow[]> {
  const out: OwnerChangedRow[] = [];
  let offset: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({
      filterByFormula: ownerChangedFormula(),
      pageSize: String(PAGE_SIZE),
    });
    for (const f of ["lead_id", ...WATCHED_FIELDS]) q.append("fields[]", f);
    if (offset) q.set("offset", offset);
    const res = await callProvider(ctx, {
      provider: "airtable",
      endpoint: "/v0/{base}/{table}/owner-changes",
      method: "GET",
      url: `${tableUrl(cfg)}?${q.toString()}`,
      headers: { authorization: `Bearer ${cfg.apiToken}` },
      payload: { page, offset: offset ?? null },
      cacheTtlMs: 0,
    });
    const parsed = PageSchema.safeParse(res.body);
    if (!parsed.success) throw new Error("unreadable Airtable page (owner changes)");
    for (const r of parsed.data.records) {
      const f = r.fields;
      out.push({
        recordId: r.id,
        leadId: f.lead_id,
        fields: {
          full_name: f.full_name,
          job_title: f.job_title,
          company_name: f.company_name,
          company_domain: f.company_domain,
          linkedin_url: f.linkedin_url,
          linkedin_status: f.linkedin_status,
        },
      });
    }
    offset = parsed.data.offset;
    if (!offset) return out;
  }
  // Never a partial scan: failing loudly (Sentry, Slack) beats silently skipping later edits.
  throw new Error(`Airtable owner-change scan has more than ${String(MAX_PAGES)} pages`);
}

// Airtable get record, confirmed live (MARKEYE-74): {id, createdTime, fields} with every
// non-empty field. A `fields[]` query is rejected with 422 (MARKEYE-173).
const RecordSchema = z
  .object({
    id: z.string(),
    fields: z
      .object({
        full_name: text,
        job_title: text,
        company_name: text,
        company_domain: text,
        linkedin_url: text,
        linkedin_status: text,
      })
      .loose(),
  })
  .loose();

/** The watched values of one row as they are right now (read just before we write it). */
export async function fetchWatchedFields(
  cfg: AirtableConfig,
  recordId: string,
  ctx: CallContext,
): Promise<OwnerChangedRow["fields"]> {
  // No `fields[]` here (MARKEYE-156): Airtable's single-record GET rejects it with 422
  // "parameter validation failed". It returns every field; the schema keeps only the
  // watched ones.
  const res = await callProvider(ctx, {
    provider: "airtable",
    endpoint: "/v0/{base}/{table}/{record}",
    method: "GET",
    url: `${tableUrl(cfg)}/${encodeURIComponent(recordId)}`,
    headers: { authorization: `Bearer ${cfg.apiToken}` },
    payload: { recordId },
    cacheTtlMs: 0,
  });
  const parsed = RecordSchema.safeParse(res.body);
  if (!parsed.success) throw new Error("unreadable Airtable record");
  const f = parsed.data.fields;
  return {
    full_name: f.full_name,
    job_title: f.job_title,
    company_name: f.company_name,
    company_domain: f.company_domain,
    linkedin_url: f.linkedin_url,
    linkedin_status: f.linkedin_status,
  };
}

/**
 * True when a person changed this row's `linkedin_status` after our last write to it (same
 * rule as the import filter). Used to tell the owner's "check again" from our own write that
 * has not happened yet: both show `present_needs_existence_check` in Airtable.
 */
export async function ownerChangedStatus(
  cfg: AirtableConfig,
  recordId: string,
  ctx: CallContext,
): Promise<boolean> {
  const safeId = recordId.replace(/[^A-Za-z0-9]/g, "");
  // A row we never wrote (blank last_synced_at) counts as the owner's, like the import filter.
  const formula = `AND(RECORD_ID() = '${safeId}', OR({last_synced_at} = BLANK(), IS_AFTER(LAST_MODIFIED_TIME({linkedin_status}), DATEADD({last_synced_at}, ${String(OWN_WRITE_GRACE_SECONDS)}, 'seconds'))))`;
  const q = new URLSearchParams({ filterByFormula: formula, pageSize: "1" });
  q.append("fields[]", "lead_id");
  const res = await callProvider(ctx, {
    provider: "airtable",
    endpoint: "/v0/{base}/{table}/status-owner-check",
    method: "GET",
    url: `${tableUrl(cfg)}?${q.toString()}`,
    headers: { authorization: `Bearer ${cfg.apiToken}` },
    payload: { recordId },
    cacheTtlMs: 0,
  });
  const parsed = PageSchema.safeParse(res.body);
  if (!parsed.success) throw new Error("unreadable Airtable page (status owner check)");
  return parsed.data.records.length > 0;
}

/** Writes our lead id into a row the owner created, so later syncs update that same row. */
export async function setAirtableLeadId(
  cfg: AirtableConfig,
  recordId: string,
  leadId: string,
  ctx: CallContext,
): Promise<void> {
  await callProvider(ctx, {
    provider: "airtable",
    endpoint: "/v0/{base}/{table}/set-lead-id",
    method: "PATCH",
    url: tableUrl(cfg),
    headers: { authorization: `Bearer ${cfg.apiToken}` },
    body: { records: [{ id: recordId, fields: { lead_id: leadId } }] },
    payload: { recordId, leadId },
    cacheTtlMs: 0,
  });
}
