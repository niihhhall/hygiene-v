import {
  OutreachModeSchema,
  RunModeSchema,
  VERIFIER_NAMES,
  VerifierNameSchema,
  VerifyModeSchema,
  type VerifierName,
} from "@hygiene/shared";
import { z } from "zod";
import { EnvError } from "./errors";

/**
 * Environment contract (see .env.example). Values come from Worker bindings in production
 * and from `.dev.vars` / process.env locally. Errors name variables, never values.
 */

const optionalSecret = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : v.trim()));

const flag = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

const positiveInt = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const RawEnvSchema = z.object({
  RUN_MODE: RunModeSchema.default("dry_run"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  API_TOKEN: optionalSecret,
  DATABASE_URL: optionalSecret,
  INNGEST_EVENT_KEY: optionalSecret,
  INNGEST_SIGNING_KEY: optionalSecret,
  /** Local Inngest Dev Server (no signing). Never set in production. */
  INNGEST_DEV: flag,

  BRIGHTDATA_API_TOKEN: optionalSecret,
  BRIGHTDATA_DATASET_ID: optionalSecret,
  BRIGHTDATA_RPS: z.coerce.number().positive().default(1),
  /** Name of the Bright Data SERP API zone used for founder searches (MARKEYE-102). */
  BRIGHTDATA_SERP_ZONE: optionalSecret,
  /** Name of the Bright Data Web Unlocker zone used to read firm websites (MARKEYE-102). */
  BRIGHTDATA_UNLOCKER_ZONE: optionalSecret,
  /** Look for the person's address on the firm's site and the public web. Off by default. */
  PUBLISHED_SEARCH_ENABLED: flag,

  PARALLEL_ENABLED: flag,
  PARALLEL_API_KEY: optionalSecret,
  /** Most Parallel research tasks one process may start (dollar safety cap). */
  PARALLEL_MAX_TASKS: positiveInt(25),

  /** Prospeo and Hunter, the last email step (MARKEYE-102). Off by default. */
  EMAIL_FINDERS_ENABLED: flag,
  PROSPEO_API_KEY: optionalSecret,
  HUNTER_API_KEY: optionalSecret,
  /** Most finder lookups (Prospeo plus Hunter) one process may make. */
  EMAIL_FINDER_MAX_LOOKUPS: positiveInt(50),

  BOUNCER_API_KEY: optionalSecret,
  EMAILABLE_API_KEY: optionalSecret,
  KICKBOX_API_KEY: optionalSecret,
  ZEROBOUNCE_API_KEY: optionalSecret,
  VERIFIER_CHAIN: z
    .string()
    .default(VERIFIER_NAMES.join(","))
    .transform((s, ctx) => {
      const names = s
        .split(",")
        .map((n) => n.trim())
        .filter(Boolean);
      const parsed: VerifierName[] = [];
      for (const n of names) {
        const r = VerifierNameSchema.safeParse(n);
        if (!r.success) {
          ctx.addIssue({ code: "custom", message: `unknown verifier "${n}"` });
          return z.NEVER;
        }
        if (!parsed.includes(r.data)) parsed.push(r.data);
      }
      return parsed;
    }),
  VERIFIER_RPS: z.coerce.number().positive().default(2),
  VERIFY_MODE: VerifyModeSchema.default("exhaustive"),
  VERIFICATION_CREDIT_BUDGET: positiveInt(500),
  PROVIDER_COOLDOWN_MINUTES: positiveInt(30),

  AIRTABLE_API_TOKEN: optionalSecret,
  AIRTABLE_BASE_ID: optionalSecret,
  AIRTABLE_TABLE_NAME: z.string().default("Leads"),

  /** Sentry error tracking (MARKEYE-94). Off when empty. The DSN is not a secret per Sentry. */
  SENTRY_DSN: optionalSecret,
  SENTRY_ENVIRONMENT: optionalSecret,

  HYGIENE_CONCURRENCY: positiveInt(5),
  LINKEDIN_RESULT_TTL_DAYS: positiveInt(30),

  /** LinkedIn outreach (ADR 0004). Live only when this and RUN_MODE are both live. */
  LINKEDIN_OUTREACH_MODE: OutreachModeSchema.default("dry_run"),
  /** Owner's pause switch: true stops every send. */
  LINKEDIN_OUTREACH_PAUSED: flag,
  /** Owner cap: at most 20 requests per day; env can lower it, never raise it. */
  LINKEDIN_DAILY_LIMIT: z.coerce.number().int().min(1).max(20).default(20),
  /** Local send window in LINKEDIN_SEND_TIMEZONE, `HH:MM-HH:MM`, start before end. */
  LINKEDIN_SEND_WINDOW: z
    .string()
    .default("09:00-13:00")
    .transform((s, ctx) => {
      const window = parseSendWindow(s);
      if (window === null) {
        ctx.addIssue({ code: "custom", message: "must be HH:MM-HH:MM with start before end" });
        return z.NEVER;
      }
      return window;
    }),
  LINKEDIN_SEND_TIMEZONE: z
    .string()
    .default("America/New_York")
    .refine(isValidTimeZone, "must be an IANA time zone, e.g. America/New_York"),
  /** Owner's choice: true also sends on Saturday and Sunday. Default is Monday to Friday. */
  LINKEDIN_SEND_WEEKENDS: flag,
  /**
   * Leads whose LinkedIn is checked each send day, two hours before the window (MARKEYE-152).
   * 0 turns the daily check off. At most 50 a day (about 50 Bright Data credits).
   */
  LINKEDIN_VERIFY_DAILY: z.preprocess(
    // An empty setting means "not set" (default 20), never 0 = off.
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().min(0).max(50).default(20),
  ),
  HEYREACH_API_KEY: optionalSecret,
  /** Shared secret in the HeyReach webhook URL (`?token=`); HeyReach documents no signing. */
  HEYREACH_WEBHOOK_SECRET: optionalSecret,
  HEYREACH_CAMPAIGN_ID: optionalSecret.refine(
    (v) => v === undefined || /^\d+$/.test(v),
    "must be digits only",
  ),
  /** Last day of the HeyReach trial (YYYY-MM-DD); sending and tracking stop after it. */
  HEYREACH_TRIAL_ENDS_ON: optionalSecret.refine(
    (v) => v === undefined || isIsoDate(v),
    "must be a date as YYYY-MM-DD",
  ),
  /** Slack incoming webhook for acceptance alerts. Optional; never posted to outside live. */
  SLACK_WEBHOOK_URL: optionalSecret.refine(
    (v) => v === undefined || v.startsWith("https://"),
    "must start with https://",
  ),
});

export interface SendWindow {
  start: string;
  end: string;
  startMinutes: number;
  endMinutes: number;
}

/** Parses `HH:MM-HH:MM` (24-hour clock) with start strictly before end, else null. */
export function parseSendWindow(value: string): SendWindow | null {
  const m = /^\s*([01]\d|2[0-3]):([0-5]\d)\s*-\s*([01]\d|2[0-3]):([0-5]\d)\s*$/.exec(value);
  if (!m) return null;
  const [, sh, sm, eh, em] = m;
  const startMinutes = Number(sh) * 60 + Number(sm);
  const endMinutes = Number(eh) * 60 + Number(em);
  if (startMinutes >= endMinutes) return null;
  return { start: `${sh}:${sm}`, end: `${eh}:${em}`, startMinutes, endMinutes };
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

type RawEnv = z.infer<typeof RawEnvSchema>;

const VERIFIER_KEY: Record<VerifierName, keyof RawEnv> = {
  bouncer: "BOUNCER_API_KEY",
  emailable: "EMAILABLE_API_KEY",
  kickbox: "KICKBOX_API_KEY",
  zerobounce: "ZEROBOUNCE_API_KEY",
};

export interface AppEnv extends Omit<RawEnv, "VERIFIER_CHAIN"> {
  /** Configured chain order, restricted to verifiers that have an API key (live mode). */
  VERIFIER_CHAIN: VerifierName[];
  /** Chain as requested, before dropping unconfigured verifiers. */
  VERIFIER_CHAIN_REQUESTED: VerifierName[];
  airtableEnabled: boolean;
  /** True only when LINKEDIN_OUTREACH_MODE and RUN_MODE are both live (ADR 0004). */
  outreachLive: boolean;
}

/** Parses and validates the environment. Throws EnvError listing every problem at once. */
export function parseEnv(source: Record<string, unknown>): AppEnv {
  const strings = Object.fromEntries(
    Object.entries(source).filter(([, v]) => typeof v === "string" || typeof v === "number"),
  );
  const result = RawEnvSchema.safeParse(strings);
  if (!result.success) {
    throw new EnvError(result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  }
  const raw = result.data;
  const problems: string[] = [];

  const configured = raw.VERIFIER_CHAIN.filter((v) => raw[VERIFIER_KEY[v]] !== undefined);
  const airtableEnabled =
    raw.AIRTABLE_API_TOKEN !== undefined && raw.AIRTABLE_BASE_ID !== undefined;

  if (raw.RUN_MODE === "live") {
    const required = [
      "API_TOKEN",
      "DATABASE_URL",
      "INNGEST_EVENT_KEY",
      "INNGEST_SIGNING_KEY",
      "BRIGHTDATA_API_TOKEN",
      "BRIGHTDATA_DATASET_ID",
    ] as const;
    for (const name of required)
      if (raw[name] === undefined) problems.push(`${name} is required in live mode`);
    if (configured.length === 0) {
      problems.push(
        `at least one verifier API key is required in live mode (${raw.VERIFIER_CHAIN.map((v) => VERIFIER_KEY[v]).join(", ")})`,
      );
    }
    if (raw.PARALLEL_ENABLED && raw.PARALLEL_API_KEY === undefined) {
      problems.push("PARALLEL_API_KEY is required when PARALLEL_ENABLED=true");
    }
    if (raw.PUBLISHED_SEARCH_ENABLED && raw.BRIGHTDATA_UNLOCKER_ZONE === undefined) {
      problems.push("BRIGHTDATA_UNLOCKER_ZONE is required when PUBLISHED_SEARCH_ENABLED=true");
    }
    if (
      raw.EMAIL_FINDERS_ENABLED &&
      raw.PROSPEO_API_KEY === undefined &&
      raw.HUNTER_API_KEY === undefined
    ) {
      problems.push(
        "PROSPEO_API_KEY or HUNTER_API_KEY is required when EMAIL_FINDERS_ENABLED=true",
      );
    }
    if ((raw.AIRTABLE_API_TOKEN === undefined) !== (raw.AIRTABLE_BASE_ID === undefined)) {
      problems.push("AIRTABLE_API_TOKEN and AIRTABLE_BASE_ID must be set together");
    }
  }
  if (raw.LINKEDIN_OUTREACH_MODE === "live") {
    if (raw.RUN_MODE !== "live") {
      problems.push("RUN_MODE must be live when LINKEDIN_OUTREACH_MODE=live");
    }
    const required = [
      "HEYREACH_API_KEY",
      "HEYREACH_CAMPAIGN_ID",
      "HEYREACH_WEBHOOK_SECRET",
      "AIRTABLE_API_TOKEN",
      "AIRTABLE_BASE_ID",
      "DATABASE_URL",
    ] as const;
    for (const name of required)
      if (raw[name] === undefined)
        problems.push(`${name} is required when LINKEDIN_OUTREACH_MODE=live`);
  }
  if (problems.length) throw new EnvError(problems);

  return {
    ...raw,
    VERIFIER_CHAIN: raw.RUN_MODE === "live" ? configured : raw.VERIFIER_CHAIN,
    VERIFIER_CHAIN_REQUESTED: raw.VERIFIER_CHAIN,
    airtableEnabled,
    outreachLive: raw.LINKEDIN_OUTREACH_MODE === "live" && raw.RUN_MODE === "live",
  };
}

/** Booleans only — safe to expose from /api/health. */
export function configurationStatus(env: AppEnv) {
  return {
    mode: env.RUN_MODE,
    database: env.DATABASE_URL !== undefined,
    inngest: env.INNGEST_EVENT_KEY !== undefined && env.INNGEST_SIGNING_KEY !== undefined,
    brightdata: env.BRIGHTDATA_API_TOKEN !== undefined && env.BRIGHTDATA_DATASET_ID !== undefined,
    parallel: { enabled: env.PARALLEL_ENABLED, configured: env.PARALLEL_API_KEY !== undefined },
    emailFinders: {
      enabled: env.EMAIL_FINDERS_ENABLED,
      prospeo: env.PROSPEO_API_KEY !== undefined,
      hunter: env.HUNTER_API_KEY !== undefined,
    },
    airtable: env.airtableEnabled,
    sentry: env.SENTRY_DSN !== undefined,
    linkedinOutreach: {
      mode: env.LINKEDIN_OUTREACH_MODE,
      live: env.outreachLive,
      heyreach: env.HEYREACH_API_KEY !== undefined,
      campaign: env.HEYREACH_CAMPAIGN_ID !== undefined,
      webhookSecret: env.HEYREACH_WEBHOOK_SECRET !== undefined,
      slack: env.SLACK_WEBHOOK_URL !== undefined,
      paused: env.LINKEDIN_OUTREACH_PAUSED,
    },
    verifiers: Object.fromEntries(
      env.VERIFIER_CHAIN_REQUESTED.map((v) => [v, env[VERIFIER_KEY[v]] !== undefined]),
    ) as Record<VerifierName, boolean>,
  };
}

export function verifierApiKey(env: AppEnv, name: VerifierName): string | undefined {
  const value = env[VERIFIER_KEY[name]];
  return typeof value === "string" ? value : undefined;
}
