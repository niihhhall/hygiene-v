/**
 * Builds the dependency container used by the hygiene pipeline — the same wiring for the
 * Worker (Inngest), the CLI sample script and tests. In dry_run/test mode every provider is
 * answered by fixtures and placeholder credentials are used; fetch is never called.
 */
import type { RunMode, VerifyMode } from "@hygiene/shared";
import type { Repository } from "../db/repository";
import { verifierApiKey, type AppEnv } from "../lib/env";
import type { Logger } from "../lib/logger";
import { TokenBucket } from "../lib/rate-limit";
import { CallAllowance, systemClock, type Clock } from "../lib/utils";
import { createAirtableSink } from "../services/airtable.service";
import type { BrightDataConfig } from "../services/brightdata.service";
import {
  createVerifier,
  VERIFIER_SPECS,
  type EmailVerifier,
} from "../services/email-verifiers.service";
import { dryRunFixtures } from "../services/fixtures";
import type { ParallelConfig } from "../services/parallel.service";
import type { PublishedSearchConfig } from "../services/published-email.service";
import type { CallContext, FixtureResponder } from "../services/provider-client";
import { VerificationChain } from "../services/verification-chain.service";

export interface ReviewSyncResult {
  status: "synced" | "failed" | "skipped";
  recordId?: string | null;
  error?: string;
}

/** Review dashboard sink (Airtable). Optional; failures are non-fatal. */
export interface ReviewSink {
  syncLead(leadId: string, ctx: CallContext): Promise<ReviewSyncResult>;
}

export interface EmailFinders {
  prospeo: { apiKey: string } | null;
  hunter: { apiKey: string } | null;
  allowance: CallAllowance;
}

export interface HygieneServices {
  repo: Repository;
  logger: Logger;
  clock: Clock;
  mode: RunMode;
  /** Base call context; per-lead contexts add `leadId`. */
  ctx: CallContext;
  chain: VerificationChain;
  brightdata: BrightDataConfig | null;
  parallel: ParallelConfig | null;
  /** Caps paid Parallel tasks for this process. */
  parallelAllowance: CallAllowance;
  /** Prospeo and Hunter, tried in that order. Null when off. */
  finders: EmailFinders | null;
  /** Firm website and public web search for the person's address. Null when off. */
  published: PublishedSearchConfig | null;
  review: ReviewSink | null;
  verifyMode: VerifyMode;
  linkedinTtlMs: number;
}

const DRY = "dry-run-placeholder";

export function buildServices(
  env: AppEnv,
  repo: Repository,
  logger: Logger,
  options: {
    clock?: Clock;
    fetch?: typeof fetch;
    fixtures?: FixtureResponder;
    review?: ReviewSink | null;
    verifyMode?: VerifyMode;
  } = {},
): HygieneServices {
  const clock = options.clock ?? systemClock;
  const live = env.RUN_MODE === "live";

  const limiters = new Map<string, TokenBucket>();
  const limiterFor = (provider: string) => {
    if (!live) return undefined;
    let l = limiters.get(provider);
    if (!l) {
      // Prospeo answered 429 at 2 requests per second in the first live test (2026-10-27).
      const rps =
        provider === "brightdata"
          ? env.BRIGHTDATA_RPS
          : provider === "prospeo" || provider === "hunter"
            ? Math.min(1, env.VERIFIER_RPS)
            : env.VERIFIER_RPS;
      l = new TokenBucket({ ratePerSecond: rps, clock });
      limiters.set(provider, l);
    }
    return l;
  };

  const ctx: CallContext = {
    repo,
    logger,
    mode: env.RUN_MODE,
    clock,
    limiterFor,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(live ? {} : { fixtures: options.fixtures ?? dryRunFixtures }),
  };

  const verifiers: EmailVerifier[] = env.VERIFIER_CHAIN.flatMap((name) => {
    const key = live ? verifierApiKey(env, name) : DRY;
    return key ? [createVerifier(VERIFIER_SPECS[name], key)] : [];
  });

  const brightdata: BrightDataConfig | null = live
    ? env.BRIGHTDATA_API_TOKEN && env.BRIGHTDATA_DATASET_ID
      ? { apiToken: env.BRIGHTDATA_API_TOKEN, datasetId: env.BRIGHTDATA_DATASET_ID }
      : null
    : { apiToken: DRY, datasetId: "gd_dry_run", pollIntervalMs: 0 };

  const parallel: ParallelConfig | null = env.PARALLEL_ENABLED
    ? { apiKey: live ? (env.PARALLEL_API_KEY ?? "") : DRY }
    : null;

  const finderKey = (key: string | undefined) =>
    live ? (key ? { apiKey: key } : null) : { apiKey: DRY };
  const finders: EmailFinders | null = env.EMAIL_FINDERS_ENABLED
    ? {
        prospeo: finderKey(env.PROSPEO_API_KEY),
        hunter: finderKey(env.HUNTER_API_KEY),
        allowance: new CallAllowance(env.EMAIL_FINDER_MAX_LOOKUPS),
      }
    : null;

  const review =
    options.review !== undefined
      ? options.review
      : env.airtableEnabled && env.AIRTABLE_API_TOKEN && env.AIRTABLE_BASE_ID
        ? createAirtableSink(
            {
              apiToken: env.AIRTABLE_API_TOKEN,
              baseId: env.AIRTABLE_BASE_ID,
              table: env.AIRTABLE_TABLE_NAME,
            },
            repo,
            clock,
          )
        : null;

  return {
    repo,
    logger,
    clock,
    mode: env.RUN_MODE,
    ctx,
    chain: new VerificationChain(verifiers, repo, {
      creditBudget: env.VERIFICATION_CREDIT_BUDGET,
      cooldownMinutes: env.PROVIDER_COOLDOWN_MINUTES,
      clock,
      logger,
    }),
    brightdata,
    parallel,
    parallelAllowance: new CallAllowance(env.PARALLEL_MAX_TASKS),
    finders,
    published: env.PUBLISHED_SEARCH_ENABLED
      ? live
        ? env.BRIGHTDATA_API_TOKEN && env.BRIGHTDATA_UNLOCKER_ZONE
          ? {
              apiToken: env.BRIGHTDATA_API_TOKEN,
              unlockerZone: env.BRIGHTDATA_UNLOCKER_ZONE,
              serpZone: env.BRIGHTDATA_SERP_ZONE ?? null,
            }
          : null
        : { apiToken: DRY, unlockerZone: "unlocker_dry_run", serpZone: "serp_dry_run" }
      : null,
    review,
    verifyMode: options.verifyMode ?? env.VERIFY_MODE,
    linkedinTtlMs: env.LINKEDIN_RESULT_TTL_DAYS * 24 * 60 * 60 * 1000,
  };
}
