/**
 * Airtable to Neon (MARKEYE-153). Every 30 minutes on the Worker:
 *
 *   1. read the rows the owner changed in Airtable since our last sync to them;
 *   2. for an existing lead, copy the owner's values into Neon (rules in airtable-import.agent);
 *   3. for a row the owner added, create the lead unless it duplicates one, then write our
 *      lead id into that row so later syncs update it instead of adding a second row;
 *   4. log every change in `airtable_changes`;
 *   5. sync those leads back to Airtable (refreshes `last_synced_at`, so a row is read once);
 *   6. one Slack line when something happened.
 */
import {
  importSummaryMessage,
  planNewRow,
  planOwnerEdit,
  type ImportCounts,
} from "../agents/airtable-import.agent";
import type { NewAirtableChange } from "../db/repository";
import type { AirtableConfig } from "../services/airtable.service";
import {
  fetchOwnerChangedRows,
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
  slackDelivered: boolean;
}

/** One-time notices (duplicate row, missing details) are logged once per Airtable record. */
const ONCE_ACTIONS = new Set(["duplicate", "needs_details"]);
const LOG_LOOKBACK = 1000;

async function applyRow(
  s: HygieneServices,
  cfg: AirtableConfig,
  row: OwnerChangedRow,
  noticed: Set<string>,
): Promise<{
  log: NewAirtableChange[];
  syncLeadId: string | null;
  kind: keyof ImportCounts | null;
}> {
  const lead = row.leadId ? await s.repo.getLeadByLeadId(row.leadId) : null;

  if (lead) {
    const plan = planOwnerEdit(lead, row);
    const log: NewAirtableChange[] = plan.changes.map((c) => ({
      leadId: lead.id,
      airtableRecordId: row.recordId,
      action: "updated",
      field: c.field,
      oldValue: c.oldValue,
      newValue: c.newValue,
    }));
    for (const i of plan.invalid)
      log.push({
        leadId: lead.id,
        airtableRecordId: row.recordId,
        action: "invalid",
        field: i.field,
        oldValue: null,
        newValue: i.value,
      });
    const notes = plan.invalid.map(
      (i) => `airtable: ${i.field} value not usable, kept the old one`,
    );
    if (plan.changes.length || notes.length)
      await s.repo.updateLead(lead.id, {
        ...plan.patch,
        ...(notes.length ? { notes: mergeNotes(lead.notes, notes) } : {}),
      });
    // Synced even without a change: refreshes last_synced_at so the row is not read again.
    return {
      log,
      syncLeadId: lead.leadId,
      kind: plan.changes.length ? "updated" : plan.invalid.length ? "invalid" : null,
    };
  }

  const plan = planNewRow(row);
  if (plan.kind === "needs_details") {
    if (noticed.has(row.recordId)) return { log: [], syncLeadId: null, kind: null };
    return {
      log: [
        {
          leadId: null,
          airtableRecordId: row.recordId,
          action: "needs_details",
          field: null,
          oldValue: null,
          newValue: plan.missing.join(", "),
        },
      ],
      syncLeadId: null,
      kind: "needsDetails",
    };
  }
  const twin = await s.repo.findDuplicateLead({
    linkedinUrl: plan.lead.linkedin_url,
    fullName: plan.lead.full_name,
    companyName: plan.lead.company_name,
  });
  if (twin) {
    if (noticed.has(row.recordId)) return { log: [], syncLeadId: null, kind: null };
    return {
      log: [
        {
          leadId: twin.id,
          airtableRecordId: row.recordId,
          action: "duplicate",
          field: null,
          oldValue: null,
          newValue: twin.leadId,
        },
      ],
      syncLeadId: null,
      kind: "duplicates",
    };
  }
  const { lead: created } = await s.repo.upsertLead(plan.lead);
  // Our id in the owner's row first: the sync upserts on lead_id and must hit this row.
  await setAirtableLeadId(cfg, row.recordId, created.leadId, s.ctx);
  await s.repo.updateLead(created.id, { airtableRecordId: row.recordId });
  return {
    log: [
      {
        leadId: created.id,
        airtableRecordId: row.recordId,
        action: "created",
        field: null,
        oldValue: null,
        newValue: plan.missing.length ? `missing: ${plan.missing.join(", ")}` : null,
      },
    ],
    syncLeadId: created.leadId,
    kind: "created",
  };
}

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
  if (!rows.length) return { rows: 0, counts, synced: [], slackDelivered: false };

  const applied = await steps.run("apply", async () => {
    const recent = await s.repo.listAirtableChanges(LOG_LOOKBACK);
    const noticed = new Set(
      recent.filter((c) => ONCE_ACTIONS.has(c.action)).map((c) => c.airtableRecordId),
    );
    const out: { syncLeadId: string | null; kind: keyof ImportCounts | null }[] = [];
    for (const row of rows) {
      const r = await applyRow(s, cfg, row, noticed);
      await s.repo.insertAirtableChanges(r.log);
      out.push({ syncLeadId: r.syncLeadId, kind: r.kind });
    }
    return out;
  });
  for (const a of applied) if (a.kind) counts[a.kind]++;

  const toSync = [...new Set(applied.map((a) => a.syncLeadId).filter((x): x is string => !!x))];
  const synced = await steps.run("sync-back", async () => {
    const review = s.review;
    if (!review) return [];
    const done: string[] = [];
    for (const leadId of toSync) {
      const lead = await s.repo.getLeadByLeadId(leadId);
      if (!lead) continue;
      const r = await review
        .syncLead(leadId, { ...s.ctx, leadId: lead.id })
        .catch(() => ({ status: "failed" as const, recordId: null }));
      await s.repo.updateLead(lead.id, {
        airtableSyncStatus: r.status,
        ...(r.status === "synced" ? { lastSyncedAt: new Date(s.clock.now()) } : {}),
      });
      if (r.status === "synced") done.push(leadId);
    }
    return done;
  });

  const text = importSummaryMessage(counts, s.mode === "live");
  const slackDelivered = text ? await steps.run("notify", () => notify(text)) : false;
  return { rows: rows.length, counts, synced, slackDelivered };
}
