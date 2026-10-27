/** Shared helpers for the CLI scripts. Node only (not used by the Worker). */
import { neonConfig } from "@neondatabase/serverless";
import { stripQueryParams } from "../../src/lib/sentry";

/**
 * Neon's HTTP driver sends one fetch per query, and long runs stopped on a single dropped
 * request (import 2026-10-26, run-rows 2026-10-27). Retry only that request, and only when no
 * response arrived (a network error), so a retry never re-runs work the database answered.
 */
export function installNeonFetchRetry(attempts = 4): void {
  const base = globalThis.fetch.bind(globalThis);
  neonConfig.fetchFunction = async (...args: Parameters<typeof fetch>) => {
    for (let i = 1; ; i++) {
      try {
        return await base(...args);
      } catch (error) {
        if (!(error instanceof TypeError) || i >= attempts) throw error;
        process.stderr.write(
          `database request failed (attempt ${String(i)}/${String(attempts)}); retrying\n`,
        );
        await new Promise((r) => setTimeout(r, 1000 * i));
      }
    }
  };
}

/** Error text that is safe to print: no query parameters (they hold lead fields). */
export function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const cause =
    error.cause instanceof Error ? ` (cause: ${stripQueryParams(error.cause.message)})` : "";
  return `${stripQueryParams(error.message)}${cause}`;
}
