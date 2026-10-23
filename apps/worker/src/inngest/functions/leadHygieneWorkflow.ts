/**
 * leadHygieneWorkflow (spec §5.2, MARKEYE-58). One durable run per lead. Each stage is an
 * Inngest step: completed steps are memoized, so a retry resumes at the failed step and never
 * repeats a successful provider call.
 */
import type { Inngest } from "inngest";
import type { AppEnv } from "../../lib/env";
import { runLeadHygiene, type StepRunner } from "../../pipeline/lead-hygiene";
import type { HygieneServices } from "../../pipeline/services";
import { EVENTS, HygieneEventSchema, ManualEmailEventSchema } from "../client";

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
