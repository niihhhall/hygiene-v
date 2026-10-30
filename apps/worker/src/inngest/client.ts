/**
 * Inngest client + event contracts (MARKEYE-57). Created per request because Worker secrets
 * only exist on the request's `env`, not at module scope.
 */
import { Inngest } from "inngest";
import { z } from "zod";
import type { AppEnv } from "../lib/env";
import { HEYREACH_TRACKED_EVENTS } from "../services/heyreach.service";

export const APP_ID = "hygiene-v";

export const EVENTS = {
  csvImportRequested: "leads/csv.import.requested",
  hygieneRequested: "leads/hygiene.requested",
  manualEmailSubmitted: "leads/manual-email.submitted",
  heyreachWebhook: "linkedin/heyreach.webhook.received",
  /** False alarm: a job that fails on purpose to prove failure alerts work. */
  alertTestRequested: "ops/alert-test.requested",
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

/** A HeyReach webhook delivery, reduced to what the scout needs (no names). */
export const HeyReachWebhookEventSchema = z.object({
  eventType: z.enum(HEYREACH_TRACKED_EVENTS),
  /** Normalized `https://www.linkedin.com/in/<slug>`. */
  profileUrl: z.string().min(1),
  occurredAt: z.string().nullable(),
});
export type HeyReachWebhookEvent = z.infer<typeof HeyReachWebhookEventSchema>;

/** Inngest dedupes identical event ids for 24 h, which makes double-submits harmless. */
export const eventIds = {
  csvImport: (importId: string) => `csv-import:${importId}`,
  hygiene: (leadId: string, runKey: string) => `hygiene:${leadId}:${runKey}`,
  /**
   * HeyReach retries a delivery up to 5 times with the same body, so the same event, profile
   * and time dedupe. The time is part of the id so a delivery without one never hides a
   * later one that has it.
   */
  heyreachWebhook: (eventType: string, urlHash: string, occurredAt: string | null) =>
    `heyreach:${eventType}:${urlHash}:${occurredAt ?? "no-time"}`,
};

export function createInngest(env: AppEnv): Inngest {
  return new Inngest({
    id: APP_ID,
    // MARKEYE-154: the Workers free plan allows 50 outside calls per request. Checkpointing
    // (on by default in SDK v4) runs consecutive steps in one request and calls Inngest after
    // each, so a run's steps share one budget. Off: every step is its own request and budget.
    checkpointing: false,
    ...(env.INNGEST_EVENT_KEY ? { eventKey: env.INNGEST_EVENT_KEY } : {}),
    ...(env.INNGEST_DEV ? { isDev: true } : {}),
  });
}
