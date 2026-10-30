/**
 * Daily LinkedIn outreach run (ADR 0004, MARKEYE-148), weekdays or every day. A cron at the start of the send
 * window, in the send zone, plans the day and then sleeps until each planned slot with
 * `step.sleepUntil` (at most 4 hours, far under Inngest's limit). Every send is its own
 * memoized step, so a retry never repeats a finished send.
 *
 * The scout (MARKEYE-149) runs every day at 08:00 and 16:00 in the send zone; the 16:00 run
 * also posts the daily summary. HeyReach webhook events are handled one profile at a time.
 */
import type { Inngest } from "inngest";
import type { AppEnv } from "../../lib/env";
import { zonedParts } from "../../lib/timezone";
import {
  handleHeyReachEvent,
  runOutreachDay,
  runScout,
  type OutreachSteps,
} from "../../pipeline/linkedin-outreach";
import type { OutreachServices } from "../../pipeline/outreach-services";
import { EVENTS, HeyReachWebhookEventSchema } from "../client";
import { runLinkedInVerifyDay } from "../../pipeline/linkedin-verify";
import type { HygieneServices } from "../../pipeline/services";
import { inngestSteps, reportFunctionFailure } from "./leadHygieneWorkflow";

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

/**
 * Window start in the send zone on each send day: Monday to Friday
 * (`TZ=America/New_York 0 9 * * 1-5`), or every day when LINKEDIN_SEND_WEEKENDS is on.
 */
export function outreachCron(env: AppEnv): string {
  const minutes = env.LINKEDIN_SEND_WINDOW.startMinutes;
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const days = env.LINKEDIN_SEND_WEEKENDS ? "*" : "1-5";
  return `TZ=${env.LINKEDIN_SEND_TIMEZONE} ${String(minute)} ${String(hour)} * * ${days}`;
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

/** Hours before the send window that the daily LinkedIn check runs. */
export const VERIFY_LEAD_HOURS = 2;

/**
 * Daily LinkedIn check: on each send day, VERIFY_LEAD_HOURS before the window opens, e.g.
 * `TZ=America/New_York 0 7 * * *` with weekends on.
 */
export function verifyCron(env: AppEnv): string {
  const start = env.LINKEDIN_SEND_WINDOW.startMinutes - VERIFY_LEAD_HOURS * 60;
  // A window opening before 02:00 is not a planned setting (owner's window is 09:00); the
  // clamp keeps the cron valid and the check still runs before the window, just closer to it.
  const minutes = Math.max(0, start);
  const days = env.LINKEDIN_SEND_WEEKENDS ? "*" : "1-5";
  return `TZ=${env.LINKEDIN_SEND_TIMEZONE} ${String(minutes % 60)} ${String(Math.floor(minutes / 60))} * * ${days}`;
}

/** Checks the next LINKEDIN_VERIFY_DAILY unchecked leads with Bright Data (MARKEYE-152). */
export function createLinkedinVerifyDay(
  inngest: Inngest,
  env: AppEnv,
  services: () => HygieneServices,
  notify: (text: string) => Promise<boolean>,
) {
  return inngest.createFunction(
    {
      id: "linkedin-verify-day",
      name: "LinkedIn check of the next leads",
      retries: 2,
      concurrency: [{ limit: 1 }],
      triggers: [{ cron: verifyCron(env) }],
      onFailure: reportFunctionFailure("linkedin-verify-day", env.RUN_MODE),
    },
    async ({ step }) => {
      // Checked before services are built, so "off" never fails on a missing database.
      if (env.LINKEDIN_VERIFY_DAILY === 0) return { skipped: "LINKEDIN_VERIFY_DAILY is 0" };
      const hygiene = services();
      const date = await step.run("today", () =>
        Promise.resolve(zonedParts(hygiene.clock.now(), env.LINKEDIN_SEND_TIMEZONE).date),
      );
      return runLinkedInVerifyDay(hygiene, inngestSteps(step), {
        limit: env.LINKEDIN_VERIFY_DAILY,
        date,
        notify,
        airtable:
          env.airtableEnabled && env.AIRTABLE_API_TOKEN && env.AIRTABLE_BASE_ID
            ? {
                apiToken: env.AIRTABLE_API_TOKEN,
                baseId: env.AIRTABLE_BASE_ID,
                table: env.AIRTABLE_TABLE_NAME,
              }
            : null,
      });
    },
  );
}

/** Local hour of the scout run that also posts the daily summary. */
export const SUMMARY_HOUR = 16;

/** Every day at 08:00 and 16:00 in the send zone (acceptances arrive on weekends too). */
export function scoutCron(env: AppEnv): string {
  return `TZ=${env.LINKEDIN_SEND_TIMEZONE} 0 8,${String(SUMMARY_HOUR)} * * *`;
}

/** True for the 16:00 run, which posts the daily summary. */
export function isSummaryRun(nowMs: number, zone: string): boolean {
  return Math.floor(zonedParts(nowMs, zone).minutes / 60) === SUMMARY_HOUR;
}

export function createLinkedinOutreachScout(
  inngest: Inngest,
  env: AppEnv,
  services: () => OutreachServices,
) {
  return inngest.createFunction(
    {
      id: "linkedin-outreach-scout",
      name: "LinkedIn outreach scout",
      retries: 2,
      concurrency: [{ limit: 1 }],
      triggers: [{ cron: scoutCron(env) }],
      onFailure: reportFunctionFailure("linkedin-outreach-scout", env.LINKEDIN_OUTREACH_MODE),
    },
    async ({ step }) => {
      const s = services();
      const steps = inngestOutreachSteps(step);
      // Memoized, so a replay later in the hour still makes the same choice.
      const summary = await steps.run("summary-slot", () =>
        Promise.resolve(isSummaryRun(s.clock.now(), s.zone)),
      );
      return runScout(s, steps, { summary });
    },
  );
}

export function createHeyReachWebhookHandler(
  inngest: Inngest,
  env: AppEnv,
  services: () => OutreachServices,
) {
  return inngest.createFunction(
    {
      id: "heyreach-webhook",
      name: "HeyReach webhook",
      retries: 3,
      // One event per profile at a time; the atomic accept also makes order harmless.
      concurrency: [{ key: "event.data.profileUrl", limit: 1 }],
      triggers: [{ event: EVENTS.heyreachWebhook }],
      onFailure: reportFunctionFailure("heyreach-webhook", env.LINKEDIN_OUTREACH_MODE),
    },
    async ({ event, step }) =>
      handleHeyReachEvent(
        services(),
        inngestOutreachSteps(step),
        HeyReachWebhookEventSchema.parse(event.data),
      ),
  );
}

/**
 * False alarm job (MARKEYE-151): fails on purpose with no retries, so the run shows as
 * failed in the Inngest dashboard and the failure handler reports it to Sentry.
 */
export function createAlertTestJob(inngest: Inngest, env: AppEnv) {
  return inngest.createFunction(
    {
      id: "alert-test",
      name: "Alert test (fails on purpose)",
      retries: 0,
      triggers: [{ event: EVENTS.alertTestRequested }],
      onFailure: reportFunctionFailure("alert-test", env.RUN_MODE),
    },
    () => {
      throw new Error("[TEST] Inngest failure alert check from hygiene-v (safe to ignore)");
    },
  );
}
