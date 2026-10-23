import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { HttpError, TimeoutError } from "../../src/lib/errors";
import { noopLogger } from "../../src/lib/logger";
import {
  callProvider,
  type CallContext,
  type FixtureResponder,
  type ProviderRequest,
} from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";

const SECRET = "test-only-fake-credential-123";

function request(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    provider: "bouncer",
    endpoint: "/v1/email/verify",
    method: "GET",
    url: `https://api.example.test/v1/email/verify?email=jane%40acme.com&key=${SECRET}`,
    headers: { "x-api-key": SECRET },
    payload: { email: "jane@acme.com" },
    cacheTtlMs: 60_000,
    creditsFor: () => 1,
    ...over,
  };
}

function fixtures(status = 200, body: unknown = { status: "deliverable" }) {
  const respond = vi.fn<FixtureResponder["respond"]>(() => ({ status, body }));
  return { respond };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function ctx(over: Partial<CallContext> = {}): CallContext & { repo: MemoryRepository } {
  return {
    repo: new MemoryRepository(),
    logger: noopLogger,
    mode: "dry_run",
    clock: new FakeClock(1_000_000),
    leadId: null,
    ...over,
  } as CallContext & {
    repo: MemoryRepository;
  };
}

describe("callProvider — dry_run / test", () => {
  it("answers from fixtures and never calls fetch", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const fx = fixtures();
    const c = ctx({ fetch: fetchSpy, fixtures: fx });
    const res = await callProvider(c, request());
    expect(res).toMatchObject({ status: 200, body: { status: "deliverable" }, fromCache: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fx.respond).toHaveBeenCalledWith("bouncer", "/v1/email/verify", {
      email: "jane@acme.com",
    });
  });

  it("stores rows under <provider>:dry_run with simulated credits", async () => {
    const c = ctx({ fixtures: fixtures() });
    await callProvider(c, request());
    expect(await c.repo.creditsUsed(["bouncer:dry_run"])).toBe(1);
    expect(await c.repo.creditsUsed(["bouncer"])).toBe(0);
  });

  it("refuses to run without a fixture responder", async () => {
    await expect(callProvider(ctx(), request())).rejects.toThrow(/No fixture responder/);
  });
});

describe("callProvider — caching", () => {
  it("serves the second identical call from cache", async () => {
    const fx = fixtures();
    const c = ctx({ fixtures: fx });
    const first = await callProvider(c, request());
    const second = await callProvider(c, request());
    expect(fx.respond).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({
      fromCache: true,
      body: first.body,
      requestHash: first.requestHash,
    });
  });

  it("does not reuse a cached response from a different payload", async () => {
    const fx = fixtures();
    const c = ctx({ fixtures: fx });
    await callProvider(c, request());
    await callProvider(c, request({ payload: { email: "john@acme.com" } }));
    expect(fx.respond).toHaveBeenCalledTimes(2);
  });

  it("treats payload key order as the same request", async () => {
    const fx = fixtures();
    const c = ctx({ fixtures: fx });
    await callProvider(c, request({ payload: { a: 1, b: 2 } }));
    expect((await callProvider(c, request({ payload: { b: 2, a: 1 } }))).fromCache).toBe(true);
  });

  it("force bypasses the cache", async () => {
    const fx = fixtures();
    const c = ctx({ fixtures: fx });
    await callProvider(c, request());
    await callProvider(c, request({ force: true }));
    expect(fx.respond).toHaveBeenCalledTimes(2);
  });

  it("expires cache entries after the TTL", async () => {
    const clock = new FakeClock(1_000_000);
    const fx = fixtures();
    const c = ctx({ fixtures: fx, clock, repo: new MemoryRepository(() => new Date(clock.now())) });
    await callProvider(c, request({ cacheTtlMs: 1000 }));
    clock.advance(5000);
    await callProvider(c, request({ cacheTtlMs: 1000 }));
    expect(fx.respond).toHaveBeenCalledTimes(2);
  });

  it("never caches error responses or bodies marked non-cacheable", async () => {
    const failing = fixtures(503, { error: "busy" });
    const c1 = ctx({ fixtures: failing });
    await expect(callProvider(c1, request())).rejects.toBeInstanceOf(HttpError);
    await expect(callProvider(c1, request())).rejects.toBeInstanceOf(HttpError);
    expect(failing.respond).toHaveBeenCalledTimes(2);

    const tryLater = fixtures(200, { status: "unknown", reason: "timeout" });
    const c2 = ctx({ fixtures: tryLater });
    const req = request({ isCacheable: (b) => (b as { status: string }).status !== "unknown" });
    await callProvider(c2, req);
    await callProvider(c2, req);
    expect(tryLater.respond).toHaveBeenCalledTimes(2);
  });
});

describe("callProvider — live", () => {
  it("retries 503 with backoff, records every attempt, and returns the success", async () => {
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(503, { error: "busy" }))
      .mockResolvedValueOnce(jsonResponse(200, { status: "deliverable" }));
    const clock = new FakeClock();
    const c = ctx({ mode: "live", fetch: fetchSpy, clock, retry: { random: () => 0.5 } });
    const res = await callProvider(c, request());
    expect(res.body).toEqual({ status: "deliverable" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(clock.sleeps).toEqual([500]);
    expect(await c.repo.creditsUsed(["bouncer"])).toBe(1);
  });

  it("does not retry 401 and surfaces an HttpError with the status", async () => {
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(401, { error: "bad key" }));
    const c = ctx({ mode: "live", fetch: fetchSpy });
    await expect(callProvider(c, request())).rejects.toMatchObject({
      name: "HttpError",
      status: 401,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("passes Retry-After through to the backoff", async () => {
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(429, {}, { "retry-after": "4" }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    const clock = new FakeClock();
    await callProvider(
      ctx({ mode: "live", fetch: fetchSpy, clock, retry: { random: () => 0 } }),
      request(),
    );
    expect(clock.sleeps).toEqual([4000]);
  });

  it("never stores the URL, headers or API key", async () => {
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(200, { status: "deliverable" }));
    const repo = new MemoryRepository();
    const insert = vi.spyOn(repo, "insertProviderResponse");
    await callProvider(ctx({ mode: "live", fetch: fetchSpy, repo }), request());
    expect(JSON.stringify(insert.mock.calls)).not.toContain(SECRET);
    expect(fetchSpy.mock.calls[0]?.[0]).toContain(SECRET);
  });

  it("sends JSON bodies with a content-type header", async () => {
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(200, {}));
    await callProvider(
      ctx({ mode: "live", fetch: fetchSpy }),
      request({ method: "POST", body: { emails: ["a@b.co"] } }),
    );
    const init = fetchSpy.mock.calls[0]?.[1];
    expect(init?.body).toBe('{"emails":["a@b.co"]}');
    expect((init?.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });

  it("times out slow requests", async () => {
    const hang = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const c = ctx({ mode: "live", fetch: hang, retry: { maxAttempts: 1 } });
    await expect(callProvider(c, request({ timeoutMs: 20 }))).rejects.toBeInstanceOf(TimeoutError);
  });

  it("does not share cache entries between dry_run and live", async () => {
    const repo = new MemoryRepository();
    await callProvider(ctx({ repo, fixtures: fixtures() }), request());
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(200, { status: "deliverable" }));
    const res = await callProvider(ctx({ repo, mode: "live", fetch: fetchSpy }), request());
    expect(res.fromCache).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("uses the per-provider rate limiter", async () => {
    const take = vi.fn(() => Promise.resolve());
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(200, {}));
    const limiterFor = vi.fn(() => ({ take }) as never);
    await callProvider(ctx({ mode: "live", fetch: fetchSpy, limiterFor }), request());
    expect(limiterFor).toHaveBeenCalledWith("bouncer");
    expect(take).toHaveBeenCalledTimes(1);
  });
});
