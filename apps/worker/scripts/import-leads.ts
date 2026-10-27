/**
 * `pnpm hygiene:import` — load the lead CSV into Neon and Airtable without the Worker
 * (MARKEYE-73). Runs the same import pipeline as csvImportWorkflow: parse → validate →
 * normalize → dedupe → upsert. It does NOT start hygiene runs, so no LinkedIn or email
 * checks happen and no credits are spent. Nothing sends email.
 *
 *   --limit N        only the first N CSV rows (default: all)
 *   --no-airtable    load into Neon only
 *   --csv <path>     default ../../data/cfo_leads_cleaned.csv
 *
 * Needs DATABASE_URL; Airtable sync also needs AIRTABLE_API_TOKEN and AIRTABLE_BASE_ID.
 * Env is read from process.env, then apps/worker/.dev.vars (never printed). Safe to rerun:
 * leads are upserted on lead_id and Airtable rows on lead_id. Prints counts only, no PII.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { neonConfig } from "@neondatabase/serverless";
import { createRepository } from "../src/db/client";
import type { LeadRow } from "../src/db/schema";
import { parseEnv } from "../src/lib/env";
import { createLogger } from "../src/lib/logger";
import { stripQueryParams } from "../src/lib/sentry";
import { TokenBucket } from "../src/lib/rate-limit";
import { sha256Hex, systemClock } from "../src/lib/utils";
import { runCsvImport } from "../src/pipeline/csv-import";
import { inlineSteps } from "../src/pipeline/lead-hygiene";
import { buildServices } from "../src/pipeline/services";
import { syncLeadsToAirtable } from "../src/services/airtable.service";
import type { CallContext } from "../src/services/provider-client";

/** Airtable allows 5 requests per second per base; stay under it. */
const AIRTABLE_RPS = 4;

const { values: args } = parseArgs({
  options: {
    limit: { type: "string" },
    "no-airtable": { type: "boolean", default: false },
    csv: { type: "string", default: "../../data/cfo_leads_cleaned.csv" },
  },
});

function loadDevVars(): Record<string, string> {
  const file = resolve(".dev.vars");
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && l.includes("="))
      .map((l) => {
        const i = l.indexOf("=");
        return [
          l.slice(0, i).trim(),
          l
            .slice(i + 1)
            .trim()
            .replace(/^"(.*)"$/, "$1"),
        ];
      }),
  );
}

/**
 * Neon's HTTP driver sends one fetch per query, and the first full import stopped on a single
 * dropped request. Retry only that request, and only when no response arrived (a network
 * error), so a retry never re-runs work that the database already answered. Retrying the
 * whole import instead would miscount new leads as updates.
 */
function installNeonFetchRetry(attempts = 3): void {
  const base = globalThis.fetch.bind(globalThis);
  neonConfig.fetchFunction = async (...args: Parameters<typeof fetch>) => {
    for (let i = 1; ; i++) {
      try {
        return await base(...args);
      } catch (error) {
        if (!(error instanceof TypeError) || i >= attempts) throw error;
        process.stderr.write(`database request failed (attempt ${i}/${attempts}); retrying\n`);
        await new Promise((r) => setTimeout(r, 1000 * i));
      }
    }
  };
}

/** Error text that is safe to print: no query parameters (they hold lead fields). */
function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const cause =
    error.cause instanceof Error ? ` (cause: ${stripQueryParams(error.cause.message)})` : "";
  return `${stripQueryParams(error.message)}${cause}`;
}
function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error("--limit must be a positive integer");
  return n;
}

async function main() {
  // The import calls no paid provider, so parse as dry_run: live mode would demand Inngest,
  // Bright Data and verifier keys this command never uses. Airtable is called directly below.
  const env = parseEnv({ ...loadDevVars(), ...process.env, RUN_MODE: "dry_run" });
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required (env or apps/worker/.dev.vars)");
  const withAirtable = !args["no-airtable"];
  if (withAirtable && !(env.AIRTABLE_API_TOKEN && env.AIRTABLE_BASE_ID))
    throw new Error("AIRTABLE_API_TOKEN and AIRTABLE_BASE_ID are required (or pass --no-airtable)");
  const limit = parseLimit(args.limit);

  installNeonFetchRetry();
  const repo = createRepository(env.DATABASE_URL);
  const logger = createLogger({ level: env.LOG_LEVEL === "debug" ? "debug" : "warn" });
  const s = buildServices(env, repo, logger);

  const path = resolve(args.csv);
  const csvText = readFileSync(path, "utf8");
  const { row: imp, created } = await repo.createImport({
    filename: basename(path),
    csvText,
    contentSha256: await sha256Hex(csvText),
    options: { trigger_hygiene: false, ...(limit === undefined ? {} : { limit }) },
  });

  const started = Date.now();
  const result = await runCsvImport(s, imp.id, inlineSteps, () => Promise.resolve(0), {
    triggerHygiene: false,
    ...(limit === undefined ? {} : { limit }),
  });
  const sum = result.summary;
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  process.stdout.write(
    `\nNeon import ${imp.id}${created ? "" : " (same file as an earlier import)"} in ${seconds} s\n` +
      `  rows ${sum.total_rows} · new ${sum.inserted} · updated ${sum.updated} · ` +
      `duplicates ${sum.duplicates} · invalid ${sum.invalid_rows}\n`,
  );
  for (const r of result.invalidRows)
    process.stdout.write(
      `  invalid row ${r.row_number}: problem in ${r.issues.map((i) => i.path.join(".") || "row").join(", ")}\n`,
    );

  if (!withAirtable || !env.AIRTABLE_API_TOKEN || !env.AIRTABLE_BASE_ID) {
    process.stdout.write("Airtable: skipped\n\n");
    return;
  }
  const byId = new Map((await repo.listLeadsByLeadIds(result.leadIds)).map((l) => [l.leadId, l]));
  const leads: LeadRow[] = result.leadIds.flatMap((id) => {
    const lead = byId.get(id);
    return lead ? [lead] : [];
  });
  // Airtable is a real API even when RUN_MODE is dry_run: nothing here is paid or verified.
  const limiter = new TokenBucket({ ratePerSecond: AIRTABLE_RPS, clock: systemClock });
  const ctx: CallContext = {
    repo,
    logger,
    mode: "live",
    clock: systemClock,
    limiterFor: () => limiter,
  };
  const syncStarted = Date.now();
  const at = await syncLeadsToAirtable(
    {
      apiToken: env.AIRTABLE_API_TOKEN,
      baseId: env.AIRTABLE_BASE_ID,
      table: env.AIRTABLE_TABLE_NAME,
    },
    repo,
    leads,
    ctx,
  );
  process.stdout.write(
    `Airtable: ${at.synced} synced · ${at.failed} failed (of ${at.attempted}) in ` +
      `${((Date.now() - syncStarted) / 1000).toFixed(1)} s\n` +
      (at.failed ? "  failed rows stay airtable_sync_status=failed; rerun this command\n" : "") +
      "\n",
  );
  if (at.failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${safeErrorMessage(error)}\n`);
  process.exitCode = 1;
});
