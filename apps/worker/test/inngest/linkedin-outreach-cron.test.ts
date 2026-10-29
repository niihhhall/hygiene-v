import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { createInngest } from "../../src/inngest/client";
import {
  createLinkedinOutreachDay,
  inngestOutreachSteps,
  outreachCron,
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

  it("builds the Inngest function without touching services", () => {
    const env = parseEnv({});
    let built = 0;
    const fn = createLinkedinOutreachDay(createInngest(env), env, () => {
      built++;
      return buildOutreachServices(env, new MemoryRepository(), noopLogger);
    });
    expect(fn).toBeDefined();
    expect(built).toBe(0);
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
