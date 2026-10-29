import { describe, expect, it } from "vitest";
import { configurationStatus, parseEnv } from "../../src/lib/env";
import { EnvError } from "../../src/lib/errors";

const liveBase = {
  RUN_MODE: "live",
  API_TOKEN: "tok",
  DATABASE_URL: "postgres://x",
  INNGEST_EVENT_KEY: "ek",
  INNGEST_SIGNING_KEY: "sk",
  BRIGHTDATA_API_TOKEN: "bd",
  BRIGHTDATA_DATASET_ID: "gd_123",
  BOUNCER_API_KEY: "b",
};

function problems(fn: () => unknown): string[] {
  try {
    fn();
  } catch (e) {
    if (e instanceof EnvError) return [...e.problems];
    throw e;
  }
  throw new Error("expected EnvError");
}

describe("parseEnv", () => {
  it("defaults to dry_run and boots with no secrets", () => {
    const env = parseEnv({});
    expect(env.RUN_MODE).toBe("dry_run");
    expect(env.VERIFIER_CHAIN).toEqual(["bouncer", "emailable", "kickbox", "zerobounce"]);
    expect(env.VERIFICATION_CREDIT_BUDGET).toBe(500);
    expect(env.VERIFY_MODE).toBe("exhaustive");
    expect(env.PARALLEL_ENABLED).toBe(false);
    expect(env.airtableEnabled).toBe(false);
  });

  it("names every missing live secret at once", () => {
    const p = problems(() => parseEnv({ RUN_MODE: "live" }));
    for (const name of [
      "API_TOKEN",
      "DATABASE_URL",
      "INNGEST_EVENT_KEY",
      "INNGEST_SIGNING_KEY",
      "BRIGHTDATA_API_TOKEN",
      "BRIGHTDATA_DATASET_ID",
    ]) {
      expect(p.some((x) => x.startsWith(name))).toBe(true);
    }
    expect(p.some((x) => x.includes("verifier API key"))).toBe(true);
  });

  it("never includes secret values in errors", () => {
    const err = (() => {
      try {
        parseEnv({ ...liveBase, DATABASE_URL: undefined, API_TOKEN: "super-secret-value" });
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err?.message).toContain("DATABASE_URL");
    expect(err?.message).not.toContain("super-secret-value");
  });

  it("restricts the live chain to configured verifiers, keeping order", () => {
    const env = parseEnv({
      ...liveBase,
      BOUNCER_API_KEY: "",
      KICKBOX_API_KEY: "k",
      ZEROBOUNCE_API_KEY: "z",
    });
    expect(env.VERIFIER_CHAIN).toEqual(["kickbox", "zerobounce"]);
    expect(env.VERIFIER_CHAIN_REQUESTED).toEqual(["bouncer", "emailable", "kickbox", "zerobounce"]);
  });

  it("honors a custom chain order and rejects unknown verifiers", () => {
    expect(parseEnv({ VERIFIER_CHAIN: "zerobounce, bouncer" }).VERIFIER_CHAIN).toEqual([
      "zerobounce",
      "bouncer",
    ]);
    expect(problems(() => parseEnv({ VERIFIER_CHAIN: "bouncer,reacher" }))[0]).toContain("reacher");
  });

  it("requires a Parallel key only when Parallel is enabled in live mode", () => {
    expect(parseEnv({ ...liveBase, PARALLEL_ENABLED: "false" }).PARALLEL_ENABLED).toBe(false);
    expect(problems(() => parseEnv({ ...liveBase, PARALLEL_ENABLED: "true" }))).toEqual([
      "PARALLEL_API_KEY is required when PARALLEL_ENABLED=true",
    ]);
  });

  it("requires Airtable token and base together", () => {
    expect(problems(() => parseEnv({ ...liveBase, AIRTABLE_API_TOKEN: "a" }))[0]).toContain(
      "AIRTABLE",
    );
    expect(
      parseEnv({ ...liveBase, AIRTABLE_API_TOKEN: "a", AIRTABLE_BASE_ID: "app1" }).airtableEnabled,
    ).toBe(true);
  });

  it("rejects an invalid RUN_MODE", () => {
    expect(problems(() => parseEnv({ RUN_MODE: "production" }))[0]).toContain("RUN_MODE");
  });

  it("ignores non-string bindings such as service objects", () => {
    expect(() => parseEnv({ SOME_BINDING: { fetch: () => null } })).not.toThrow();
  });
});

const outreachLiveBase = {
  ...liveBase,
  LINKEDIN_OUTREACH_MODE: "live",
  HEYREACH_API_KEY: "hr-secret-key",
  HEYREACH_CAMPAIGN_ID: "2002",
  HEYREACH_WEBHOOK_SECRET: "wh-secret-value",
  AIRTABLE_API_TOKEN: "at-secret",
  AIRTABLE_BASE_ID: "app1",
};

describe("parseEnv: LinkedIn outreach", () => {
  it("defaults to dry run, 20 per day, 09:00-13:00 New York, not paused", () => {
    const env = parseEnv({});
    expect(env.LINKEDIN_OUTREACH_MODE).toBe("dry_run");
    expect(env.outreachLive).toBe(false);
    expect(env.LINKEDIN_OUTREACH_PAUSED).toBe(false);
    expect(env.LINKEDIN_DAILY_LIMIT).toBe(20);
    expect(env.LINKEDIN_SEND_WINDOW).toEqual({
      start: "09:00",
      end: "13:00",
      startMinutes: 540,
      endMinutes: 780,
    });
    expect(env.LINKEDIN_SEND_TIMEZONE).toBe("America/New_York");
    expect(env.HEYREACH_API_KEY).toBeUndefined();
    expect(env.SLACK_WEBHOOK_URL).toBeUndefined();
  });

  it("accepts a lower daily limit and rejects one above 20 or below 1", () => {
    expect(parseEnv({ LINKEDIN_DAILY_LIMIT: "5" }).LINKEDIN_DAILY_LIMIT).toBe(5);
    expect(problems(() => parseEnv({ LINKEDIN_DAILY_LIMIT: "21" }))[0]).toContain(
      "LINKEDIN_DAILY_LIMIT",
    );
    expect(problems(() => parseEnv({ LINKEDIN_DAILY_LIMIT: "0" }))[0]).toContain(
      "LINKEDIN_DAILY_LIMIT",
    );
  });

  it.each(["13:00-09:00", "9-13", "09:00-09:00", "25:00-26:00", "09:00"])(
    "rejects send window %j",
    (value) => {
      expect(problems(() => parseEnv({ LINKEDIN_SEND_WINDOW: value }))[0]).toContain(
        "LINKEDIN_SEND_WINDOW",
      );
    },
  );

  it("parses a custom send window", () => {
    expect(parseEnv({ LINKEDIN_SEND_WINDOW: "10:30-15:45" }).LINKEDIN_SEND_WINDOW).toEqual({
      start: "10:30",
      end: "15:45",
      startMinutes: 630,
      endMinutes: 945,
    });
  });

  it("rejects an unknown time zone and accepts a real one", () => {
    expect(problems(() => parseEnv({ LINKEDIN_SEND_TIMEZONE: "Mars/Olympus" }))[0]).toContain(
      "LINKEDIN_SEND_TIMEZONE",
    );
    expect(parseEnv({ LINKEDIN_SEND_TIMEZONE: "America/Chicago" }).LINKEDIN_SEND_TIMEZONE).toBe(
      "America/Chicago",
    );
  });

  it("validates campaign id, trial end date and Slack URL shapes", () => {
    expect(problems(() => parseEnv({ HEYREACH_CAMPAIGN_ID: "abc" }))[0]).toContain(
      "HEYREACH_CAMPAIGN_ID",
    );
    expect(problems(() => parseEnv({ HEYREACH_TRIAL_ENDS_ON: "2026-13-01" }))[0]).toContain(
      "HEYREACH_TRIAL_ENDS_ON",
    );
    expect(problems(() => parseEnv({ SLACK_WEBHOOK_URL: "http://example.com/x" }))[0]).toContain(
      "SLACK_WEBHOOK_URL",
    );
    const env = parseEnv({
      HEYREACH_CAMPAIGN_ID: "2002",
      HEYREACH_TRIAL_ENDS_ON: "2026-11-11",
      SLACK_WEBHOOK_URL: "https://example.com/hook",
      LINKEDIN_OUTREACH_PAUSED: "true",
    });
    expect(env.HEYREACH_CAMPAIGN_ID).toBe("2002");
    expect(env.HEYREACH_TRIAL_ENDS_ON).toBe("2026-11-11");
    expect(env.LINKEDIN_OUTREACH_PAUSED).toBe(true);
  });

  it("names every missing variable for live outreach without values", () => {
    const p = problems(() => parseEnv({ LINKEDIN_OUTREACH_MODE: "live", API_TOKEN: "tok-value" }));
    for (const name of [
      "RUN_MODE",
      "HEYREACH_API_KEY",
      "HEYREACH_CAMPAIGN_ID",
      "HEYREACH_WEBHOOK_SECRET",
      "AIRTABLE_API_TOKEN",
      "AIRTABLE_BASE_ID",
      "DATABASE_URL",
    ]) {
      expect(p.some((x) => x.startsWith(name))).toBe(true);
    }
    expect(p.join("\n")).not.toContain("tok-value");
  });

  it("rejects live outreach while RUN_MODE is dry_run", () => {
    const { RUN_MODE: _ignored, ...rest } = outreachLiveBase;
    expect(problems(() => parseEnv({ ...rest, RUN_MODE: "dry_run" }))).toEqual([
      "RUN_MODE must be live when LINKEDIN_OUTREACH_MODE=live",
    ]);
  });

  it("is live only when both modes are live", () => {
    expect(parseEnv(outreachLiveBase).outreachLive).toBe(true);
    expect(parseEnv({ ...outreachLiveBase, LINKEDIN_OUTREACH_MODE: "dry_run" }).outreachLive).toBe(
      false,
    );
    expect(parseEnv(liveBase).outreachLive).toBe(false);
  });
});

describe("configurationStatus", () => {
  it("reports LinkedIn outreach as mode and booleans only", () => {
    const status = configurationStatus(
      parseEnv({ ...outreachLiveBase, SLACK_WEBHOOK_URL: "https://example.com/slack-secret" }),
    );
    expect(status.linkedinOutreach).toEqual({
      mode: "live",
      live: true,
      heyreach: true,
      campaign: true,
      webhookSecret: true,
      slack: true,
      paused: false,
    });
    expect(JSON.stringify(status)).not.toMatch(/hr-secret-key|wh-secret-value|slack-secret|2002/);
  });

  it("reports booleans only", () => {
    const status = configurationStatus(parseEnv(liveBase));
    expect(JSON.stringify(status)).not.toMatch(/tok|postgres|gd_123/);
    expect(status.verifiers).toEqual({
      bouncer: true,
      emailable: false,
      kickbox: false,
      zerobounce: false,
    });
  });
});
