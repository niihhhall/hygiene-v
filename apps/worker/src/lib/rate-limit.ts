import { systemClock, type Clock } from "./utils";

export interface TokenBucketOptions {
  /** Sustained requests per second. */
  ratePerSecond: number;
  /** Maximum burst size. Defaults to max(1, ratePerSecond). */
  burst?: number;
  clock?: Clock;
}

/**
 * Token bucket limiter. Scope is one Worker isolate / one process — cross-run limits come
 * from Inngest concurrency/throttle settings (spec §5.3). Calls queue in FIFO order.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private queue: Promise<void> = Promise.resolve();
  private readonly rate: number;
  private readonly capacity: number;
  private readonly clock: Clock;

  constructor({ ratePerSecond, burst, clock = systemClock }: TokenBucketOptions) {
    if (!(ratePerSecond > 0)) throw new RangeError("ratePerSecond must be > 0");
    this.rate = ratePerSecond;
    this.capacity = burst ?? Math.max(1, ratePerSecond);
    if (!(this.capacity >= 1)) throw new RangeError("burst must be >= 1");
    this.clock = clock;
    this.tokens = this.capacity;
    this.lastRefill = clock.now();
  }

  /** Resolves when a token is available and consumes it. */
  take(): Promise<void> {
    const next = this.queue.then(() => this.acquire());
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async acquire(): Promise<void> {
    for (;;) {
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const waitMs = Math.ceil(((1 - this.tokens) / this.rate) * 1000);
      await this.clock.sleep(waitMs);
    }
  }

  private refill(): void {
    const now = this.clock.now();
    const elapsed = Math.max(0, now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.rate);
    this.lastRefill = now;
  }
}
