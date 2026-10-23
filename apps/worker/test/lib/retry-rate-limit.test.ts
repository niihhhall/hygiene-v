import { describe, expect, it } from "vitest";
import { HttpError, TimeoutError, isRetryableError, parseRetryAfter } from "../../src/lib/errors";
import { TokenBucket } from "../../src/lib/rate-limit";
import { backoffDelay, withRetry } from "../../src/lib/retry";
import { FakeClock } from "../helpers/fake-clock";

const half = () => 0.5;

describe("withRetry", () => {
  it.each([429, 500, 502, 503, 504])(
    "retries HTTP %i up to maxAttempts then rethrows",
    async (status) => {
      const clock = new FakeClock();
      let calls = 0;
      await expect(
        withRetry(
          () => {
            calls++;
            return Promise.reject(new HttpError(status, "x"));
          },
          { clock, random: half, maxAttempts: 4 },
        ),
      ).rejects.toMatchObject({ status });
      expect(calls).toBe(4);
      expect(clock.sleeps).toEqual([500, 1000, 2000]);
    },
  );

  it.each([400, 401, 403, 404, 422])("does not retry HTTP %i", async (status) => {
    let calls = 0;
    await expect(
      withRetry(
        () => {
          calls++;
          return Promise.reject(new HttpError(status, "x"));
        },
        { clock: new FakeClock() },
      ),
    ).rejects.toBeInstanceOf(HttpError);
    expect(calls).toBe(1);
  });

  it("retries timeouts and network errors, returning the eventual result", async () => {
    const errors: Error[] = [new TimeoutError(10), new TypeError("fetch failed")];
    const result = await withRetry(
      () => {
        const e = errors.shift();
        return e ? Promise.reject(e) : Promise.resolve("ok");
      },
      { clock: new FakeClock(), random: half },
    );
    expect(result).toBe("ok");
  });

  it("caps delays at maxDelayMs", async () => {
    const clock = new FakeClock();
    await expect(
      withRetry(() => Promise.reject(new HttpError(503, "x")), {
        clock,
        random: () => 0.999,
        maxAttempts: 8,
        baseDelayMs: 1000,
        maxDelayMs: 5000,
      }),
    ).rejects.toBeInstanceOf(HttpError);
    expect(Math.max(...clock.sleeps)).toBeLessThanOrEqual(5000);
  });

  it("reports each retry", async () => {
    const seen: number[] = [];
    await withRetry(
      (attempt) => (attempt < 3 ? Promise.reject(new HttpError(500, "x")) : Promise.resolve(1)),
      { clock: new FakeClock(), random: half, onRetry: ({ attempt }) => seen.push(attempt) },
    );
    expect(seen).toEqual([1, 2]);
  });
});

describe("backoffDelay", () => {
  it("honors Retry-After above the jittered delay, within the cap", () => {
    const opts = { baseDelayMs: 1000, factor: 2, maxDelayMs: 30_000, random: () => 0 };
    expect(backoffDelay(1, { ...opts, error: new HttpError(429, "x", 7000) })).toBe(7000);
    expect(backoffDelay(1, { ...opts, error: new HttpError(429, "x", 999_999) })).toBe(30_000);
  });
});

describe("error helpers", () => {
  it("classifies retryable errors", () => {
    expect(isRetryableError(new HttpError(429, ""))).toBe(true);
    expect(isRetryableError(new HttpError(404, ""))).toBe(false);
    expect(isRetryableError(new Error("boom"))).toBe(false);
  });

  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfter("3", 0)).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(parseRetryAfter("soon", 0)).toBeNull();
    expect(parseRetryAfter(null, 0)).toBeNull();
  });
});

describe("TokenBucket", () => {
  it("allows a burst, then spaces calls at the sustained rate", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ ratePerSecond: 2, burst: 2, clock });
    const times: number[] = [];
    for (let i = 0; i < 6; i++) {
      await bucket.take();
      times.push(clock.now());
    }
    expect(times).toEqual([0, 0, 500, 1000, 1500, 2000]);
  });

  it("serves concurrent callers in order without exceeding the rate", async () => {
    const clock = new FakeClock();
    const bucket = new TokenBucket({ ratePerSecond: 1, clock });
    const order: number[] = [];
    await Promise.all(
      [0, 1, 2].map(async (i) => {
        await bucket.take();
        order.push(i);
      }),
    );
    expect(order).toEqual([0, 1, 2]);
    expect(clock.now()).toBe(2000);
  });

  it("rejects invalid configuration", () => {
    expect(() => new TokenBucket({ ratePerSecond: 0 })).toThrow(RangeError);
  });
});
