/**
 * leadHygieneWorkflow (spec §5.2, MARKEYE-58). One durable run per lead. Each stage is an
 * Inngest step: completed steps are memoized, so a retry resumes at the failed step and never
 * repeats a successful provider call.
 */
import type { Inngest } from "inngest";
import type { AppEnv } from "../../lib/env";
import { runLeadHygiene, type StepRunner } from "../../pipeline/lead-hygiene";
import type { HygieneServices } from "../../pipeline/services";
import { z } from "zod";
import { reportError } from "../../lib/sentry";
import { EVENTS, HygieneEventSchema, ManualEmailEventSchema } from "../client";

/** Shape of Inngest's failure event that we read: the original event's lead id. */
const FailureEventSchema = z.object({
  data: z.object({
    event: z.object({ name: z.string().optional(), data: z.record(z.string(), z.unknown()) }),
  }),
});

/**
 * Reports a function run that failed after all its retries. Only ids and names are sent;
 * Sentry scrubbing removes anything else sensitive.
 */
export function reportFunctionFailure(functionId: string, mode: string) {
  return ({ error, event }: { error: unknown; event: unknown }) => {
    const parsed = FailureEventSchema.safeParse(event);
    const original = parsed.success ? parsed.data.data.event : null;
    const leadId = original?.data["leadId"];
    const importId = original?.data["importId"];
    reportError(error, {
      inngest_function: functionId,
      run_mode: mode,
      trigger_event: original?.name ?? null,
      lead_id: typeof leadId === "string" ? leadId : null,
      import_id: typeof importId === "string" ? importId : null,
    });
  };
}

interface StepTools {
  run: (id: string, fn: () => Promise<unknown>) => Promise<unknown>;
}

/**
 * Adapts Inngest's `step.run` to the pipeline's StepRunner. Inngest returns the JSON-serialized
 * step output; every pipeline step returns plain JSON values (no Dates/classes), so the
 * serialized value is the same shape as T.
 */
export function inngestSteps(step: StepTools): StepRunner {
  return { run: <T>(id: string, fn: () => Promise<T>) => step.run(id, fn) as Promise<T> };
}

export function createLeadHygieneWorkflow(
  inngest: Inngest,
  env: AppEnv,
  services: () => HygieneServices,
) {
  return inngest.createFunction(
    {
      id: "lead-hygiene-workflow",
      name: "Lead hygiene",
      retries: 3,
      // One run per lead at a time; global cap protects provider rate limits and credits.
      concurrency: [{ key: "event.data.leadId", limit: 1 }, { limit: env.HYGIENE_CONCURRENCY }],
      triggers: [{ event: EVENTS.hygieneRequested }, { event: EVENTS.manualEmailSubmitted }],
      onFailure: reportFunctionFailure("lead-hygiene-workflow", env.RUN_MODE),
    },
    async ({ event, step, runId }) => {
      const data =
        event.name === EVENTS.manualEmailSubmitted
          ? { ...ManualEmailEventSchema.parse(event.data), runKey: runId, force: false }
          : HygieneEventSchema.parse(event.data);
      return runLeadHygiene(services(), data.leadId, inngestSteps(step), {
        runKey: data.runKey,
        force: data.force,
      });
    },
  );
}
