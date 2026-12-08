/**
 * `pnpm hygiene:sample` — run Phase 1 hygiene on the first N leads of the CSV (MARKEYE-67).
 *
 *   --limit 10                 number of leads (default 10)
 *   --offset 0                 skip this many valid leads first
 *   --mode dry_run|live        default dry_run (fixtures, no paid calls, no network)
 *   --verify-mode exhaustive|learned_order   default from env (exhaustive)
 *   --persist                  use Neon (DATABASE_URL) instead of an in-memory store; required for live
 *   --force                    bypass caches (re-buys provider calls in live mode)
 *   --masked-only              only leads with a masked email and no prior reply (calibration set)
 *   --details                  print every candidate per lead
 *   --csv <path>               default ../../data/cfo_leads_cleaned.csv
 *
 * Env is read from process.env, then apps/worker/.dev.vars (never printed).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { deduplicate, normalizeLead } from "../src/agents/normalizer.agent";
import { learnedPatternOrder } from "../src/agents/email-verification.agent";
import { createRepository } from "../src/db/client";
import { MemoryRepository } from "../src/db/memory-repository";
import type { Repository } from "../src/db/repository";
import { parseEnv } from "../src/lib/env";
import { createLogger } from "../src/lib/logger";
import { inlineSteps, runLeadHygiene, type HygieneRunResult } from "../src/pipeline/lead-hygiene";
import { buildServices } from "../src/pipeline/services";
import { parseLeadCsv } from "../src/services/csv.service";
import { defaultLeadCsv } from "./lib/cli";

const { values: args } = parseArgs({
  options: {
    limit: { type: "string", default: "10" },
    offset: { type: "string", default: "0" },
    mode: { type: "string" },
    "verify-mode": { type: "string" },
    persist: { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    details: { type: "boolean", default: false },
    "masked-only": { type: "boolean", default: false },
    csv: { type: "string", default: defaultLeadCsv() },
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

const pad = (v: string, n: number) => (v.length > n ? `${v.slice(0, n - 1)}…` : v.padEnd(n));

async function main() {
  const raw = {
    ...loadDevVars(),
    ...process.env,
    ...(args.mode ? { RUN_MODE: args.mode } : {}),
    ...(args["verify-mode"] ? { VERIFY_MODE: args["verify-mode"] } : {}),
  };
  const env = parseEnv(raw);
  if (env.RUN_MODE === "live" && !args.persist)
    throw new Error(
      "live mode requires --persist so provider responses and credits are recorded in Neon",
    );
  if (args.persist && !env.DATABASE_URL) throw new Error("--persist requires DATABASE_URL");

  const repo: Repository =
    args.persist && env.DATABASE_URL ? createRepository(env.DATABASE_URL) : new MemoryRepository();
  const logger = createLogger({ level: env.LOG_LEVEL === "debug" ? "debug" : "warn" });
  const s = buildServices(env, repo, logger);

  const limit = Number(args.limit);
  const offset = Number(args.offset);
  const csv = parseLeadCsv(readFileSync(resolve(args.csv), "utf8"));
  const { unique } = deduplicate(csv.valid.map((v) => normalizeLead(v.row)));
  const pool = args["masked-only"]
    ? unique.filter((l) => l.email_masked && l.prior_replies === 0)
    : unique;
  const batch = pool.slice(offset, offset + limit);

  const banner =
    env.RUN_MODE === "live"
      ? "LIVE — real provider calls"
      : "DRY RUN — fixtures only; no paid calls, no network. Results are NOT real.";
  process.stdout.write(
    `\n${banner}\nleads ${offset + 1}–${offset + batch.length} of ${pool.length}${args["masked-only"] ? " masked, no prior reply" : ""} · verify mode ${s.verifyMode} · store ${args.persist ? "Neon" : "in-memory"}\n\n`,
  );

  const results: (HygieneRunResult & { name: string; company: string })[] = [];
  for (const lead of batch) {
    await repo.upsertLead(lead);
    const r = await runLeadHygiene(s, lead.lead_id, inlineSteps, {
      runKey: `sample:${Date.now()}`,
      force: args.force,
    });
    results.push({ ...r, name: lead.full_name ?? "", company: lead.company_name ?? "" });
  }

  const header = [
    pad("lead_id", 12),
    pad("full_name", 22),
    pad("company", 24),
    pad("linkedin_status", 20),
    pad("email_status", 29),
    pad("verified_email", 32),
    pad("email_candidates", 26),
    pad("fit_score", 9),
    pad("tier", 4),
    "next_action",
  ].join(" ");
  process.stdout.write(`${header}\n${"-".repeat(header.length + 6)}\n`);
  for (const r of results) {
    const counts = r.candidates.reduce<Record<string, number>>(
      (m, c) => ({ ...m, [c.status]: (m[c.status] ?? 0) + 1 }),
      {},
    );
    const cand = r.candidates.length
      ? `${r.candidates.length}: ${Object.entries(counts)
          .map(([k, v]) => `${v} ${k}`)
          .join(", ")}`
      : r.skippedVerification
        ? "skipped"
        : "0";
    process.stdout.write(
      [
        pad(r.leadId, 12),
        pad(r.name, 22),
        pad(r.company, 24),
        pad(r.linkedinStatus, 20),
        pad(r.emailStatus, 29),
        pad(r.verifiedEmail ?? "—", 32),
        pad(cand, 26),
        pad("—", 9),
        pad("—", 4),
        r.nextAction,
      ].join(" ") + "\n",
    );
    if (args.details) {
      for (const c of r.candidates)
        process.stdout.write(
          `${" ".repeat(14)}${pad(c.email, 40)} ${pad(c.status, 10)} ${c.provider ?? ""}\n`,
        );
      process.stdout.write(
        `${" ".repeat(14)}rule: ${r.rule}${r.skippedVerification ? ` · ${r.skippedVerification}` : ""}\n`,
      );
    }
  }

  const tally = (key: (r: HygieneRunResult) => string) =>
    Object.entries(
      results.reduce<Record<string, number>>(
        (m, r) => ({ ...m, [key(r)]: (m[key(r)] ?? 0) + 1 }),
        {},
      ),
    )
      .map(([k, v]) => `${k} ${v}`)
      .join(" · ");
  const credits = await s.chain.creditsUsed(env.RUN_MODE);
  process.stdout.write(`\nnext_action:     ${tally((r) => r.nextAction)}\n`);
  process.stdout.write(`email_status:    ${tally((r) => r.emailStatus)}\n`);
  process.stdout.write(`linkedin_status: ${tally((r) => r.linkedinStatus)}\n`);
  process.stdout.write(
    `verification credits ${env.RUN_MODE === "live" ? "used" : "simulated"}: ${credits} (budget ${env.VERIFICATION_CREDIT_BUDGET})\n`,
  );
  process.stdout.write(`fit_score / tier: deferred to Phase 2 (owner decision 2026-10-23)\n`);

  const stats = await repo.patternStats();
  const byPattern = new Map<string, Record<string, number>>();
  for (const st of stats)
    byPattern.set(st.pattern, { ...(byPattern.get(st.pattern) ?? {}), [st.status]: st.count });
  process.stdout.write(
    `\npattern report (${env.RUN_MODE === "live" ? "real" : "fixture"} results):\n`,
  );
  for (const p of learnedPatternOrder(stats)) {
    const c = byPattern.get(p) ?? {};
    process.stdout.write(
      `  ${pad(p, 11)} safe ${c["safe"] ?? 0} · invalid ${c["invalid"] ?? 0} · catch_all ${c["catch_all"] ?? 0} · risky ${c["risky"] ?? 0} · unknown ${c["unknown"] ?? 0}\n`,
    );
  }
  process.stdout.write(`learned order: ${learnedPatternOrder(stats).join(" > ")}\n\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
