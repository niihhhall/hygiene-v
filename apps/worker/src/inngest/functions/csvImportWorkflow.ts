/**
 * csvImportWorkflow (spec §5.1, MARKEYE-59) and airtableRetrySweep (MARKEYE-65).
 */
import type { Inngest } from "inngest";
import type { AppEnv } from "../../lib/env";
import { runAirtableImport } from "../../pipeline/airtable-import";
import { runCsvImport } from "../../pipeline/csv-import";
import type { HygieneServices } from "../../pipeline/services";
import { sweepAirtable, type AirtableConfig } from "../../services/airtable.service";
import { CsvImportEventSchema, EVENTS, eventIds } from "../client";
import { inngestSteps, reportFunctionFailure } from "./leadHygieneWorkflow";

/** Inngest accepts large sendEvent batches, but chunking keeps each step payload small. */
const FAN_OUT_CHUNK = 100;

export function createCsvImportWorkflow(
  inngest: Inngest,
  env: AppEnv,
  services: () => HygieneServices,
) {
  return inngest.createFunction(
    {
      id: "csv-import-workflow",
      name: "CSV import",
      retries: 2,
      concurrency: [{ limit: 1 }],
      triggers: [{ event: EVENTS.csvImportRequested }],
      onFailure: reportFunctionFailure("csv-import-workflow", env.RUN_MODE),
    },
    async ({ event, step }) => {
      const data = CsvImportEventSchema.parse(event.data);
      const s = services();
      const result = await runCsvImport(
        s,
        data.importId,
        inngestSteps(step),
        async (leadIds, importId) => {
          for (let i = 0; i < leadIds.length; i += FAN_OUT_CHUNK) {
            const chunk = leadIds.slice(i, i + FAN_OUT_CHUNK);
            await step.sendEvent(
              `fan-out-${i / FAN_OUT_CHUNK}`,
              chunk.map((leadId) => ({
                name: EVENTS.hygieneRequested,
                id: eventIds.hygiene(leadId, importId),
                data: { leadId, runKey: importId, force: false },
              })),
            );
          }
          return leadIds.length;
        },
        {
          ...(data.limit === undefined ? {} : { limit: data.limit }),
          triggerHygiene: data.triggerHygiene,
        },
      );
      return result.summary;
    },
  );
}

export function createAirtableRetrySweep(
  inngest: Inngest,
  env: AppEnv,
  services: () => HygieneServices,
) {
  return inngest.createFunction(
    {
      id: "airtable-retry-sweep",
      name: "Airtable retry sweep",
      retries: 1,
      triggers: [{ cron: "*/30 * * * *" }],
      onFailure: reportFunctionFailure("airtable-retry-sweep", env.RUN_MODE),
    },
    async ({ step }) => {
      if (!env.airtableEnabled || !env.AIRTABLE_API_TOKEN || !env.AIRTABLE_BASE_ID)
        return { skipped: "airtable not configured" };
      const cfg = {
        apiToken: env.AIRTABLE_API_TOKEN,
        baseId: env.AIRTABLE_BASE_ID,
        table: env.AIRTABLE_TABLE_NAME,
      };
      return step.run("sweep", () => {
        const s = services();
        return sweepAirtable(cfg, s.repo, s.ctx, { clock: s.clock });
      });
    },
  );
}

/**
 * Airtable to Neon (MARKEYE-153): every 30 minutes, the owner's Airtable edits and new rows
 * are copied into Neon. Runs a quarter of an hour after the retry sweep so the two never
 * write the same rows at the same moment.
 */
export function createAirtableImport(
  inngest: Inngest,
  env: AppEnv,
  services: () => HygieneServices,
  notify: (text: string) => Promise<boolean>,
) {
  return inngest.createFunction(
    {
      id: "airtable-import",
      name: "Airtable edits to Neon",
      retries: 1,
      concurrency: [{ limit: 1 }],
      triggers: [{ cron: "15,45 * * * *" }],
      onFailure: reportFunctionFailure("airtable-import", env.RUN_MODE),
    },
    async ({ step }) => {
      if (!env.airtableEnabled || !env.AIRTABLE_API_TOKEN || !env.AIRTABLE_BASE_ID)
        return { skipped: "airtable not configured" };
      const cfg: AirtableConfig = {
        apiToken: env.AIRTABLE_API_TOKEN,
        baseId: env.AIRTABLE_BASE_ID,
        table: env.AIRTABLE_TABLE_NAME,
      };
      return runAirtableImport(services(), cfg, inngestSteps(step), notify);
    },
  );
}
