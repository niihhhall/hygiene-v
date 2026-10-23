import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { noopLogger } from "../../src/lib/logger";
import {
  bouncerSpec,
  createVerifier,
  emailableSpec,
  kickboxSpec,
  zerobounceSpec,
  type VerifierSpec,
} from "../../src/services/email-verifiers.service";
import type { CallContext } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";

const KEY = "test-only-fake-credential-123";

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function liveCtx(fetchImpl: typeof fetch, repo = new MemoryRepository()): CallContext {
  return {
    repo,
    logger: noopLogger,
    mode: "live",
    fetch: fetchImpl,
    clock: new FakeClock(),
    retry: { maxAttempts: 2, random: () => 0 },
  };
}

describe("native response mapping (from provider docs)", () => {
  const cases: [VerifierSpec, unknown, string][] = [
    [bouncerSpec, { status: "deliverable", domain: { acceptAll: "no" } }, "safe"],
    [bouncerSpec, { status: "deliverable", domain: { acceptAll: "yes" } }, "catch_all"],
    [bouncerSpec, { status: "risky", domain: { acceptAll: "yes" } }, "catch_all"],
    [bouncerSpec, { status: "risky", domain: { acceptAll: "no" } }, "risky"],
    [bouncerSpec, { status: "undeliverable" }, "invalid"],
    [bouncerSpec, { status: "unknown" }, "unknown"],
    [emailableSpec, { state: "deliverable", accept_all: false }, "safe"],
    [emailableSpec, { state: "deliverable", accept_all: true }, "catch_all"],
    [emailableSpec, { state: "risky", accept_all: null }, "risky"],
    [emailableSpec, { state: "undeliverable" }, "invalid"],
    [emailableSpec, { state: "unknown" }, "unknown"],
    [kickboxSpec, { success: true, result: "deliverable", accept_all: false }, "safe"],
    [kickboxSpec, { success: true, result: "deliverable", accept_all: true }, "catch_all"],
    [kickboxSpec, { success: true, result: "undeliverable" }, "invalid"],
    [kickboxSpec, { success: true, result: "risky" }, "risky"],
    [kickboxSpec, { success: true, result: "unknown" }, "unknown"],
    [zerobounceSpec, { status: "valid" }, "safe"],
    [zerobounceSpec, { status: "catch-all" }, "catch_all"],
    [zerobounceSpec, { status: "invalid" }, "invalid"],
    [zerobounceSpec, { status: "unknown" }, "unknown"],
    [zerobounceSpec, { status: "spamtrap" }, "risky"],
    [zerobounceSpec, { status: "abuse" }, "risky"],
    [zerobounceSpec, { status: "do_not_mail" }, "risky"],
  ];

  it.each(cases)("%s maps %j → %s", (spec, body, expected) => {
    expect(spec.map(body)).toEqual({ kind: "verdict", status: expected });
  });

  it("treats Emailable's 249 'try again' body as unavailable (timeout) and free", () => {
    const body = {
      message: "Your request is taking longer than normal. Please send your request again.",
    };
    expect(emailableSpec.map(body)).toMatchObject({ kind: "unavailable", reason: "timeout" });
    expect(emailableSpec.credits(body)).toBe(0);
  });

  it("reads ZeroBounce's 200-with-error body as out of credits or auth", () => {
    expect(
      zerobounceSpec.map({ error: "Invalid API Key or your account ran out of credits" }),
    ).toMatchObject({ kind: "unavailable", reason: "out_of_credits" });
    expect(zerobounceSpec.map({ error: "Invalid API Key" })).toMatchObject({
      kind: "unavailable",
      reason: "auth",
    });
  });

  it("does not count ZeroBounce unknowns as credits (documented)", () => {
    expect(zerobounceSpec.credits({ status: "unknown" })).toBe(0);
    expect(zerobounceSpec.credits({ status: "valid" })).toBe(1);
  });

  it("reads Kickbox success=false balance errors as out of credits", () => {
    expect(kickboxSpec.map({ success: false, message: "Insufficient balance" })).toMatchObject({
      kind: "unavailable",
      reason: "out_of_credits",
    });
  });

  it("treats unrecognised payloads as provider errors, never as a verdict", () => {
    for (const spec of [bouncerSpec, emailableSpec, kickboxSpec, zerobounceSpec]) {
      expect(spec.map({ surprise: true }).kind).toBe("unavailable");
    }
  });
});

