import { isRetryableError, HttpError } from "./errors";
import { systemClock, type Clock } from "./utils";

export interface RetryOptions {
  /** Total attempts including the first. Default 4. */
  maxAttempts?: number;
  baseDelayMs?: number;
  factor?: number;
  maxDelayMs?: number;
  clock?: Clock;
  /** Returns a number in [0, 1). Injected for deterministic tests. */
  random?: () => number;
  isRetryable?: (err: unknown) => boolean;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

/**
 * Runs `fn`, retrying retryable failures (429/5xx/timeouts/network) with exponential
 * backoff and full jitter. A provider's `Retry-After` is honored, capped at `maxDelayMs`.
 * Non-retryable errors and the final failure are rethrown unchanged.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = 4,
    baseDelayMs = 1000,
    factor = 2,
    maxDelayMs = 30_000,
    clock = systemClock,
    random = Math.random,
    isRetryable = isRetryableError,
    onRetry,
  } = options;
  if (maxAttempts < 1) throw new RangeError("maxAttempts must be >= 1");

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryable(error)) throw error;
      const delayMs = backoffDelay(attempt, { baseDelayMs, factor, maxDelayMs, random, error });
      onRetry?.({ attempt, delayMs, error });
      await clock.sleep(delayMs);
    }
  }
}

export function backoffDelay(
  attempt: number,
  opts: {
    baseDelayMs: number;
    factor: number;
    maxDelayMs: number;
    random: () => number;
    error?: unknown;
  },
): number {
  const ceiling = Math.min(opts.maxDelayMs, opts.baseDelayMs * opts.factor ** (attempt - 1));
  const jittered = Math.floor(opts.random() * ceiling);
  const retryAfter = opts.error instanceof HttpError ? opts.error.retryAfterMs : null;
  return retryAfter === null ? jittered : Math.min(opts.maxDelayMs, Math.max(jittered, retryAfter));
}
