/**
 * Counts the outside calls each step makes (MARKEYE-154). On the Workers free plan one request
 * may make 50; with checkpointing off, every Inngest step is its own request. In the Worker
 * every repository method is a Neon HTTP query and every provider call is a fetch, so tests
 * count both and fail when one step goes over the budget.
 */
import type { Repository } from "../../src/db/repository";
import type { FixtureResponder } from "../../src/services/provider-client";

/** Free plan limit is 50; the rest is headroom for live retries and Sentry. */
export const STEP_CALL_BUDGET = 40;

export interface CallMeter {
  count: number;
}

/** Wraps a repository so every method call counts as one query. */
export function meteredRepo<R extends Repository>(repo: R, meter: CallMeter): R {
  return new Proxy(repo, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        meter.count++;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/** Wraps fixtures so every provider answer counts as one fetch. */
export function meteredFixtures(inner: FixtureResponder, meter: CallMeter): FixtureResponder {
  return {
    respond(provider, endpoint, payload) {
      meter.count++;
      return inner.respond(provider, endpoint, payload);
    },
  };
}

/** Inline steps that record the calls made inside each step. */
export function meteredSteps(meter: CallMeter, onSleep?: (at: string) => void) {
  const perStep = new Map<string, number>();
  return {
    perStep,
    run: async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
      const before = meter.count;
      const out = await fn();
      perStep.set(id, meter.count - before);
      return out;
    },
    sleepUntil: (_id: string, at: string) => {
      onSleep?.(at);
      return Promise.resolve();
    },
  };
}

/** The steps over budget, as `id=calls`, for a readable failure. */
export function overBudget(perStep: Map<string, number>, budget = STEP_CALL_BUDGET): string[] {
  return [...perStep.entries()]
    .filter(([, n]) => n > budget)
    .map(([id, n]) => `${id}=${String(n)}`);
}
