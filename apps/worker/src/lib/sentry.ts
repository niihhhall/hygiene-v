/**
 * Sentry error tracking (MARKEYE-94). Every event and breadcrumb passes through the same
 * scrubbing as the logger before it leaves the Worker: secrets redacted, email local parts
 * masked, provider payloads and CSV text omitted. Lead data never reaches Sentry.
 *
 * Off when SENTRY_DSN is empty, when the environment does not parse, and always in `test`
 * mode. `reportError` is a no-op when Sentry is not initialised, so callers never need to
 * check.
 */
import { captureException, captureMessage, type CloudflareOptions } from "@sentry/cloudflare";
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

/**
 * Drizzle errors read "Failed query: <sql>\nparams: <values>". The values can be a whole
 * CSV upload or a lead's fields, which key-based scrubbing cannot see inside a message.
 * Keep the SQL (useful, no data), drop everything from `params:` on.
 */
const QUERY_PARAMS = /(^|\n)\s*params:[\s\S]*$/;
export const PARAMS_OMITTED = "\nparams: [omitted]";

export function stripQueryParams(text: string): string {
  return text.replace(QUERY_PARAMS, PARAMS_OMITTED);
}

function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, mapStrings(v, fn)]),
    );
  return value;
}

/**
 * Scrubs a Sentry event or breadcrumb (returns a copy): logger redaction, then query
 * parameters removed from every string, including linked error causes, which Sentry stores
 * as extra entries in `exception.values`. Exported for tests.
 */
export function scrubEvent<T>(event: T): T {
  return mapStrings(scrubForTelemetry(event), stripQueryParams) as T;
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

/**
 * Reports a planned stop or a failed step that is not a crash (a LinkedIn limit, HeyReach
 * down, a refused request) as a Sentry warning. Only ids and reasons go in, never lead data.
 */
export function reportWarning(message: string, tags: SentryTags = {}): void {
  captureMessage(message, { level: "warning", tags: cleanTags(tags) });
}

function cleanTags(tags: SentryTags): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(tags).filter(
      (e): e is [string, string | number | boolean] => e[1] !== null && e[1] !== undefined,
    ),
  );
}

/** Reports a handled error with searchable tags. Values are scrubbed like everything else. */
export function reportError(error: unknown, tags: SentryTags = {}): void {
  captureException(error, { tags: cleanTags(tags) });
}
