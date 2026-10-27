/**
 * csvImportWorkflow core (spec §5.1, MARKEYE-59): parse → validate → normalize → dedupe →
 * upsert → fan out one hygiene run per valid lead → summary. Runtime-agnostic like
 * runLeadHygiene; the CSV text lives in `csv_imports`, never in an event payload.
 */
import type { ImportSummary, InvalidRow } from "@hygiene/shared";
import { deduplicate, normalizeLead, type DuplicateInfo } from "../agents/normalizer.agent";
import { NotFoundError } from "../db/repository";
import { CsvParseError, parseLeadCsv } from "../services/csv.service";
import type { StepRunner } from "./lead-hygiene";
import type { HygieneServices } from "./services";

export interface CsvImportResult {
  summary: ImportSummary;
  invalidRows: InvalidRow[];
  duplicates: DuplicateInfo[];
  leadIds: string[];
}

/** Starts hygiene runs for these lead_ids; returns how many were triggered. */
export type TriggerHygiene = (leadIds: readonly string[], importId: string) => Promise<number>;

export async function runCsvImport(
  s: HygieneServices,
  importId: string,
  steps: StepRunner,
  trigger: TriggerHygiene,
  options: { limit?: number; triggerHygiene?: boolean } = {},
): Promise<CsvImportResult> {
  const upserted = await steps.run("parse-validate-upsert", async () => {
    const imp = await s.repo.getImport(importId);
    if (!imp) throw new NotFoundError("csv import", importId);
    await s.repo.updateImport(importId, { status: "processing" });

    let parsed;
    try {
      parsed = parseLeadCsv(
        imp.csvText,
        options.limit === undefined ? {} : { limit: options.limit },
      );
    } catch (error) {
      if (error instanceof CsvParseError) {
        await s.repo.updateImport(importId, {
          status: "failed",
          invalidRows: [{ row_number: 1, issues: [{ path: [], message: error.message }] }],
          finishedAt: new Date(s.clock.now()),
        });
      }
      throw error;
    }

    const normalized = parsed.valid.map((v) => normalizeLead(v.row));
    const { unique, duplicates } = deduplicate(normalized);
    // Bulk writes: a few statements for the whole file instead of ~4 round trips per lead
    // (about 30 minutes for 243 leads over Neon HTTP before this).
    const results = await s.repo.upsertLeads(unique);
    const inserted = results.filter((r) => r.inserted).length;
    const updated = results.length - inserted;
    await s.repo.insertFinishedAgentRuns(
      results.map((r, i) => ({
        leadId: r.lead.id,
        agentName: "normalizer" as const,
        runKey: `import:${importId}`,
        mode: s.mode,
        input: { import_id: importId },
        status: "succeeded" as const,
        output: {
          email_status: unique[i]?.email_status,
          linkedin_status: unique[i]?.linkedin_status,
          notes: unique[i]?.notes,
        },
      })),
    );
    return {
      totalRows: parsed.totalRows,
      inserted,
      updated,
      duplicates,
      invalidRows: parsed.invalid,
      leadIds: unique.map((l) => l.lead_id),
    };
  });

  // Not wrapped in steps.run: in Inngest the trigger is itself a step (step.sendEvent),
  // and steps cannot be nested. Event ids make a repeated fan-out a no-op.
  const triggered =
    options.triggerHygiene === false ? 0 : await trigger(upserted.leadIds, importId);

  const summary: ImportSummary = {
    total_rows: upserted.totalRows,
    inserted: upserted.inserted,
    updated: upserted.updated,
    duplicates: upserted.duplicates.length,
    invalid_rows: upserted.invalidRows.length,
    triggered_workflows: triggered,
  };
  await steps.run("finish", () =>
    s.repo
      .updateImport(importId, {
        status: "complete",
        summary,
        invalidRows: upserted.invalidRows,
        finishedAt: new Date(s.clock.now()),
      })
      .then(() => true),
  );
  return {
    summary,
    invalidRows: upserted.invalidRows,
    duplicates: upserted.duplicates,
    leadIds: upserted.leadIds,
  };
}
