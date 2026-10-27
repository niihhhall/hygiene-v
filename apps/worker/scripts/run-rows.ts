/**
 * `pnpm hygiene:run-rows -- --rows "1-3,12,20-40"` — run the hygiene pipeline for leads by
 * Airtable row (Grid view order, 1-based), using the leads already stored in Neon.
 *
 * Unlike `hygiene:sample`, this never rewrites a lead from the CSV, so corrections the owner
 * made (applied in Neon) are kept.
 *
 *   (no --live)        plan only: prints each lead's current state; no paid calls
 *   --live             real provider calls; results saved to Neon and synced to Airtable
 *   --verify-mode      learned_order (default) or exhaustive
 *   --parallel         turn on Parallel research for leads with no valid email
 *   --published        look for the address on the firm's site and Google "@domain"
 *   --finders          turn on Prospeo and Hunter as the last step
 *   --all              also rerun leads that already have an email or are excluded
 *   --concurrency 3    leads at the same time (1 to 5)
 *
 * Email order per lead: guesses from the verified name → checkers (VERIFIER_CHAIN order) →
 * Parallel → published search → Prospeo → Hunter. Caps: VERIFICATION_CREDIT_BUDGET, PARALLEL_MAX_TASKS,
 * EMAIL_FINDER_MAX_LOOKUPS. Never sends email. Prints masked emails only.
 * Env is read from process.env, then apps/worker/.dev.vars (never printed).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { maskEmailForLog, VERIFIER_NAMES } from "@hygiene/shared";
import { z } from "zod";
import { createRepository } from "../src/db/client";
import type { LeadRow } from "../src/db/schema";
import { parseEnv } from "../src/lib/env";
import { createLogger } from "../src/lib/logger";
import { mapWithConcurrency } from "../src/lib/utils";
import { inlineSteps, runLeadHygiene } from "../src/pipeline/lead-hygiene";
import { buildServices } from "../src/pipeline/services";
import { installNeonFetchRetry, safeErrorMessage } from "./lib/cli";

const { values: args } = parseArgs({
  options: {
    rows: { type: "string" },
    live: { type: "boolean", default: false },
    "verify-mode": { type: "string", default: "learned_order" },
    parallel: { type: "boolean", default: false },
    finders: { type: "boolean", default: false },
    published: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    concurrency: { type: "string", default: "3" },
  },
});

function loadDevVars(): Record<string, string> {
  const file = resolve(".dev.vars");
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
  );
}

/** "1-3,12" → [1, 2, 3, 12]. Spaces also separate (PowerShell turns "a,b" into "a b"). */
function parseRows(spec: string | undefined): number[] {
  if (!spec) throw new Error('--rows is required, for example --rows "1-3,12"');
  const rows = new Set<number>();
  for (const part of spec.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new Error(`--rows: "${part}" is not a row number or range`);
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    if (a < 1 || b < a) throw new Error(`--rows: "${part}" is not a valid range`);
    for (let r = a; r <= b; r++) rows.add(r);
  }
  const list = [...rows].sort((x, y) => x - y);
  if (list.length > 50) throw new Error("--rows: at most 50 rows at a time");
  return list;
}

const PageSchema = z.object({
  records: z.array(z.object({ fields: z.record(z.string(), z.unknown()) }).loose()),
  offset: z.string().optional(),
});

async function airtableLeadIds(
  env: { token: string; base: string; table: string },
  upTo: number,
): Promise<(string | null)[]> {
  const ids: (string | null)[] = [];
  let offset: string | undefined;
  do {
    const q = new URLSearchParams({ pageSize: "100", view: "Grid view" });
    if (offset) q.set("offset", offset);
    const res = await fetch(
      `https://api.airtable.com/v0/${env.base}/${encodeURIComponent(env.table)}?${q.toString()}`,
      { headers: { authorization: `Bearer ${env.token}` } },
    );
    if (!res.ok) throw new Error(`Airtable returned HTTP ${String(res.status)}`);
    const page = PageSchema.parse(await res.json());
    for (const r of page.records) {
      const id = r.fields["lead_id"];
      ids.push(typeof id === "string" && id ? id : null);
    }
    offset = page.offset;
  } while (offset && ids.length < upTo);
  return ids;
}

const pad = (v: string, n: number) => (v.length > n ? `${v.slice(0, n - 1)}…` : v.padEnd(n));
const mask = (e: string | null) => (e ? maskEmailForLog(e) : "-");

function skipReason(l: LeadRow): string | null {
  if (args.all) return null;
  if (l.campaignStatus === "not_interested") return "excluded (not interested)";
  if (l.verifiedEmail) return "already has a verified email";
  return null;
}

