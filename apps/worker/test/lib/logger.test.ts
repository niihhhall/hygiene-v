import { describe, expect, it } from "vitest";
import { createLogger, isSecretKey, redact } from "../../src/lib/logger";

function capture(level: "debug" | "info" = "debug") {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger({
    level,
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
    now: () => new Date(0),
  });
  return { logger, lines };
}

describe("logger", () => {
  it("writes one JSON object per call with timestamp, level and message", () => {
    const { logger, lines } = capture();
    logger.info("hello", { leadId: "L-1" });
    expect(lines).toEqual([
      { ts: "1970-01-01T00:00:00.000Z", level: "info", msg: "hello", leadId: "L-1" },
    ]);
  });

  it("redacts secret-looking keys at any depth", () => {
    const { logger, lines } = capture();
    logger.info("call", {
      apiKey: "abc",
      nested: { Authorization: "Bearer xyz", token: "t" },
      password: "p",
    });
    const out = JSON.stringify(lines[0]);
    expect(out).not.toMatch(/abc|xyz|"t"|"p"/);
    expect(lines[0]).toMatchObject({
      apiKey: "[REDACTED]",
      nested: { Authorization: "[REDACTED]", token: "[REDACTED]" },
    });
  });

  it("redacts a Slack webhook URL field", () => {
    const { logger, lines } = capture();
    logger.info("alert", { slackWebhookUrl: "https://example.com/services/hook-secret" });
    expect(lines[0]).toMatchObject({ slackWebhookUrl: "[REDACTED]" });
    expect(JSON.stringify(lines[0])).not.toContain("hook-secret");
  });

  it("omits provider payloads entirely", () => {
    const { logger, lines } = capture();
    logger.info("resp", { raw: { email: "jane@acme.com" }, response_payload: { a: 1 } });
    expect(lines[0]).toMatchObject({ raw: "[omitted]", response_payload: "[omitted]" });
  });

  it("masks emails inside messages and string values", () => {
    const { logger, lines } = capture();
    logger.warn("verifying jane.doe@acme.com", {
      candidate: "John.Smith@Example.org",
      note: "x a@b.co y",
    });
    expect(lines[0]).toMatchObject({
      msg: "verifying j***@acme.com",
      candidate: "J***@Example.org",
      note: "x a***@b.co y",
    });
  });

  it("strips bearer tokens from free text and error messages", () => {
    const { logger, lines } = capture();
    logger.error("failed", { err: new Error("401 for Bearer sk_live_123") });
    expect(JSON.stringify(lines[0])).not.toContain("sk_live_123");
  });

  it("respects the minimum level", () => {
    const { logger, lines } = capture("info");
    logger.debug("hidden");
    logger.info("shown");
    expect(lines.map((l) => l["msg"])).toEqual(["shown"]);
  });

  it("child loggers carry base fields", () => {
    const { logger, lines } = capture();
    logger.child({ runKey: "r1" }).child({ step: "verify" }).info("x");
    expect(lines[0]).toMatchObject({ runKey: "r1", step: "verify" });
  });
});

describe("isSecretKey", () => {
  it.each([
    "apiKey",
    "API_KEY",
    "BOUNCER_API_KEY",
    "INNGEST_SIGNING_KEY",
    "eventKey",
    "key",
    "token",
    "accessToken",
    "Authorization",
    "password",
    "client_secret",
    "x-api-key",
  ])("treats %j as secret", (k) => {
    expect(isSecretKey(k)).toBe(true);
  });

  it.each(["runKey", "idempotencyKey", "leadId", "keyword", "monkey", "request_hash", "status"])(
    "does not treat %j as secret",
    (k) => {
      expect(isSecretKey(k)).toBe(false);
    },
  );
});

describe("redact", () => {
  it("handles circular references and deep nesting", () => {
    const a: Record<string, unknown> = { name: "a" };
    a["self"] = a;
    expect(redact(a)).toEqual({ name: "a", self: "[circular]" });
    const deep = { l1: { l2: { l3: { l4: { l5: { l6: { l7: 1 } } } } } } };
    expect(JSON.stringify(redact(deep))).toContain("[truncated]");
  });
});
