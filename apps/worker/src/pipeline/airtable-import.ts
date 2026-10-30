/**
 * Airtable to Neon (MARKEYE-153). Every 30 minutes on the Worker:
 *
 *   1. read the rows the owner changed in Airtable since our last sync to them;
 *   2. for an existing lead, copy the owner's values into Neon (rules in airtable-import.agent);
 *   3. for a row the owner added, create the lead unless it duplicates one, then write our
 *      lead id into that row so later syncs update it instead of adding a second row;
 *   4. log every change in `airtable_changes` (written before the change, so a failure can
 *      repeat a log line but never lose one);
 *   5. read the rows again and sync back only those the owner did not touch meanwhile
 *      (refreshes `last_synced_at`, so a row is read once; a newer edit waits for next run);
 *   6. one Slack line when something happened.
 */
import {
  airtableLeadId,
  importSummaryMessage,
  planNewRow,
  planOwnerEdit,
  type ImportCounts,
} from "../agents/airtable-import.agent";
import type { NewAirtableChange } from "../db/repository";
import type { LeadRow } from "../db/schema";
import type { AirtableConfig } from "../services/airtable.service";
import {
  WATCHED_FIELDS,
  fetchOwnerChangedRows,
  fetchWatchedFields,
  setAirtableLeadId,
  type OwnerChangedRow,
} from "../services/airtable-import.service";
import { mergeNotes, type StepRunner } from "./lead-hygiene";
import type { HygieneServices } from "./services";

export interface AirtableImportSummary {
  rows: number;
  counts: ImportCounts;
  /** Lead ids synced back to Airtable. */
  synced: string[];
  /** Rows the owner edited again while this run worked; picked up next run. */
  deferred: number;
  slackDelivered: boolean;
}

interface Applied {
  recordId: string;
  syncLeadId: string | null;
  kind: keyof ImportCounts | null;
}

async function applyEdit(
  s: HygieneServices,
  lead: LeadRow,
  row: OwnerChangedRow,
): Promise<Applied> {
  const plan = planOwnerEdit(lead, row);
  const log: NewAirtableChange[] = [
    ...plan.changes.map((c) => ({
      leadId: lead.id,
      airtableRecordId: row.recordId,
      action: "updated" as const,
      field: c.field,
      oldValue: c.oldValue,
      newValue: c.newValue,
    })),
    ...plan.invalid.map((i) => ({
      leadId: lead.id,
      airtableRecordId: row.recordId,
      action: "invalid" as const,
      field: i.field,
      oldValue: null,
      newValue: i.value,
    })),
  ];
  await s.repo.insertAirtableChanges(log);
  // A new link: answers about the old profile must never be reused for it. Cleared before
  // the new link is stored, so a failed clear is repeated on retry (the change still shows).
  if (plan.patch.linkedinUrl !== undefined) await s.repo.clearLinkedInResults(lead.id);
  const notes = plan.invalid.map((i) => `airtable: ${i.field} value not usable, kept the old one`);
  if (plan.changes.length || notes.length)
    await s.repo.updateLead(lead.id, {
      ...plan.patch,
      ...(notes.length ? { notes: mergeNotes(lead.notes, notes) } : {}),
    });
  // Cleared again after the new link is stored: a check that read the old link and stored
  // its answer in between leaves nothing behind.
  if (plan.patch.linkedinUrl !== undefined) await s.repo.clearLinkedInResults(lead.id);
  // Synced even without a change: refreshes last_synced_at so the row is not read again.
  return {
    recordId: row.recordId,
    syncLeadId: lead.leadId,
    kind: plan.changes.length ? "updated" : plan.invalid.length ? "invalid" : null,
  };
}

/** A lead created from this row earlier (its lead id never reached Airtable): finish it. */
async function finishCreated(
  s: HygieneServices,
  cfg: AirtableConfig,
  lead: LeadRow,
  row: OwnerChangedRow,
): Promise<Applied> {
  await setAirtableLeadId(cfg, row.recordId, lead.leadId, s.ctx);
  if (lead.airtableRecordId !== row.recordId)
    await s.repo.updateLead(lead.id, { airtableRecordId: row.recordId });
  return { recordId: row.recordId, syncLeadId: lead.leadId, kind: null };
}

