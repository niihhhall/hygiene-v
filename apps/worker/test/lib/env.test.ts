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

describe("configurationStatus", () => {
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
