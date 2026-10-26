/**
 * Sentry error tracking (MARKEYE-94). Every event and breadcrumb passes through the same
 * scrubbing as the logger before it leaves the Worker: secrets redacted, email local parts
 * masked, provider payloads and CSV text omitted. Lead data never reaches Sentry.
 *
 * Off when SENTRY_DSN is empty, when the environment does not parse, and always in `test`
 * mode. `reportError` is a no-op when Sentry is not initialised, so callers never need to
 * check.
 */
import { captureException, type CloudflareOptions } from "@sentry/cloudflare";
import { parseEnv } from "./env";
import { scrubForTelemetry } from "./logger";
import type { AppEnv } from "./env";

export type SentryTags = Record<string, string | number | boolean | null | undefined>;

/**
 * Returned whenever Sentry must stay off. Returning `undefined` is not enough: the SDK then
 * falls back to `env.SENTRY_DSN` and starts WITHOUT our scrubbing hooks.
 */
export const SENTRY_DISABLED = { enabled: false, dsn: "" } as const satisfies CloudflareOptions;

/**
 * Collect nothing about the request on our side: no user info, cookies, headers, query
 * strings or bodies. These carry lead names, emails and tokens, and free text in a body is
 * beyond what scrubbing can recognise.
 */
export const NO_REQUEST_DATA = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
} as const satisfies NonNullable<CloudflareOptions["dataCollection"]>;

/** Scrubs a Sentry event in place of the original. Exported for tests. */
export function scrubEvent<T>(event: T): T {
  return scrubForTelemetry(event) as T;
}

/** Options for `withSentry`. Always a full object, never `undefined` (see SENTRY_DISABLED). */
export function sentryOptions(env: AppEnv): CloudflareOptions {
  if (!env.SENTRY_DSN || env.RUN_MODE === "test") return SENTRY_DISABLED;
  return {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.RUN_MODE,
    dataCollection: NO_REQUEST_DATA,
    // Errors only; no performance tracing.
    tracesSampleRate: 0,
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubEvent(breadcrumb),
  };
}

/** `withSentry` options callback: an invalid environment also keeps Sentry off. */
export function sentryOptionsFromRawEnv(raw: Record<string, unknown>): CloudflareOptions {
  try {
    return sentryOptions(parseEnv(raw));
  } catch {
    return SENTRY_DISABLED;
  }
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
