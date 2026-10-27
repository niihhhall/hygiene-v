import {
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
});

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
  if (problems.length) throw new EnvError(problems);

  return {
    ...raw,
    VERIFIER_CHAIN: raw.RUN_MODE === "live" ? configured : raw.VERIFIER_CHAIN,
    VERIFIER_CHAIN_REQUESTED: raw.VERIFIER_CHAIN,
    airtableEnabled,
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
    verifiers: Object.fromEntries(
      env.VERIFIER_CHAIN_REQUESTED.map((v) => [v, env[VERIFIER_KEY[v]] !== undefined]),
    ) as Record<VerifierName, boolean>,
  };
}

export function verifierApiKey(env: AppEnv, name: VerifierName): string | undefined {
  const value = env[VERIFIER_KEY[name]];
  return typeof value === "string" ? value : undefined;
}