async function applyNewRow(
  s: HygieneServices,
  cfg: AirtableConfig,
  row: OwnerChangedRow,
): Promise<Applied> {
  const none: Applied = { recordId: row.recordId, syncLeadId: null, kind: null };
  // A retry after a half-done create must not see its own lead as a duplicate. The owner may
  // have corrected the row since, so his values are applied first, then the create finishes.
  // Counted as created: the first attempt never reached Slack.
  const own = await s.repo.getLeadByLeadId(airtableLeadId(row.recordId));
  if (own) {
    // The first attempt may have stopped before its log line.
    if (!(await s.repo.hasAirtableChange(row.recordId, "created")))
      await s.repo.insertAirtableChanges([
        {
          leadId: own.id,
          airtableRecordId: row.recordId,
          action: "created",
          field: null,
          oldValue: null,
          newValue: "finished on a later run",
        },
      ]);
    await applyEdit(s, own, row);
    await finishCreated(s, cfg, own, row);
    return { recordId: row.recordId, syncLeadId: own.leadId, kind: "created" };
  }

  const plan = planNewRow(row);
  if (plan.kind === "needs_details") {
    if (await s.repo.hasAirtableChange(row.recordId, "needs_details")) return none;
    await s.repo.insertAirtableChanges([
      {
        leadId: null,
        airtableRecordId: row.recordId,
        action: "needs_details",
        field: null,
        oldValue: null,
        newValue: plan.missing.join(", "),
      },
    ]);
    return { ...none, kind: "needsDetails" };
  }
  const twin = await s.repo.findDuplicateLead({
    linkedinUrl: plan.lead.linkedin_url,
    fullName: plan.lead.full_name,
    companyName: plan.lead.company_name,
  });
  if (twin) {
    if (await s.repo.hasAirtableChange(row.recordId, "duplicate")) return none;
    await s.repo.insertAirtableChanges([
      {
        leadId: twin.id,
        airtableRecordId: row.recordId,
        action: "duplicate",
        field: null,
        oldValue: null,
        newValue: twin.leadId,
      },
    ]);
    return { ...none, kind: "duplicates" };
  }
  const { lead: created } = await s.repo.upsertLead(plan.lead);
  await s.repo.insertAirtableChanges([
    {
      leadId: created.id,
      airtableRecordId: row.recordId,
      action: "created",
      field: null,
      oldValue: null,
      newValue: plan.missing.length ? `missing: ${plan.missing.join(", ")}` : null,
    },
  ]);
  // Our id in the owner's row first: the sync upserts on lead_id and must hit this row.
  await finishCreated(s, cfg, created, row);
  return { recordId: row.recordId, syncLeadId: created.leadId, kind: "created" };
}

const sameFields = (a: OwnerChangedRow["fields"], b: OwnerChangedRow["fields"]) =>
  WATCHED_FIELDS.every((k) => a[k] === b[k]);

export async function runAirtableImport(
  s: HygieneServices,
  cfg: AirtableConfig,
  steps: StepRunner,
  notify: (text: string) => Promise<boolean>,
): Promise<AirtableImportSummary> {
  const rows = await steps.run("read-airtable", () => fetchOwnerChangedRows(cfg, s.ctx));
  const counts: ImportCounts = {
    updated: 0,
    created: 0,
    duplicates: 0,
    needsDetails: 0,
    invalid: 0,
  };
  if (!rows.length) return { rows: 0, counts, synced: [], deferred: 0, slackDelivered: false };

  // Small steps (MARKEYE-154): on the Workers free plan one step may make 50 outside calls.
  const applied: Applied[] = [];
  for (let i = 0; i < rows.length; i += IMPORT_ROWS_PER_STEP) {
    const chunk = rows.slice(i, i + IMPORT_ROWS_PER_STEP);
    const k = String(i / IMPORT_ROWS_PER_STEP);
    applied.push(
      ...(await steps.run(`apply-${k}`, async () => {
        const out: Applied[] = [];
        for (const row of chunk) {
          const lead = row.leadId ? await s.repo.getLeadByLeadId(row.leadId) : null;
          out.push(lead ? await applyEdit(s, lead, row) : await applyNewRow(s, cfg, row));
        }
        return out;
      })),
    );
  }
  for (const a of applied) if (a.kind) counts[a.kind]++;

  const synced: string[] = [];
  let deferred = 0;
  for (let i = 0; i < applied.length; i += IMPORT_ROWS_PER_STEP) {
    const chunk = applied.slice(i, i + IMPORT_ROWS_PER_STEP);
    const r = await steps.run(`sync-back-${String(i / IMPORT_ROWS_PER_STEP)}`, () =>
      syncBack(s, cfg, rows, chunk),
    );
    synced.push(...r.synced);
    deferred += r.deferred;
  }

  const text = importSummaryMessage(counts, s.mode === "live");
  const slackDelivered = text ? await steps.run("notify", () => notify(text)) : false;
  return { rows: rows.length, counts, synced, deferred, slackDelivered };
}

/** Rows per import step: a new row costs about 11 calls, a sync-back about 12. */
export const IMPORT_ROWS_PER_STEP = 3;

/** Writes our values back for the applied rows the owner did not touch meanwhile. */
async function syncBack(
  s: HygieneServices,
  cfg: AirtableConfig,
  rows: readonly OwnerChangedRow[],
  applied: readonly Applied[],
): Promise<{ synced: string[]; deferred: number }> {
  const review = s.review;
  if (!review) return { synced: [], deferred: 0 };
  const before = new Map(rows.map((r) => [r.recordId, r]));
  const done: string[] = [];
  let waited = 0;
  for (const a of applied) {
    if (!a.syncLeadId) continue;
    // Each row is read again right before it is written: an owner edit made while this run
    // worked is not overwritten; it waits for the next run. Airtable has no conditional
    // write, so a few milliseconds between this read and the write remain.
    const was = before.get(a.recordId);
    const fresh = await fetchWatchedFields(cfg, a.recordId, s.ctx).catch(() => null);
    if (!fresh || (was && !sameFields(was.fields, fresh))) {
      waited++;
      continue;
    }
    const lead = await s.repo.getLeadByLeadId(a.syncLeadId);
    if (!lead) continue;
    const r = await review
      .syncLead(a.syncLeadId, { ...s.ctx, leadId: lead.id })
      .catch(() => ({ status: "failed" as const, recordId: null }));
    await s.repo.updateLead(lead.id, {
      airtableSyncStatus: r.status,
      ...(r.status === "synced"
        ? {
            lastSyncedAt: new Date(s.clock.now()),
            airtableRecordId: r.recordId ?? lead.airtableRecordId,
          }
        : {}),
    });
    if (r.status === "synced") done.push(a.syncLeadId);
  }
  return { synced: done, deferred: waited };
}
