/**
 * Cloudflare Worker entry point. `/api/inngest` is served by Inngest (signature-verified with
 * INNGEST_SIGNING_KEY); every other route goes to the Hono API.
 */
import { withSentry } from "@sentry/cloudflare";
import { serve } from "inngest/cloudflare";
import { ALERT_TEST_CRASH_HEADER, createApp } from "./api/app";
import { createRepository, pingDatabase } from "./db/client";
import type { Repository } from "./db/repository";
import { createInngest } from "./inngest/client";
import {
  createAirtableImport,
  createAirtableRetrySweep,
  createCsvImportWorkflow,
} from "./inngest/functions/csvImportWorkflow";
import { postSlack } from "./services/slack.service";
import { createLeadHygieneWorkflow } from "./inngest/functions/leadHygieneWorkflow";
import {
  createAlertTestJob,
  createHeyReachWebhookHandler,
  createLinkedinOutreachDay,
  createLinkedinOutreachScout,
  createLinkedinVerifyDay,
} from "./inngest/functions/linkedinOutreach";
import { EnvError } from "./lib/errors";
import { parseEnv, type AppEnv } from "./lib/env";
import { createLogger } from "./lib/logger";
import { sentryOptionsFromRawEnv } from "./lib/sentry";
import { systemClock } from "./lib/utils";
import { postAlertTest } from "./pipeline/linkedin-outreach";
import { buildOutreachServices, DRY_RUN_SLACK_URL } from "./pipeline/outreach-services";
import { buildServices } from "./pipeline/services";

function handle(request: Request, rawEnv: Record<string, unknown>): Promise<Response> {
  let env: AppEnv;
  try {
    env = parseEnv(rawEnv);
  } catch (error) {
    // Names of misconfigured variables only — values are never echoed.
    const problems = error instanceof EnvError ? error.problems : ["invalid environment"];
    return Promise.resolve(
      Response.json(
        {
          error: {
            code: "MISCONFIGURED",
            message: "worker environment is invalid",
            details: problems,
          },
        },
        { status: 500 },
      ),
    );
  }

  const logger = createLogger({
    level: env.LOG_LEVEL,
    base: { app: "hygiene-v", mode: env.RUN_MODE },
  });
  let repo: Repository | null = null;
  const getRepo = () => (env.DATABASE_URL ? (repo ??= createRepository(env.DATABASE_URL)) : null);
  const services = () => {
    const r = getRepo();
    if (!r) throw new Error("DATABASE_URL is not configured");
    return buildServices(env, r, logger);
  };
  const outreachServices = () => {
    const r = getRepo();
    if (!r) throw new Error("DATABASE_URL is not configured");
    return buildOutreachServices(env, r, logger);
  };
  const inngest = createInngest(env);
  // Slack for the hygiene jobs follows RUN_MODE, not the outreach mode: in live it is the real
  // webhook (or none), otherwise the dry-run placeholder the fixtures answer.
  const hygieneSlack = (kind: "verify" | "airtable_import") => async (text: string) => {
    const s = services();
    const slack =
      env.RUN_MODE === "live"
        ? env.SLACK_WEBHOOK_URL
          ? { webhookUrl: env.SLACK_WEBHOOK_URL }
          : null
        : { webhookUrl: DRY_RUN_SLACK_URL };
    return (await postSlack(slack, text, s.ctx, { kind, leadId: null })).delivered;
  };

  const url = new URL(request.url);
  if (url.pathname === "/api/inngest") {
    const functions = [
      createLeadHygieneWorkflow(inngest, env, services),
      createCsvImportWorkflow(inngest, env, services),
      createAirtableRetrySweep(inngest, env, services),
      createLinkedinOutreachDay(inngest, env, outreachServices),
      createLinkedinOutreachScout(inngest, env, outreachServices),
      createHeyReachWebhookHandler(inngest, env, outreachServices),
      createAlertTestJob(inngest, env),
      createLinkedinVerifyDay(inngest, env, services, hygieneSlack("verify")),
      createAirtableImport(inngest, env, services, hygieneSlack("airtable_import")),
    ];
    const strings = Object.fromEntries(
      Object.entries(rawEnv).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
    // inngest/cloudflare documents `fetch: serve(...)` (called with the Worker's request + env),
    // but its exported parameter type (`Either<Pages, Workers>`) can't be satisfied by a direct
    // call, so we narrow it to the documented Workers signature.
    const inngestHandler = serve({
      client: inngest,
      functions,
      ...(env.INNGEST_SIGNING_KEY ? { signingKey: env.INNGEST_SIGNING_KEY } : {}),
    }) as unknown as (req: Request, env: Record<string, string | undefined>) => Promise<Response>;
    return inngestHandler(request, strings);
  }

  const app = createApp({
    env,
    logger,
    repo: getRepo,
    pingDatabase: () =>
      env.DATABASE_URL
        ? pingDatabase(env.DATABASE_URL)
        : Promise.resolve({ ok: false, latencyMs: 0 }),
    sendEvents: async (events) => {
      const res = await inngest.send(events);
      return res.ids;
    },
    alertTest: () => {
      const r = getRepo();
      if (!r) return Promise.resolve({ posted: 0, delivered: 0 });
      const slack = env.SLACK_WEBHOOK_URL ? { webhookUrl: env.SLACK_WEBHOOK_URL } : null;
      // Live context on purpose: the test must reach the real Slack channel.
      return postAlertTest(slack, {
        repo: r,
        logger,
        mode: "live",
        clock: systemClock,
        limiterFor: () => undefined,
      });
    },
  });
  return Promise.resolve(app.fetch(request)).then((res) => {
    // The API turns every error into a clean 500, which Cloudflare logs as outcome "ok". Only
    // the bearer-checked alert test sets this marker; it is rethrown so Cloudflare Issues
    // records a real Worker exception (MARKEYE-151).
    if (res.headers.get(ALERT_TEST_CRASH_HEADER) === "1")
      throw new Error("[TEST] Cloudflare Issues alert check from hygiene-v (safe to ignore)");
    return res;
  });
}

const worker: ExportedHandler<Record<string, unknown>> = {
  fetch(request, env) {
    return handle(request, env);
  },
};

/**
 * Sentry wraps the whole Worker (API and Inngest routes), so unhandled errors anywhere are
 * reported. Disabled when SENTRY_DSN is empty or the environment does not parse.
 */
export default withSentry((env: Record<string, unknown>) => sentryOptionsFromRawEnv(env), worker);
