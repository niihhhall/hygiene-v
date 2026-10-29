/**
 * Cloudflare Worker entry point. `/api/inngest` is served by Inngest (signature-verified with
 * INNGEST_SIGNING_KEY); every other route goes to the Hono API.
 */
import { withSentry } from "@sentry/cloudflare";
import { serve } from "inngest/cloudflare";
import { createApp } from "./api/app";
import { createRepository, pingDatabase } from "./db/client";
import type { Repository } from "./db/repository";
import { createInngest } from "./inngest/client";
import {
  createAirtableRetrySweep,
  createCsvImportWorkflow,
} from "./inngest/functions/csvImportWorkflow";
import { createLeadHygieneWorkflow } from "./inngest/functions/leadHygieneWorkflow";
import {
  createHeyReachWebhookHandler,
  createLinkedinOutreachDay,
  createLinkedinOutreachScout,
} from "./inngest/functions/linkedinOutreach";
import { EnvError } from "./lib/errors";
import { parseEnv, type AppEnv } from "./lib/env";
import { createLogger } from "./lib/logger";
import { sentryOptionsFromRawEnv } from "./lib/sentry";
import { buildOutreachServices } from "./pipeline/outreach-services";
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

  const url = new URL(request.url);
  if (url.pathname === "/api/inngest") {
    const functions = [
      createLeadHygieneWorkflow(inngest, env, services),
      createCsvImportWorkflow(inngest, env, services),
      createAirtableRetrySweep(inngest, env, services),
      createLinkedinOutreachDay(inngest, env, outreachServices),
      createLinkedinOutreachScout(inngest, env, outreachServices),
      createHeyReachWebhookHandler(inngest, env, outreachServices),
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
  });
  return Promise.resolve(app.fetch(request));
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
