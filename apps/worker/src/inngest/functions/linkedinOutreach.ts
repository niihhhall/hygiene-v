/**
 * Weekday LinkedIn outreach run (ADR 0004, MARKEYE-148). A cron at the start of the send
 * window, in the send zone, plans the day and then sleeps until each planned slot with
 * `step.sleepUntil` (at most 4 hours, far under Inngest's limit). Every send is its own
 * memoized step, so a retry never repeats a finished send.
 */
import type { Inngest } from "inngest";
import type { AppEnv } from "../../lib/env";
import { runOutreachDay, type OutreachSteps } from "../../pipeline/linkedin-outreach";
import type { OutreachServices } from "../../pipeline/outreach-services";
import { reportFunctionFailure } from "./leadHygieneWorkflow";

interface OutreachStepTools {
  run: (id: string, fn: () => Promise<unknown>) => Promise<unknown>;
  sleepUntil: (id: string, time: string) => Promise<unknown>;
}

/**
 * Adapts Inngest's step tools. Step outputs are plain JSON values, so the serialized value
 * Inngest returns has the same shape as T.
 */
export function inngestOutreachSteps(step: OutreachStepTools): OutreachSteps {
  return {
    run: <T>(id: string, fn: () => Promise<T>) => step.run(id, fn) as Promise<T>,
    sleepUntil: async (id, at) => {
      await step.sleepUntil(id, at);
    },
  };
}

/** Monday to Friday at the window start in the send zone, e.g. `TZ=America/New_York 0 9 * * 1-5`. */
export function outreachCron(env: AppEnv): string {
  const minutes = env.LINKEDIN_SEND_WINDOW.startMinutes;
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return `TZ=${env.LINKEDIN_SEND_TIMEZONE} ${String(minute)} ${String(hour)} * * 1-5`;
}

export function createLinkedinOutreachDay(
  inngest: Inngest,
  env: AppEnv,
  services: () => OutreachServices,
) {
  return inngest.createFunction(
    {
      id: "linkedin-outreach-day",
      name: "LinkedIn outreach day",
      retries: 2,
      concurrency: [{ limit: 1 }],
      triggers: [{ cron: outreachCron(env) }],
      onFailure: reportFunctionFailure("linkedin-outreach-day", env.LINKEDIN_OUTREACH_MODE),
    },
    async ({ step }) => runOutreachDay(services(), inngestOutreachSteps(step)),
  );
}
