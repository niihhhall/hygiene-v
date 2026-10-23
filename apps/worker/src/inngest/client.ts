/**
 * Inngest client + event contracts (MARKEYE-57). Created per request because Worker secrets
 * only exist on the request's `env`, not at module scope.
 */
import { Inngest } from "inngest";
import { z } from "zod";
import type { AppEnv } from "../lib/env";

export const APP_ID = "hygiene-v";

export const EVENTS = {
  csvImportRequested: "leads/csv.import.requested",
  hygieneRequested: "leads/hygiene.requested",
  manualEmailSubmitted: "leads/manual-email.submitted",
} as const;

export const CsvImportEventSchema = z.object({
  importId: z.uuid(),
  limit: z.number().int().positive().optional(),
  triggerHygiene: z.boolean().default(true),
});

export const HygieneEventSchema = z.object({
  leadId: z.string().min(1),
  runKey: z.string().min(1),
  force: z.boolean().default(false),
});

export const ManualEmailEventSchema = z.object({
  leadId: z.string().min(1),
  candidateId: z.uuid(),
});

/** Inngest dedupes identical event ids for 24 h, which makes double-submits harmless. */
export const eventIds = {
  csvImport: (importId: string) => `csv-import:${importId}`,
  hygiene: (leadId: string, runKey: string) => `hygiene:${leadId}:${runKey}`,
};

export function createInngest(env: AppEnv): Inngest {
  return new Inngest({
    id: APP_ID,
    ...(env.INNGEST_EVENT_KEY ? { eventKey: env.INNGEST_EVENT_KEY } : {}),
    ...(env.INNGEST_DEV ? { isDev: true } : {}),
  });
}