async function main() {
  const rowNumbers = parseRows(args.rows);
  const concurrency = Number(args.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5)
    throw new Error("--concurrency must be 1 to 5");
  const verifyMode = args["verify-mode"];
  if (verifyMode !== "learned_order" && verifyMode !== "exhaustive")
    throw new Error("--verify-mode must be learned_order or exhaustive");

  const env = parseEnv({
    ...loadDevVars(),
    ...process.env,
    RUN_MODE: "live",
    VERIFY_MODE: verifyMode,
    PARALLEL_ENABLED: args.parallel ? "true" : "false",
    EMAIL_FINDERS_ENABLED: args.finders ? "true" : "false",
    PUBLISHED_SEARCH_ENABLED: args.published ? "true" : "false",
  });
  if (!env.DATABASE_URL || !env.AIRTABLE_API_TOKEN || !env.AIRTABLE_BASE_ID)
    throw new Error("DATABASE_URL and the Airtable keys are required");
  installNeonFetchRetry();
  const repo = createRepository(env.DATABASE_URL);

  const ids = await airtableLeadIds(
    { token: env.AIRTABLE_API_TOKEN, base: env.AIRTABLE_BASE_ID, table: env.AIRTABLE_TABLE_NAME },
    Math.max(...rowNumbers),
  );
  const wanted = rowNumbers.map((row) => ({ row, leadId: ids[row - 1] ?? null }));
  const leads = new Map(
    (await repo.listLeadsByLeadIds(wanted.flatMap((w) => (w.leadId ? [w.leadId] : [])))).map(
      (l) => [l.leadId, l],
    ),
  );
  const work = wanted.flatMap((w) => {
    const lead = w.leadId ? leads.get(w.leadId) : undefined;
    return lead ? [{ row: w.row, lead }] : [];
  });
  const todo = work.filter((w) => !skipReason(w.lead));

  process.stdout.write(
    `\n${args.live ? "LIVE: real provider calls, results saved" : "PLAN ONLY: no provider calls"}\n` +
      `rows ${String(rowNumbers.length)}, found in Neon ${String(work.length)}, to run ${String(todo.length)}\n` +
      `checkers: ${env.VERIFIER_CHAIN.join(" > ")} · verify ${verifyMode} · Parallel ${args.parallel ? `on (max ${String(env.PARALLEL_MAX_TASKS)})` : "off"} · finders ${args.finders ? `on (max ${String(env.EMAIL_FINDER_MAX_LOOKUPS)} lookups)` : "off"}\n\n`,
  );
  for (const w of wanted)
    if (!w.leadId || !leads.has(w.leadId))
      process.stdout.write(`row ${String(w.row)}: not found in Neon\n`);

  if (!args.live) {
    for (const { row, lead } of work)
      process.stdout.write(
        `${pad(String(row), 4)}${pad(lead.fullName ?? "-", 24)}${pad(lead.emailStatus, 30)}${skipReason(lead) ?? "would run"}\n`,
      );
    process.stdout.write(`\nAdd --live to run. Credits are only spent with --live.\n`);
    return;
  }

  const logger = createLogger({ level: "warn" });
  const s = buildServices(env, repo, logger);
  const started = new Date();
  const runKey = `rows:${started.toISOString()}`;
  const results = await mapWithConcurrency(todo, concurrency, async ({ row, lead }) => {
    try {
      const r = await runLeadHygiene(s, lead.leadId, inlineSteps, { runKey });
      return { row, lead, r, error: null };
    } catch (error) {
      return { row, lead, r: null, error: safeErrorMessage(error) };
    }
  });

  for (const { row, lead, r, error } of results) {
    if (!r) {
      process.stdout.write(
        `${pad(String(row), 4)}${pad(lead.fullName ?? "-", 24)}FAILED: ${error}\n`,
      );
      continue;
    }
    const counts = r.candidates.reduce<Record<string, number>>(
      (m, c) => ({ ...m, [c.status]: (m[c.status] ?? 0) + 1 }),
      {},
    );
    process.stdout.write(
      `${pad(String(row), 4)}${pad(lead.fullName ?? "-", 24)}${pad(r.emailStatus, 30)}${pad(mask(r.verifiedEmail), 26)}${pad(r.nextAction, 18)}${Object.entries(
        counts,
      )
        .map(([k, v]) => `${String(v)} ${k}`)
        .join(", ")}${r.airtable !== "synced" ? ` · airtable ${r.airtable}` : ""}\n`,
    );
  }

  const tally = (key: (x: (typeof results)[number]) => string) =>
    Object.entries(
      results.reduce<Record<string, number>>(
        (m, x) => ({ ...m, [key(x)]: (m[key(x)] ?? 0) + 1 }),
        {},
      ),
    )
      .map(([k, v]) => `${k} ${String(v)}`)
      .join(" · ");
  const credits = async (p: string) => repo.creditsUsed([p], started);
  const used = await Promise.all(
    [...VERIFIER_NAMES, "parallel", "prospeo", "hunter"].map(
      async (p) => `${p} ${String(await credits(p))}`,
    ),
  );
  process.stdout.write(
    `\nemail_status: ${tally((x) => x.r?.emailStatus ?? "failed")}\nnext_action:  ${tally((x) => x.r?.nextAction ?? "failed")}\ncredits used this run: ${used.join(" · ")}\n` +
      `Parallel tasks left ${String(s.parallelAllowance.remaining)} · finder lookups left ${String(s.finders?.allowance.remaining ?? 0)}\n\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${safeErrorMessage(error)}\n`);
  process.exitCode = 1;
});
