/**
 * Bright Data LinkedIn adapter (spec §6.2, MARKEYE-48).
 *
 * Uses the Scraper API synchronous endpoint (docs.brightdata.com, "Synchronous requests",
 * checked 2026-10-23): POST /datasets/v3/scrape?dataset_id=…&format=json&include_errors=true
 * with body {"input":[{"url":…}]}. 200 → array of records. 202 → {snapshot_id}: still running,
 * so we poll /datasets/v3/progress/{id} and download /datasets/v3/snapshot/{id}?format=json.
 *
 * Confirmed live (MARKEYE-74, 192 scrapes and 52 downloads, 2026-10-26 to 2026-11-11):
 * - 200: an array of records with id, name, first_name, last_name, position (can be null),
 *   about, current_company {name, link, company_id}, experience, url, input_url.
 * - 200 with [{error: "The profile is hidden or private.", error_code: "dead_page"}].
 * - 202: {message, snapshot_id}; progress answers {status: "running" | "ready", ...}.
 * - 502 with a text body, and client timeouts.
 * A deleted profile was never seen; its code stays an assumption in NOT_FOUND_CODES. Parsing
 * stays lenient and the raw record is always stored.
 */
import { z } from "zod";
import { HttpError, TimeoutError } from "../lib/errors";
import { systemClock } from "../lib/utils";
import { callProvider, type CallContext } from "./provider-client";

const BASE = "https://api.brightdata.com/datasets/v3";
export const LINKEDIN_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * The synchronous scrape holds the request open for about a minute before it answers with
 * records or a 202 + snapshot_id. A 60 s client timeout cut it off just before that answer
 * (first live test, 2026-10-26), so leave a wide margin. A timed-out scrape is retried and
 * every retry can cost a credit, so it must not time out early.
 */
export const SCRAPE_TIMEOUT_MS = 150_000;
/**
 * Polling after a 202: at most 18 polls of 10 s, and no new poll starts once 3 minutes of
 * polling have passed. Then the lookup returns `pending`.
 */
export const DEFAULT_MAX_POLLS = 18;
export const DEFAULT_POLL_INTERVAL_MS = 10_000;

/** Lenient view of one dataset record; unknown fields pass through untouched. */
export const BrightDataProfileRecordSchema = z
  .object({
    id: z.string().nullish(),
    linkedin_id: z.string().nullish(),
    name: z.string().nullish(),
    position: z.string().nullish(),
    about: z.string().nullish(),
    city: z.string().nullish(),
    location: z.string().nullish(),
    country_code: z.string().nullish(),
    url: z.string().nullish(),
    input_url: z.string().nullish(),
    current_company: z.object({ name: z.string().nullish() }).loose().nullish(),
    current_company_name: z.string().nullish(),
    experience: z
      .array(z.object({ title: z.string().nullish(), company: z.string().nullish() }).loose())
      .nullish(),
    activity: z
      .array(z.object({ title: z.string().nullish(), interaction: z.string().nullish() }).loose())
      .nullish(),
    posts: z.array(z.object({ title: z.string().nullish() }).loose()).nullish(),
    // Present on error records when include_errors=true.
    error: z.string().nullish(),
    error_code: z.string().nullish(),
    warning: z.string().nullish(),
    warning_code: z.string().nullish(),
  })
  .loose();
export type BrightDataProfileRecord = z.infer<typeof BrightDataProfileRecordSchema>;

export type BrightDataLookup =
  | {
      kind: "records";
      records: BrightDataProfileRecord[];
      snapshotId: string | null;
      raw: unknown;
      fromCache: boolean;
    }
  | { kind: "pending"; snapshotId: string; raw: unknown }
  | { kind: "failed"; status: number | null; retryable: boolean; message: string; raw: unknown };

export interface BrightDataConfig {
  apiToken: string;
  datasetId: string;
  /** Polls of /progress after a 202 before giving up as `pending`. */
  maxPolls?: number;
  pollIntervalMs?: number;
}

const headers = (token: string) => ({ authorization: `Bearer ${token}` });

