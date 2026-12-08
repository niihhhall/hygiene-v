/**
 * Bright Data SERP adapter: Google search results as JSON (MARKEYE-102).
 *
 * POST https://api.brightdata.com/request with {zone, url, format:"raw"} and a Google URL
 * that carries `brd_json=1`, so the answer is parsed JSON with `organic[]` results
 * ({link, title, description}). Checked live on 2026-10-27 with the owner's SERP zone.
 *
 * In live tests some answers were an empty body with HTTP 200, and some were the plain-text
 * message "This query recently failed and cannot be attempted at this time" (HTTP 200).
 * Neither is cached; the search is tried again, up to `maxAttempts`, and a rejected query
 * waits `REJECTED_QUERY_DELAY_MS` first.
 *
 * Confirmed live (MARKEYE-74, 125 searches): a result is {general, input, organic: [{link,
 * title, description, source, rank}], images, navigation, pagination}; a query with no results
 * comes back without `organic` (5 times). Errors were the empty body, the plain-text rejection
 * above and timeouts. Parsing stays lenient and the raw body is stored in provider_responses.
 */
import { z } from "zod";
import type { SearchResult } from "../agents/founder-search.agent";
import { HttpError, TimeoutError } from "../lib/errors";
import { systemClock } from "../lib/utils";
import { callProvider, type CallContext } from "./provider-client";

const ENDPOINT = "https://api.brightdata.com/request";
export const SERP_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SERP_TIMEOUT_MS = 60_000;
export const DEFAULT_SERP_ATTEMPTS = 4;
export const DEFAULT_SERP_RETRY_DELAY_MS = 3_000;
/**
 * Bright Data blocks a query string for 15 s after it failed once ("failed_query_rejected",
 * docs: SERP API error catalog, checked 2026-10-27). Not billed. Retry after this wait.
 */
export const REJECTED_QUERY_DELAY_MS = 16_000;

export interface SerpConfig {
  apiToken: string;
  /** Name of the SERP API zone in the Bright Data account. */
  zone: string;
  /** Results per query (Google `num`). */
  num?: number;
  /** Tries per query when the body is empty or cut off. */
  maxAttempts?: number;
  retryDelayMs?: number;
  rejectedQueryDelayMs?: number;
}

const OrganicSchema = z
  .object({
    link: z.string(),
    title: z.string().nullish(),
    description: z.string().nullish(),
    source: z.string().nullish(),
  })
  .loose();

const SerpBodySchema = z.object({ organic: z.array(z.unknown()).nullish() }).loose();

export type SerpSearch =
  | { kind: "results"; results: SearchResult[]; fromCache: boolean; attempts: number }
  | { kind: "failed"; reason: string; attempts: number };

export function googleSearchUrl(query: string, num = 10): string {
  const params = new URLSearchParams({
    q: query,
    num: String(num),
    gl: "us",
    hl: "en",
    brd_json: "1",
  });
  return `https://www.google.com/search?${params.toString()}`;
}

/** Results from a parsed body, or null when the body is empty, cut off or not JSON. */
export function parseSerpBody(body: unknown): SearchResult[] | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  if ("unparsed" in body || "text" in body) return null;
  const parsed = SerpBodySchema.safeParse(body);
  if (!parsed.success) return null;
  return (parsed.data.organic ?? []).flatMap((r) => {
    const o = OrganicSchema.safeParse(r);
    return o.success
      ? [
          {
            link: o.data.link,
            title: o.data.title ?? null,
            description: o.data.description ?? null,
            source: o.data.source ?? null,
          },
        ]
      : [];
  });
}

/** True for Bright Data's "query recently failed / cannot be attempted" plain-text answer. */
export function isRejectedQuery(body: unknown): boolean {
  if (body === null || typeof body !== "object" || !("text" in body)) return false;
  const text = body.text;
  return typeof text === "string" && /cannot be attempted at this time/i.test(text);
}

export async function googleSearch(
  query: string,
  cfg: SerpConfig,
  ctx: CallContext,
): Promise<SerpSearch> {
  const clock = ctx.clock ?? systemClock;
  const maxAttempts = Math.max(1, cfg.maxAttempts ?? DEFAULT_SERP_ATTEMPTS);
  const num = cfg.num ?? 10;
  let reason = "no attempt";
  let rejected = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      const backoff = (cfg.retryDelayMs ?? DEFAULT_SERP_RETRY_DELAY_MS) * (attempt - 1);
      await clock.sleep(
        rejected ? Math.max(backoff, cfg.rejectedQueryDelayMs ?? REJECTED_QUERY_DELAY_MS) : backoff,
      );
    }
    try {
      const res = await callProvider(ctx, {
        provider: "brightdata_serp",
        endpoint: "/request",
        method: "POST",
        url: ENDPOINT,
        headers: { authorization: `Bearer ${cfg.apiToken}` },
        body: { zone: cfg.zone, url: googleSearchUrl(query, num), format: "raw" },
        payload: { zone: cfg.zone, query, num },
        cacheTtlMs: SERP_CACHE_TTL_MS,
        timeoutMs: SERP_TIMEOUT_MS,
        isCacheable: (b) => parseSerpBody(b) !== null,
        creditsFor: (b) => (parseSerpBody(b) !== null ? 1 : 0),
      });
      const results = parseSerpBody(res.body);
      if (results) return { kind: "results", results, fromCache: res.fromCache, attempts: attempt };
      rejected = isRejectedQuery(res.body);
      reason = rejected ? "query rejected for now by Bright Data" : "empty or cut-off response";
    } catch (error) {
      if (error instanceof HttpError) {
        // callProvider already retried 429 and 5xx; other statuses (auth, bad zone) are final.
        return { kind: "failed", reason: `HTTP ${error.status}`, attempts: attempt };
      }
      if (error instanceof TimeoutError || error instanceof TypeError) {
        rejected = false;
        reason = error.message;
        continue;
      }
      throw error;
    }
  }
  return { kind: "failed", reason, attempts: maxAttempts };
}