describe("request building", () => {
  it.each([
    [bouncerSpec, "https://api.usebouncer.com/v1.1/email/verify?email=jane%40acme.com&timeout=30"],
    [
      emailableSpec,
      `https://api.emailable.com/v1/verify?email=jane%40acme.com&accept_all=true&timeout=10&api_key=${KEY}`,
    ],
    [
      kickboxSpec,
      `https://api.kickbox.com/v2/verify?email=jane%40acme.com&timeout=30000&apikey=${KEY}`,
    ],
    [
      zerobounceSpec,
      `https://api.zerobounce.net/v2/validate?api_key=${KEY}&email=jane%40acme.com&ip_address=`,
    ],
  ])("%s builds the documented URL", (spec, url) => {
    expect(spec.url("jane@acme.com", KEY)).toBe(url);
  });

  it("sends Bouncer's key as an x-api-key header, not in the URL", () => {
    expect(bouncerSpec.headers?.(KEY)).toEqual({ "x-api-key": KEY });
    expect(bouncerSpec.url("a@b.co", KEY)).not.toContain(KEY);
  });
});

describe("createVerifier", () => {
  it("returns a verdict with credits for a fresh live result", async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockImplementation(() =>
        Promise.resolve(json(200, { status: "deliverable", domain: { acceptAll: "no" } })),
      );
    const out = await createVerifier(bouncerSpec, KEY).verify(" Jane@Acme.com ", liveCtx(f));
    expect(out).toMatchObject({
      kind: "verdict",
      provider: "bouncer",
      status: "safe",
      creditsUsed: 1,
    });
    expect(f.mock.calls[0]?.[0]).toContain("jane%40acme.com");
  });

  it("serves a repeated address from cache with zero credits", async () => {
    const repo = new MemoryRepository();
    const f = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(json(200, { status: "valid" })));
    const v = createVerifier(zerobounceSpec, KEY);
    await v.verify("jane@acme.com", liveCtx(f, repo));
    const second = await v.verify("jane@acme.com", liveCtx(f, repo));
    expect(f).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ kind: "verdict", status: "safe", creditsUsed: 0 });
  });

  it("does not cache unknown results, so they are re-asked later", async () => {
    const repo = new MemoryRepository();
    const f = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(json(200, { status: "unknown" })));
    const v = createVerifier(bouncerSpec, KEY);
    await v.verify("jane@acme.com", liveCtx(f, repo));
    await v.verify("jane@acme.com", liveCtx(f, repo));
    expect(f).toHaveBeenCalledTimes(2);
  });

  it.each([
    [401, "auth"],
    [403, "auth"],
    [402, "out_of_credits"],
    [429, "rate_limited"],
    [503, "server_error"],
  ])("maps HTTP %i to unavailable(%s)", async (status, reason) => {
    const f = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(json(status, { message: "x" })));
    const out = await createVerifier(emailableSpec, KEY).verify("jane@acme.com", liveCtx(f));
    expect(out).toMatchObject({ kind: "unavailable", provider: "emailable", reason });
  });

  it("maps Kickbox 403 'balance' errors to out_of_credits", async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockImplementation(() =>
        Promise.resolve(json(403, { success: false, message: "Insufficient balance" })),
      );
    expect(await createVerifier(kickboxSpec, KEY).verify("a@b.co", liveCtx(f))).toMatchObject({
      reason: "out_of_credits",
    });
  });

  it("maps network failures to unavailable(server_error)", async () => {
    const f = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed"));
    expect(await createVerifier(kickboxSpec, KEY).verify("a@b.co", liveCtx(f))).toMatchObject({
      kind: "unavailable",
      reason: "server_error",
    });
  });

  it("works in dry_run through fixtures without fetch", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const ctx: CallContext = {
      repo: new MemoryRepository(),
      logger: noopLogger,
      mode: "dry_run",
      fetch: fetchSpy,
      fixtures: { respond: () => ({ status: 200, body: { state: "undeliverable" } }) },
    };
    expect(await createVerifier(emailableSpec, KEY).verify("a@b.co", ctx)).toMatchObject({
      kind: "verdict",
      status: "invalid",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
