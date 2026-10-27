import { describe, expect, it } from "vitest";
import { parseEnv } from "../../src/lib/env";
import { getFinalOptions } from "../helpers/sentry-final-options";
import {
  NO_REQUEST_DATA,
  SENTRY_DISABLED,
  reportError,
  scrubEvent,
  sentryOptions,
  sentryOptionsFromRawEnv,
  stripQueryParams,
} from "../../src/lib/sentry";
import { reportFunctionFailure } from "../../src/inngest/functions/leadHygieneWorkflow";

const DSN = "https://publickey@o0.ingest.sentry.io/0";

describe("sentryOptions", () => {
  it("is off without a DSN and always off in test mode", () => {
    expect(sentryOptions(parseEnv({}))).toEqual(SENTRY_DISABLED);
    expect(sentryOptions(parseEnv({ SENTRY_DSN: DSN, RUN_MODE: "test" }))).toEqual(SENTRY_DISABLED);
  });

  // The SDK merges our options with the raw Worker env; it must not turn Sentry back on
  // with the raw DSN and without our scrubbing hooks (Macroscope + CodeRabbit, PR #6).
  it.each([
    ["test mode", { SENTRY_DSN: DSN, RUN_MODE: "test" }],
    ["invalid env", { SENTRY_DSN: DSN, RUN_MODE: "bogus" }],
  ])("stays off after the SDK merges the raw env (%s)", (_name, raw) => {
    const final = getFinalOptions(sentryOptionsFromRawEnv(raw), raw);
    expect(final).toMatchObject({ enabled: false, dsn: "" });
  });

  it("turns on with a DSN, errors only, no request data, environment from the run mode", () => {
    const raw = { SENTRY_DSN: DSN };
    const final = getFinalOptions(sentryOptionsFromRawEnv(raw), raw);
    expect(final).toMatchObject({
      dsn: DSN,
      environment: "dry_run",
      tracesSampleRate: 0,
      dataCollection: NO_REQUEST_DATA,
    });
    expect(final.enabled).not.toBe(false);
    expect(typeof final.beforeSend).toBe("function");
    expect(NO_REQUEST_DATA).toEqual({
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    });
    expect(
      sentryOptions(parseEnv({ SENTRY_DSN: DSN, SENTRY_ENVIRONMENT: "development" })).environment,
    ).toBe("development");
  });
});

describe("scrubEvent", () => {
  const event = {
    message: "verify failed for jane.doe@acme.com",
    request: {
      headers: { authorization: "Bearer real-looking-token-value", "user-agent": "curl" },
      url: "https://worker.example/api/leads/L-1",
    },
    extra: {
      api_key: "sk_live_should_not_leave",
      raw_response: { email: "jane.doe@acme.com", name: "Jane Doe" },
      csv_text: "lead_id,full_name\nL-1,Jane Doe",
      note: "Bearer abc.def.ghi",
    },
    exception: {
      values: [
        {
          type: "Error",
          value: "lookup failed for bob@firm.com",
          stacktrace: { frames: [{ filename: "src/x.ts", lineno: 7, vars: { lead: "L-1" } }] },
        },
      ],
    },
  };

  it("masks emails, redacts secrets and drops payloads", () => {
    const out = JSON.stringify(scrubEvent(event));
    expect(out).not.toMatch(/jane\.doe@|bob@|Jane Doe/);
    expect(out).not.toContain("real-looking-token-value");
    expect(out).not.toContain("sk_live_should_not_leave");
    expect(out).not.toContain("abc.def.ghi");
    expect(out).toContain("j***@acme.com");
    expect(out).toContain("b***@firm.com");
  });

  it("keeps deep stack frames intact (log depth limit does not apply)", () => {
    const out = scrubEvent(event);
    expect(out.exception.values[0]?.stacktrace.frames[0]).toEqual({
      filename: "src/x.ts",
      lineno: 7,
      vars: { lead: "L-1" },
    });
  });

  it("drops database query parameters, including in linked causes and breadcrumbs", () => {
    const failed =
      'Failed query: insert into "csv_imports" ("csv_text") values ($1)\nparams: lead_id,full_name\nL-1,Jane Doe,jane.doe@acme.com';
    const out = scrubEvent({
      exception: {
        values: [
          { type: "Error", value: failed },
          { type: "NeonDbError", value: "cause: " + failed },
        ],
      },
      breadcrumbs: [{ message: failed }],
    });
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/Jane Doe|jane|L-1,/);
    expect(out.exception.values[0]?.value).toBe(
      'Failed query: insert into "csv_imports" ("csv_text") values ($1)\nparams: [omitted]',
    );
    expect(out.breadcrumbs[0]?.message).toContain("params: [omitted]");
  });

  it("leaves messages without query parameters alone", () => {
    expect(stripQueryParams("timeout after 30 s")).toBe("timeout after 30 s");
  });

  it("does not change the original event", () => {
    scrubEvent(event);
    expect(event.message).toContain("jane.doe@acme.com");
  });
});

describe("reporting without Sentry initialised", () => {
  it("is a safe no-op", () => {
    expect(() => {
      reportError(new Error("x"), { lead_id: "L-1", missing: undefined, empty: null });
    }).not.toThrow();
    expect(() => {
      reportFunctionFailure(
        "lead-hygiene-workflow",
        "dry_run",
      )({
        error: new Error("step failed"),
        event: { data: { event: { name: "leads/hygiene.requested", data: { leadId: "L-1" } } } },
      });
      reportFunctionFailure("csv-import-workflow", "dry_run")({ error: "boom", event: null });
    }).not.toThrow();
  });
});
