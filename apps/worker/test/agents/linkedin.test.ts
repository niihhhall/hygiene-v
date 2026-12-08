import { describe, expect, it, vi } from "vitest";
import { classifyLinkedIn, clip, extractProfile } from "../../src/agents/linkedin.agent";
import { MemoryRepository } from "../../src/db/memory-repository";
import { noopLogger } from "../../src/lib/logger";
import {
  lookupLinkedInProfile,
  type BrightDataLookup,
} from "../../src/services/brightdata.service";
import type { CallContext } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";

const URL_ = "https://www.linkedin.com/in/janedoe";
const cfg = {
  apiToken: "test-only-fake-credential-123",
  datasetId: "gd_test",
  maxPolls: 3,
  pollIntervalMs: 1000,
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const liveCtx = (f: typeof fetch, clock = new FakeClock()): CallContext => ({
  repo: new MemoryRepository(),
  logger: noopLogger,
  mode: "live",
  fetch: f,
  clock,
  retry: { maxAttempts: 2, random: () => 0 },
});

const PROFILE = {
  id: "janedoe",
  linkedin_id: "janedoe",
  name: "Jane Doe",
  position: "Fractional CFO at Acme",
  city: "Austin, Texas, United States",
  url: URL_,
  about: "I help founders with month-end close and client reporting.",
  current_company: { name: "Acme CFO Partners" },
  activity: [{ title: "Hiring a staff accountant" }],
};

describe("lookupLinkedInProfile", () => {
  it("posts the URL to the synchronous scrape endpoint with bearer auth", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, [PROFILE])));
    const out = await lookupLinkedInProfile(URL_, cfg, liveCtx(f));
    expect(out).toMatchObject({ kind: "records", fromCache: false });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe(
      "https://api.brightdata.com/datasets/v3/scrape?dataset_id=gd_test&format=json&include_errors=true&notify=false",
    );
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ input: [{ url: URL_ }] }));
    expect((init?.headers as Record<string, string>)["authorization"]).toBe(
      `Bearer ${cfg.apiToken}`,
    );
  });

  it("polls progress after a 202 and downloads the snapshot when ready", async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() =>
        Promise.resolve(json(202, { snapshot_id: "sd_1", message: "still in progress" })),
      )
      .mockImplementationOnce(() => Promise.resolve(json(200, { status: "running" })))
      .mockImplementationOnce(() => Promise.resolve(json(200, { status: "ready" })))
      .mockImplementationOnce(() => Promise.resolve(json(200, [PROFILE])));
    const clock = new FakeClock();
    const out = await lookupLinkedInProfile(URL_, cfg, liveCtx(f, clock));
    expect(out).toMatchObject({ kind: "records", snapshotId: "sd_1" });
    expect(f.mock.calls.map((c) => c[0] as string)).toEqual([
      expect.stringContaining("/scrape?"),
      "https://api.brightdata.com/datasets/v3/progress/sd_1",
      "https://api.brightdata.com/datasets/v3/progress/sd_1",
      "https://api.brightdata.com/datasets/v3/snapshot/sd_1?format=json",
    ]);
    expect(clock.sleeps).toEqual([1000, 1000]);
  });

  it("waits past the ~60 s synchronous window instead of timing out", async () => {
    // setImmediate stays real so the test can yield to work that fake timers do not drive
    // (e.g. Web Crypto hashing before fetch); on a slow CI runner it can take many ticks.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    const realTick = () =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    try {
      // Like real fetch: answers after 75 s unless the client aborts first.
      const f = vi.fn<typeof fetch>(
        (_url, init) =>
          new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve(json(200, [PROFILE]));
            }, 75_000);
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
      );
      let result: BrightDataLookup | undefined;
      void lookupLinkedInProfile(URL_, cfg, liveCtx(f)).then((r) => {
        result = r;
      });
      // Fake time only moves once fetch() is in flight, so a slow setup cannot eat the
      // 120 s budget. The step cap keeps a real hang from looping forever.
      let advanced = 0;
      for (let step = 0; step < 100_000 && !result && advanced < 120; step++) {
        await realTick();
        if (f.mock.calls.length > 0) {
          await vi.advanceTimersByTimeAsync(1000);
          advanced++;
        }
      }
      expect(result).toMatchObject({ kind: "records" });
      expect(f).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops polling at the deadline even when progress calls are slow", async () => {
    const clock = new FakeClock();
    const f = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => Promise.resolve(json(202, { snapshot_id: "sd_3" })))
      .mockImplementation(() => {
        clock.advance(2500); // each progress call takes 2.5 s
        return Promise.resolve(json(200, { status: "running" }));
      });
    // Budget: 3 polls × 1 s = 3 s. After the first slow call there is no room for another.
    expect(await lookupLinkedInProfile(URL_, cfg, liveCtx(f, clock))).toMatchObject({
      kind: "pending",
      snapshotId: "sd_3",
    });
    expect(f).toHaveBeenCalledTimes(2);
    expect(clock.now()).toBeLessThanOrEqual(3000 + 2500);
  });

  it("gives up as pending after maxPolls", async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => Promise.resolve(json(202, { snapshot_id: "sd_2" })))
      .mockImplementation(() => Promise.resolve(json(200, { status: "running" })));
    expect(await lookupLinkedInProfile(URL_, cfg, liveCtx(f))).toMatchObject({
      kind: "pending",
      snapshotId: "sd_2",
    });
  });

  it("caches a successful lookup but never a 202", async () => {
    const repo = new MemoryRepository();
    const ok = vi.fn<typeof fetch>(() => Promise.resolve(json(200, [PROFILE])));
    await lookupLinkedInProfile(URL_, cfg, { ...liveCtx(ok), repo });
    const again = await lookupLinkedInProfile(URL_, cfg, { ...liveCtx(ok), repo });
    expect(ok).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ kind: "records", fromCache: true });
  });

  it.each([
    [401, false],
    [404, false],
    [429, true],
    [503, true],
  ])("reports HTTP %i as failed (retryable=%s)", async (status, retryable) => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(status, { error: "x" })));
    expect(await lookupLinkedInProfile(URL_, cfg, liveCtx(f))).toMatchObject({
      kind: "failed",
      status,
      retryable,
    });
  });
});