function parseRecords(body: unknown): BrightDataProfileRecord[] {
  const list = Array.isArray(body) ? body : body !== null && typeof body === "object" ? [body] : [];
  return list.flatMap((r) => {
    const parsed = BrightDataProfileRecordSchema.safeParse(r);
    return parsed.success ? [parsed.data] : [];
  });
}

function snapshotIdOf(body: unknown): string | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const id = (body as Record<string, unknown>)["snapshot_id"];
  return typeof id === "string" ? id : null;
}

export async function lookupLinkedInProfile(
  profileUrl: string,
  cfg: BrightDataConfig,
  ctx: CallContext,
  options: { force?: boolean } = {},
): Promise<BrightDataLookup> {
  const clock = ctx.clock ?? systemClock;
  try {
    const res = await callProvider(ctx, {
      provider: "brightdata",
      endpoint: "/datasets/v3/scrape",
      method: "POST",
      url: `${BASE}/scrape?dataset_id=${encodeURIComponent(cfg.datasetId)}&format=json&include_errors=true&notify=false`,
      headers: headers(cfg.apiToken),
      body: { input: [{ url: profileUrl }] },
      payload: { datasetId: cfg.datasetId, url: profileUrl },
      cacheTtlMs: LINKEDIN_CACHE_TTL_MS,
      force: options.force ?? false,
      timeoutMs: SCRAPE_TIMEOUT_MS,
      // A 202 "still running" body is not a result and must not be cached.
      isCacheable: (body) => snapshotIdOf(body) === null && parseRecords(body).length > 0,
    });

    const snapshotId = snapshotIdOf(res.body);
    if (res.status !== 202 && snapshotId === null) {
      return {
        kind: "records",
        records: parseRecords(res.body),
        snapshotId: null,
        raw: res.body,
        fromCache: res.fromCache,
      };
    }
    if (!snapshotId)
      return {
        kind: "failed",
        status: res.status,
        retryable: true,
        message: "202 without snapshot_id",
        raw: res.body,
      };

    const maxPolls = cfg.maxPolls ?? DEFAULT_MAX_POLLS;
    const interval = cfg.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    // One deadline for the whole polling phase, so slow or retried progress calls can't
    // stretch it past maxPolls × interval. The initial scrape is not counted.
    const deadline = clock.now() + maxPolls * interval;
    for (let i = 0; i < maxPolls; i++) {
      if (clock.now() + interval > deadline) break;
      await clock.sleep(interval);
      const progress = await callProvider(ctx, {
        provider: "brightdata",
        endpoint: "/datasets/v3/progress",
        method: "GET",
        url: `${BASE}/progress/${encodeURIComponent(snapshotId)}`,
        headers: headers(cfg.apiToken),
        payload: { snapshotId, poll: i },
        cacheTtlMs: 0,
      });
      const status = (progress.body as { status?: unknown } | null)?.status;
      if (status === "failed")
        return {
          kind: "failed",
          status: progress.status,
          retryable: true,
          message: "snapshot failed",
          raw: progress.body,
        };
      if (status !== "ready") continue;
      const download = await callProvider(ctx, {
        provider: "brightdata",
        endpoint: "/datasets/v3/snapshot",
        method: "GET",
        url: `${BASE}/snapshot/${encodeURIComponent(snapshotId)}?format=json`,
        headers: headers(cfg.apiToken),
        payload: { snapshotId },
        cacheTtlMs: LINKEDIN_CACHE_TTL_MS,
      });
      return {
        kind: "records",
        records: parseRecords(download.body),
        snapshotId,
        raw: download.body,
        fromCache: download.fromCache,
      };
    }
    return { kind: "pending", snapshotId, raw: res.body };
  } catch (error) {
    if (error instanceof HttpError) {
      return {
        kind: "failed",
        status: error.status,
        retryable: error.status === 429 || error.status >= 500,
        message: error.message,
        raw: error.body,
      };
    }
    if (error instanceof TimeoutError || error instanceof TypeError) {
      return { kind: "failed", status: null, retryable: true, message: error.message, raw: null };
    }
    throw error;
  }
}
