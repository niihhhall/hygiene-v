/**
 * The single gateway for every external API call (spec §5.3, MARKEYE-43).
 *
 * - Logs every attempt to `provider_responses` (payload without secrets, raw response).
 * - Serves a cached successful response for the same request hash inside `cacheTtlMs`,
 *   so reruns don't repeat paid calls.
 * - In `dry_run` / `test` mode it NEVER calls fetch: a FixtureResponder answers and rows
 *   are stored under `<provider>:dry_run` so they can't be mistaken for real results.
 * - In `live` mode: per-provider rate limit, timeout, retry with backoff on 429/5xx.
 */
import type { RunMode } from "@hygiene/shared";
import type { Repository } from "../db/repository";
import { HttpError, TimeoutError, parseRetryAfter } from "../lib/errors";
import type { Logger } from "../lib/logger";
import type { TokenBucket } from "../lib/rate-limit";
import { withRetry, type RetryOptions } from "../lib/retry";
import { canonicalJson, sha256Hex, systemClock, type Clock } from "../lib/utils";

export interface FixtureResponse {
  status: number;
  body: unknown;
}

/** Deterministic stand-in for providers in dry_run/test mode. */
export interface FixtureResponder {
  respond(
    provider: string,
    endpoint: string,
    payload: unknown,
  ): FixtureResponse | Promise<FixtureResponse>;
}

export interface CallContext {
  repo: Repository;
  logger: Logger;
  mode: RunMode;
  clock?: Clock;
  fetch?: typeof fetch;
  limiterFor?: (provider: string) => TokenBucket | undefined;
  fixtures?: FixtureResponder;
  retry?: Omit<RetryOptions, "clock" | "onRetry">;
  leadId?: string | null;
}

export interface ProviderRequest {
  provider: string;
  /** Logical endpoint, e.g. `/v1/email/verify`. Logged and hashed; must not contain secrets. */
  endpoint: string;
  method: "GET" | "POST" | "PATCH";
  /** Full URL. Never stored — may carry an API key in the query string for some providers. */
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Secret-free description of the request; stored and used as the cache key. */
  payload: unknown;
  /** Reuse a successful response this recent. 0 disables caching. */
  cacheTtlMs: number;
  force?: boolean;
  timeoutMs?: number;
  /** Credits consumed by a successful response (e.g. 1 per verification). Default 0. */
  creditsFor?: (body: unknown, status: number) => number;
  /** Return false for 2xx bodies that must not be cached (e.g. provider-side "try later"). */
  isCacheable?: (body: unknown) => boolean;
}

export interface ProviderResult {
  status: number;
  body: unknown;
  fromCache: boolean;
  requestHash: string;
  responseId: string | null;
}

export const DRY_RUN_SUFFIX = ":dry_run";

/** Name under which responses are stored; dry-run/test traffic is kept apart from live. */
export function storedProviderName(provider: string, mode: RunMode): string {
  return mode === "live" ? provider : `${provider}${DRY_RUN_SUFFIX}`;
}

export async function requestHashFor(
  provider: string,
  endpoint: string,
  payload: unknown,
): Promise<string> {
  return sha256Hex(`${provider}\n${endpoint}\n${canonicalJson(payload)}`);
}

export async function callProvider(
  ctx: CallContext,
  req: ProviderRequest,
): Promise<ProviderResult> {
  const clock = ctx.clock ?? systemClock;
  const provider = storedProviderName(req.provider, ctx.mode);
  const requestHash = await requestHashFor(provider, req.endpoint, req.payload);
  const log = ctx.logger.child({ provider, endpoint: req.endpoint, leadId: ctx.leadId ?? null });

  if (!req.force && req.cacheTtlMs > 0) {
    const cached = await ctx.repo.findCachedResponse(
      requestHash,
      new Date(clock.now() - req.cacheTtlMs),
    );
    if (cached) {
      log.debug("provider cache hit", { requestHash });
      return {
        status: cached.statusCode ?? 200,
        body: cached.responsePayload,
        fromCache: true,
        requestHash,
        responseId: cached.id,
      };
    }
  }

  const attempt = async (): Promise<ProviderResult> => {
    const started = clock.now();
    let response: { status: number; body: unknown; retryAfterMs: number | null };
    try {
      if (ctx.mode === "live") {
        await ctx.limiterFor?.(req.provider)?.take();
        response = await liveFetch(ctx, req, clock);
      } else {
        if (!ctx.fixtures)
          throw new Error(
            `No fixture responder configured for ${ctx.mode} mode; refusing to call ${req.provider}`,
          );
        const fx = await ctx.fixtures.respond(req.provider, req.endpoint, req.payload);
        response = { ...fx, retryAfterMs: null };
      }
    } catch (error) {
      await record(ctx, {
        provider,
        req,
        requestHash,
        status: null,
        body: { error: describe(error) },
        success: false,
        credits: 0,
        durationMs: clock.now() - started,
      });
      throw error;
    }

    const { status, body, retryAfterMs } = response;
    const ok = status >= 200 && status < 300;
    const success = ok && (req.isCacheable?.(body) ?? true);
    const credits = ok ? (req.creditsFor?.(body, status) ?? 0) : 0;
    const row = await record(ctx, {
      provider,
      req,
      requestHash,
      status,
      body,
      success,
      credits,
      durationMs: clock.now() - started,
    });
    if (!ok)
      throw new HttpError(
        status,
        `${req.provider} ${req.endpoint} returned ${status}`,
        retryAfterMs,
        body,
      );
    return { status, body, fromCache: false, requestHash, responseId: row.id };
  };

  if (ctx.mode !== "live") return attempt();
  return withRetry(attempt, {
    ...ctx.retry,
    clock,
    onRetry: ({ attempt: n, delayMs, error }) => {
      log.warn("provider call failed; retrying", { attempt: n, delayMs, error });
    },
  });
}

async function liveFetch(ctx: CallContext, req: ProviderRequest, clock: Clock) {
  const doFetch = ctx.fetch ?? fetch;
  const timeoutMs = req.timeoutMs ?? 30_000;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const init: RequestInit = {
      method: req.method,
      headers: {
        accept: "application/json",
        ...(req.body !== undefined ? { "content-type": "application/json" } : {}),
        ...req.headers,
      },
      signal: controller.signal,
      ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
    };
    const res = await doFetch(req.url, init);
    const text = await res.text();
    return {
      status: res.status,
      body: parseBody(text, res.headers.get("content-type")),
      retryAfterMs: parseRetryAfter(res.headers.get("retry-after"), clock.now()),
    };
  } catch (error) {
    if (controller.signal.aborted) throw new TimeoutError(timeoutMs);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function parseBody(text: string, contentType: string | null): unknown {
  if (text === "") return null;
  if (contentType?.includes("json") || /^[[{]/.test(text.trimStart())) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { unparsed: text.slice(0, 10_000) };
    }
  }
  return { text: text.slice(0, 10_000) };
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function record(
  ctx: CallContext,
  r: {
    provider: string;
    req: ProviderRequest;
    requestHash: string;
    status: number | null;
    body: unknown;
    success: boolean;
    credits: number;
    durationMs: number;
  },
) {
  return ctx.repo.insertProviderResponse({
    leadId: ctx.leadId ?? null,
    provider: r.provider,
    endpoint: r.req.endpoint,
    requestHash: r.requestHash,
    requestPayload: r.req.payload,
    responsePayload: r.body,
    statusCode: r.status,
    success: r.success,
    creditsUsed: r.credits,
    durationMs: r.durationMs,
  });
}
