/**
 * Sentry error tracking (MARKEYE-94). Every event and breadcrumb passes through the same
 * scrubbing as the logger before it leaves the Worker: secrets redacted, email local parts
 * masked, provider payloads and CSV text omitted. Lead data never reaches Sentry.
 *
 * Off when SENTRY_DSN is empty and always off in `test` mode. `reportError` is a no-op when
 * Sentry is not initialised, so callers never need to check.
 */
import { captureException, type CloudflareOptions } from "@sentry/cloudflare";
import { scrubForTelemetry } from "./logger";
import type { AppEnv } from "./env";

export type SentryTags = Record<string, string | number | boolean | null | undefined>;

/** Scrubs a Sentry event in place of the original. Exported for tests. */
export function scrubEvent<T>(event: T): T {
  return scrubForTelemetry(event) as T;
}

/** Options for `withSentry`, or undefined (Sentry disabled). */
export function sentryOptions(env: AppEnv): CloudflareOptions | undefined {
  if (!env.SENTRY_DSN || env.RUN_MODE === "test") return undefined;
  return {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.RUN_MODE,
    // IPs, cookies and request bodies stay off: the SDK only adds them when sendDefaultPii is
    // true, and the Cloudflare SDK's strict option type does not let it be set here.
    // Errors only; no performance tracing.
    tracesSampleRate: 0,
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubEvent(breadcrumb),
  };
}

/** Reports a handled error with searchable tags. Values are scrubbed like everything else. */
export function reportError(error: unknown, tags: SentryTags = {}): void {
  const clean = Object.fromEntries(
    Object.entries(tags).filter(
      (e): e is [string, string | number | boolean] => e[1] !== null && e[1] !== undefined,
    ),
  );
  captureException(error, { tags: clean });
}
