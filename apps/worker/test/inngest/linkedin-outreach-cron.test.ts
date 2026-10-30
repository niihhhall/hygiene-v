import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { createInngest } from "../../src/inngest/client";
import {
  createHeyReachWebhookHandler,
  createLinkedinOutreachDay,
  createLinkedinOutreachScout,
  inngestOutreachSteps,
  isSummaryRun,
  outreachCron,
  scoutCron,
} from "../../src/inngest/functions/linkedinOutreach";
import { parseEnv } from "../../src/lib/env";
import { noopLogger } from "../../src/lib/logger";
import { buildOutreachServices } from "../../src/pipeline/outreach-services";

describe("LinkedIn outreach cron", () => {
  it("runs Monday to Friday at 09:00 New York by default", () => {
    expect(outreachCron(parseEnv({}))).toBe("TZ=America/New_York 0 9 * * 1-5");
  });

  it("follows a changed window and zone", () => {
    expect(
      outreachCron(
        parseEnv({
          LINKEDIN_SEND_WINDOW: "10:30-12:00",
          LINKEDIN_SEND_TIMEZONE: "America/Chicago",
        }),
      ),
    ).toBe("TZ=America/Chicago 30 10 * * 1-5");
  });

  it("runs every day when weekends are on", () => {
    expect(outreachCron(parseEnv({ LINKEDIN_SEND_WEEKENDS: "true" }))).toBe(
      "TZ=America/New_York 0 9 * * *",
    );
  });

  it("builds the Inngest functions without touching services", () => {
    const env = parseEnv({});
    let built = 0;
    const services = () => {
      built++;
      return buildOutreachServices(env, new MemoryRepository(), noopLogger);
    };
    const inngest = createInngest(env);
    expect(createLinkedinOutreachDay(inngest, env, services)).toBeDefined();
    expect(createLinkedinOutreachScout(inngest, env, services)).toBeDefined();
    expect(createHeyReachWebhookHandler(inngest, env, services)).toBeDefined();
    expect(built).toBe(0);
  });

  it("runs the scout every day at 08:00 and 16:00 in the send zone", () => {
    expect(scoutCron(parseEnv({}))).toBe("TZ=America/New_York 0 8,16 * * *");
    expect(scoutCron(parseEnv({ LINKEDIN_SEND_TIMEZONE: "America/Chicago" }))).toBe(
      "TZ=America/Chicago 0 8,16 * * *",
    );
  });

  it("posts the summary only on the 16:00 run", () => {
    const NY = "America/New_York";
    // 2026-10-29 is EDT (UTC-4); 2026-11-02 is EST (UTC-5).
    expect(isSummaryRun(Date.UTC(2026, 9, 29, 20, 0), NY)).toBe(true);
    expect(isSummaryRun(Date.UTC(2026, 9, 29, 20, 59), NY)).toBe(true);
    expect(isSummaryRun(Date.UTC(2026, 9, 29, 12, 0), NY)).toBe(false);
    expect(isSummaryRun(Date.UTC(2026, 10, 2, 21, 0), NY)).toBe(true);
  });

  it("passes step ids and ISO times through to Inngest", async () => {
    const seen: string[] = [];
    const steps = inngestOutreachSteps({
      run: (id, fn) => {
        seen.push(`run ${id}`);
        return fn();
      },
      sleepUntil: (id, time) => {
        seen.push(`sleep ${id} ${time}`);
        return Promise.resolve();
      },
    });
    expect(await steps.run("plan-day", () => Promise.resolve(3))).toBe(3);
    await steps.sleepUntil("wait-T-01", "2026-10-29T13:05:00.000Z");
    expect(seen).toEqual(["run plan-day", "sleep wait-T-01 2026-10-29T13:05:00.000Z"]);
  });
});
