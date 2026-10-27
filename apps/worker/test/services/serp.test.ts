import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { noopLogger } from "../../src/lib/logger";
import { dryRunFixtures } from "../../src/services/fixtures";
import type { CallContext } from "../../src/services/provider-client";
import { googleSearch, googleSearchUrl, parseSerpBody } from "../../src/services/serp.service";
import { FakeClock } from "../helpers/fake-clock";

const cfg = { apiToken: "test-only-fake-credential-123", zone: "serp_test", retryDelayMs: 100 };
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const organic = [{ link: "https://www.linkedin.com/in/janedoe", title: "Jane Doe | LinkedIn" }];
const ctx = (
  f: typeof fetch,
  repo = new MemoryRepository(),
  clock = new FakeClock(),
): CallContext => ({
  repo,
  logger: noopLogger,
  mode: "live",
  fetch: f,
  clock,
  retry: { maxAttempts: 1 },
});

describe("googleSearch", () => {
  it("sends the query to the zone as a Google JSON search and returns organic results", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json({ organic })));
    const out = await googleSearch('site:linkedin.com/in "Acme"', cfg, ctx(f));
    expect(out).toEqual({
      kind: "results",
      fromCache: false,
      attempts: 1,
      results: [
        { link: organic[0]!.link, title: "Jane Doe | LinkedIn", description: null, source: null },
      ],
    });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://api.brightdata.com/request");
    expect((init?.headers as Record<string, string>)["authorization"]).toBe(
      `Bearer ${cfg.apiToken}`,
    );
    const body = JSON.parse(init?.body as string) as { zone: string; url: string; format: string };
    expect(body).toMatchObject({ zone: "serp_test", format: "raw" });
    expect(new URL(body.url).searchParams.get("q")).toBe('site:linkedin.com/in "Acme"');
    expect(new URL(body.url).searchParams.get("brd_json")).toBe("1");
  });

  it("retries an empty or cut-off answer and does not cache it", async () => {
    const repo = new MemoryRepository();
    const clock = new FakeClock();
    const f = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => Promise.resolve(new Response("", { status: 200 })))
      .mockImplementationOnce(() => Promise.resolve(new Response('{"organic":[', { status: 200 })))
      .mockImplementationOnce(() => Promise.resolve(json({ organic })));
    const out = await googleSearch("q", cfg, ctx(f, repo, clock));
    expect(out).toMatchObject({ kind: "results", attempts: 3 });
    expect(clock.sleeps).toEqual([100, 200]);
    // The good answer is cached: the same search again makes no request.
    await googleSearch("q", cfg, ctx(f, repo, clock));
    expect(f).toHaveBeenCalledTimes(3);
  });

  it("waits out Bright Data's 15 s block on a recently failed query before trying again", async () => {
    const clock = new FakeClock();
    const rejected =
      "This query recently failed and cannot be attempted at this time. Please try again later, after a minimum of 15 seconds.";
    const f = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => Promise.resolve(new Response(rejected, { status: 200 })))
      .mockImplementationOnce(() => Promise.resolve(json({ organic })));
    const out = await googleSearch("q", cfg, ctx(f, new MemoryRepository(), clock));
    expect(out).toMatchObject({ kind: "results", attempts: 2 });
    expect(clock.sleeps).toEqual([16_000]);
  });

  it("fails after the last try, and at once on an auth error", async () => {
    const empty = vi.fn<typeof fetch>(() => Promise.resolve(new Response("", { status: 200 })));
    expect(await googleSearch("q", cfg, ctx(empty))).toEqual({
      kind: "failed",
      reason: "empty or cut-off response",
      attempts: 4,
    });
    const denied = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}", { status: 401 })));
    expect(await googleSearch("q", cfg, ctx(denied))).toEqual({
      kind: "failed",
      reason: "HTTP 401",
      attempts: 1,
    });
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it("answers from fixtures in dry run without calling fetch", async () => {
    const f = vi.fn<typeof fetch>();
    const out = await googleSearch("q", cfg, {
      ...ctx(f),
      mode: "dry_run",
      fixtures: dryRunFixtures,
    });
    expect(out.kind).toBe("results");
    expect(f).not.toHaveBeenCalled();
  });
});

describe("parseSerpBody", () => {
  it("treats a body without organic as zero results and skips malformed entries", () => {
    expect(parseSerpBody({ general: {} })).toEqual([]);
    expect(parseSerpBody({ organic: [{ title: "no link" }, ...organic] })).toHaveLength(1);
    expect(parseSerpBody(null)).toBeNull();
    expect(parseSerpBody({ unparsed: "<html>" })).toBeNull();
  });

  it("builds a US English Google URL", () => {
    const url = new URL(googleSearchUrl("a b", 5));
    expect(url.searchParams.get("num")).toBe("5");
    expect(url.searchParams.get("gl")).toBe("us");
  });
});