describe("classifyLinkedIn", () => {
  const records = (...r: unknown[]): BrightDataLookup => ({
    kind: "records",
    records: r as never,
    snapshotId: null,
    raw: r,
    fromCache: false,
  });

  it("marks a returned profile live and extracts fields and signals", () => {
    const out = classifyLinkedIn(records(PROFILE));
    expect(out.status).toBe("linkedin_live");
    expect(out.profile).toEqual({
      fullName: "Jane Doe",
      currentTitle: "Fractional CFO at Acme",
      currentCompany: "Acme CFO Partners",
      location: "Austin, Texas, United States",
      profileUrl: URL_,
      publicIdentifier: "janedoe",
      intentSignals: [
        { type: "about", text: PROFILE.about },
        { type: "activity", text: "Hiring a staff accountant" },
      ],
    });
  });

  it("marks not_found only for an explicit not-found code", () => {
    expect(
      classifyLinkedIn(
        records({ error: "Page does not exist", error_code: "dead_page", input_url: URL_ }),
      ).status,
    ).toBe("linkedin_not_found");
  });

  it("treats a hidden or private profile as unknown, because it exists (MARKEYE-74)", () => {
    // The exact live answer, seen 15 times.
    expect(
      classifyLinkedIn(
        records({
          error: "The profile is hidden or private.",
          error_code: "dead_page",
          input_url: URL_,
        }),
      ),
    ).toMatchObject({ status: "linkedin_unknown", reason: "profile is hidden or private" });
  });

  it.each([
    [{ error: "Blocked by login wall", error_code: "login_required" }, "blocked or rate limited"],
    [{ error: "HTTP 999 from linkedin" }, "blocked or rate limited"],
    [{ error: "Something odd", error_code: "crawl_failed" }, "bright data error: crawl_failed"],
    [{ warning: "Profile might not exist" }, "record has no profile identity"],
  ])("never guesses not_found from free text: %j → unknown", (record, reason) => {
    expect(classifyLinkedIn(records(record))).toMatchObject({ status: "linkedin_unknown", reason });
  });

  it("treats empty results, pending snapshots and provider outages as unknown", () => {
    expect(classifyLinkedIn(records()).status).toBe("linkedin_unknown");
    expect(classifyLinkedIn({ kind: "pending", snapshotId: "sd", raw: null }).status).toBe(
      "linkedin_unknown",
    );
    expect(
      classifyLinkedIn({ kind: "failed", status: 429, retryable: true, message: "", raw: null })
        .status,
    ).toBe("linkedin_unknown");
    expect(
      classifyLinkedIn({
        kind: "failed",
        status: null,
        retryable: true,
        message: "timeout",
        raw: null,
      }).status,
    ).toBe("linkedin_unknown");
  });

  it.each([400, 401, 403, 404])("treats HTTP %i as our error, not the lead's", (status) => {
    expect(
      classifyLinkedIn({ kind: "failed", status, retryable: false, message: "", raw: null }).status,
    ).toBe("linkedin_error");
  });

  it("falls back to experience for title and company", () => {
    const p = extractProfile({ name: "A", experience: [{ title: "Owner", company: "Books LLC" }] });
    expect(p).toMatchObject({ currentTitle: "Owner", currentCompany: "Books LLC" });
  });
});

describe("clip", () => {
  it("never leaves half an emoji, which Postgres rejects in JSON", () => {
    const text = `${"a".repeat(499)}😀 after`;
    const out = clip(text) ?? "";
    expect(out).toBe("a".repeat(499));
    expect(clip("ok \uD83D broken")).toBe("ok  broken");
    expect(clip(null)).toBeNull();
  });
});
