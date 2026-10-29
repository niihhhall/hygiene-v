import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { parseEnv } from "../../src/lib/env";
import { createLogger, noopLogger } from "../../src/lib/logger";
import { buildOutreachServices, DRY_RUN_SLACK_URL } from "../../src/pipeline/outreach-services";
import { dryRunFixtures } from "../../src/services/fixtures";
import type { CallContext } from "../../src/services/provider-client";
import { postSlack } from "../../src/services/slack.service";
import { FakeClock } from "../helpers/fake-clock";

const webhookUrl = "https://hooks.slack.invalid/test-only-fake-webhook";
const text = "LinkedIn request accepted: Test Lead (Example Firm).";
const meta = { kind: "acceptance" as const, leadId: "T-01" };

function context(mode: "live" | "dry_run", f?: typeof fetch) {
  const repo = new MemoryRepository();
  const insert = vi.spyOn(repo, "insertProviderResponse");
  const lines: string[] = [];
  const ctx: CallContext = {
    repo,
    logger: createLogger({ level: "debug", sink: (line) => lines.push(line) }),
    mode,
    clock: new FakeClock(Date.UTC(2026, 9, 29, 14)),
    retry: { maxAttempts: 1, random: () => 0 },
    ...(f ? { fetch: f } : {}),
    ...(mode === "live" ? {} : { fixtures: dryRunFixtures }),
  };
  return { ctx, insert, lines };
}

describe("postSlack", () => {
  it("logs one line and calls nothing when no webhook is configured", async () => {
    const f = vi.fn<typeof fetch>();
    const { ctx, insert, lines } = context("live", f);
    expect(await postSlack(null, text, ctx, meta)).toEqual({
      delivered: false,
      reason: "not_configured",
    });
    expect(f).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("Test Lead");
  });

  it("answers from the fixture in dry run and stores only kind and lead id", async () => {
    const f = vi.fn<typeof fetch>(() => {
      throw new Error("network must not be used in dry run");
    });
    const { ctx, insert } = context("dry_run", f);
    expect(await postSlack({ webhookUrl }, text, ctx, meta)).toEqual({ delivered: true });
    expect(f).not.toHaveBeenCalled();
    expect(insert).toHaveBeenCalledTimes(1);
    const row = insert.mock.calls[0]?.[0];
    expect(row?.provider).toBe("slack:dry_run");
    expect(row?.endpoint).toBe("/incoming-webhook");
    expect(row?.requestPayload).toEqual({ kind: "acceptance", leadId: "T-01" });
    expect(JSON.stringify(row)).not.toContain("Test Lead");
    expect(JSON.stringify(row)).not.toContain(webhookUrl);
  });

  it("posts the text to the webhook URL in live mode without storing the URL", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(new Response("ok", { status: 200 })));
    const { ctx, insert } = context("live", f);
    expect(await postSlack({ webhookUrl }, text, ctx, meta)).toEqual({ delivered: true });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] ?? [];
    expect(url).toBe(webhookUrl);
    expect(init?.method).toBe("POST");
    expect(typeof init?.body).toBe("string");
    expect(JSON.parse(init?.body as string)).toEqual({ text });
    expect(JSON.stringify(insert.mock.calls)).not.toContain(webhookUrl);
    expect(JSON.stringify(insert.mock.calls)).not.toContain("Test Lead");
  });

  it("returns delivered false on HTTP 500 and does not throw", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(new Response("no", { status: 500 })));
    const { ctx, lines } = context("live", f);
    expect(await postSlack({ webhookUrl }, text, ctx, meta)).toEqual({
      delivered: false,
      reason: "HTTP 500",
    });
    expect(lines.some((l) => l.includes("slack alert failed"))).toBe(true);
    expect(lines.join("\n")).not.toContain(webhookUrl);
  });

  it("returns delivered false on a network error", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.reject(new TypeError("fetch failed")));
    const { ctx } = context("live", f);
    expect(await postSlack({ webhookUrl }, text, ctx, meta)).toEqual({
      delivered: false,
      reason: "network error",
    });
  });
});

describe("outreach Slack config", () => {
  it("uses the placeholder in dry run even when SLACK_WEBHOOK_URL is set", () => {
    const s = buildOutreachServices(
      parseEnv({ SLACK_WEBHOOK_URL: webhookUrl }),
      new MemoryRepository(),
      noopLogger,
    );
    expect(s.slack).toEqual({ webhookUrl: DRY_RUN_SLACK_URL });
  });
});
