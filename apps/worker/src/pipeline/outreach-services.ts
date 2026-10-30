/**
 * Dependency container for LinkedIn outreach (ADR 0004, MARKEYE-148). The same wiring serves
 * the Worker (Inngest), the dry-run script and tests.
 *
 * Outreach is live only when LINKEDIN_OUTREACH_MODE and RUN_MODE are both live
 * (`env.outreachLive`). Otherwise the call context is `dry_run` with fixtures, so HeyReach,
 * Airtable and Slack are never called, placeholder credentials are used, and every stored
 * row is `<provider>:dry_run`.
 */
import type { OutreachMode } from "@hygiene/shared";
import type { Repository } from "../db/repository";
import type { AppEnv, SendWindow } from "../lib/env";
import type { Logger } from "../lib/logger";
import { TokenBucket } from "../lib/rate-limit";
import { systemClock, type Clock } from "../lib/utils";
import type { AirtableConfig } from "../services/airtable.service";
import { dryRunFixtures } from "../services/fixtures";
import type { HeyReachConfig } from "../services/heyreach.service";
import type { CallContext, FixtureResponder } from "../services/provider-client";
import type { SlackConfig } from "../services/slack.service";

export type { SlackConfig } from "../services/slack.service";

export interface OutreachServices {
  repo: Repository;
  logger: Logger;
  clock: Clock;
  /** Returns a number in [0, 1); injected like the clock. */
  random: () => number;
  /** Which outreach rows this run reads and writes. */
  mode: OutreachMode;
  live: boolean;
  /** Base call context; per-lead contexts add `leadId`. */
  ctx: CallContext;
  heyreach: HeyReachConfig;
  airtable: AirtableConfig;
  /** Null in live when SLACK_WEBHOOK_URL is empty (alerts become log lines). */
  slack: SlackConfig | null;
  zone: string;
  window: SendWindow;
  /** True when Saturday and Sunday are send days too. */
  sendWeekends: boolean;
  dailyLimit: number;
  paused: boolean;
  trialEndsOn: string | undefined;
}

const DRY = "dry-run-placeholder";
export const DRY_RUN_CAMPAIGN_ID = "2002";
export const DRY_RUN_SLACK_URL = "https://hooks.slack.invalid/dry-run-placeholder";
/** HeyReach allows 300 requests per minute; 2 per second keeps far below it. */
export const HEYREACH_RPS = 2;

export function buildOutreachServices(
  env: AppEnv,
  repo: Repository,
  logger: Logger,
  options: {
    clock?: Clock;
    fetch?: typeof fetch;
    fixtures?: FixtureResponder;
    random?: () => number;
  } = {},
): OutreachServices {
  const clock = options.clock ?? systemClock;
  const live = env.outreachLive;

  let heyreachBucket: TokenBucket | undefined;
  const limiterFor = (provider: string) => {
    if (!live || provider !== "heyreach") return undefined;
    heyreachBucket ??= new TokenBucket({ ratePerSecond: HEYREACH_RPS, clock });
    return heyreachBucket;
  };

  const ctx: CallContext = {
    repo,
    logger,
    mode: live ? "live" : "dry_run",
    clock,
    limiterFor,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(live ? {} : { fixtures: options.fixtures ?? dryRunFixtures }),
  };

  let heyreach: HeyReachConfig;
  let airtable: AirtableConfig;
  let slack: SlackConfig | null;
  if (live) {
    // parseEnv already requires these when outreach is live; this guards direct callers.
    if (
      !env.HEYREACH_API_KEY ||
      !env.HEYREACH_CAMPAIGN_ID ||
      !env.AIRTABLE_API_TOKEN ||
      !env.AIRTABLE_BASE_ID
    )
      throw new Error(
        "live outreach needs HEYREACH_API_KEY, HEYREACH_CAMPAIGN_ID, AIRTABLE_API_TOKEN and AIRTABLE_BASE_ID",
      );
    heyreach = { apiKey: env.HEYREACH_API_KEY, campaignId: env.HEYREACH_CAMPAIGN_ID };
    airtable = {
      apiToken: env.AIRTABLE_API_TOKEN,
      baseId: env.AIRTABLE_BASE_ID,
      table: env.AIRTABLE_TABLE_NAME,
    };
    slack = env.SLACK_WEBHOOK_URL ? { webhookUrl: env.SLACK_WEBHOOK_URL } : null;
  } else {
    heyreach = { apiKey: DRY, campaignId: DRY_RUN_CAMPAIGN_ID };
    airtable = { apiToken: DRY, baseId: "appDryRun", table: env.AIRTABLE_TABLE_NAME };
    // Never the real SLACK_WEBHOOK_URL outside live: the fixture answers this placeholder.
    slack = { webhookUrl: DRY_RUN_SLACK_URL };
  }

  return {
    repo,
    logger,
    clock,
    random: options.random ?? Math.random,
    mode: live ? "live" : "dry_run",
    live,
    ctx,
    heyreach,
    airtable,
    slack,
    zone: env.LINKEDIN_SEND_TIMEZONE,
    window: env.LINKEDIN_SEND_WINDOW,
    sendWeekends: env.LINKEDIN_SEND_WEEKENDS,
    dailyLimit: env.LINKEDIN_DAILY_LIMIT,
    paused: env.LINKEDIN_OUTREACH_PAUSED,
    trialEndsOn: env.HEYREACH_TRIAL_ENDS_ON,
  };
}
