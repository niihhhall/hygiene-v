/**
 * `pnpm hygiene:founder-search -- --rows 5,26-30` — Google founder search for Airtable rows
 * (Grid view order, 1-based) through the Bright Data SERP zone (MARKEYE-102).
 *
 * Per lead: up to 3 Google searches (see agents/founder-search.agent.ts), at most
 * `--parallel` (default 4) searches at the same time, an empty or cut-off answer is tried
 * again. Prints the scored LinkedIn results and a verdict per lead.
 *
 * Read-only for leads: nothing in Neon or Airtable changes. With DATABASE_URL set, every
 * search is logged to provider_responses and answered from that cache for 7 days, so a
 * rerun costs no credits. Prints names and links of the checked rows only.
 * Env is read from process.env, then apps/worker/.dev.vars (never printed).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  buildFounderQueries,
  rankFounderResults,
  type FounderQueryKind,
  type FounderSearchLead,
  type SearchResult,
} from "../src/agents/founder-search.agent";
import { normalizeName } from "../src/agents/normalizer.agent";
import { createRepository } from "../src/db/client";
import { MemoryRepository } from "../src/db/memory-repository";
import { noopLogger } from "../src/lib/logger";
import { mapWithConcurrency } from "../src/lib/utils";
import type { CallContext } from "../src/services/provider-client";
import { googleSearch } from "../src/services/serp.service";

const MAX_ROWS = 25;

const { values: args } = parseArgs({
  options: {
    rows: { type: "string", default: "26-30" },
    parallel: { type: "string", default: "4" },
  },
});

function loadEnv(): Record<string, string | undefined> {
  const file = resolve(".dev.vars");
  const fromFile = existsSync(file)
    ? Object.fromEntries(
        readFileSync(file, "utf8")
          .split(/\r?\n/)
          .filter((l) => /^[A-Z_]+=/.test(l))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
      )
    : {};
  return { ...fromFile, ...process.env };
}

/** "5,26-30" → [5, 26, 27, 28, 29, 30]. Spaces also separate (PowerShell turns "a,b" into "a b"). */
function parseRows(spec: string): number[] {
  const rows = new Set<number>();
  for (const part of spec
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new Error(`--rows: "${part}" is not a row number or range`);
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    if (a < 1 || b < a) throw new Error(`--rows: "${part}" is not a valid range`);
    for (let r = a; r <= b; r++) rows.add(r);
  }
  const list = [...rows].sort((x, y) => x - y);
  if (!list.length || list.length > MAX_ROWS)
    throw new Error(`--rows must name 1 to ${String(MAX_ROWS)} rows`);
  return list;
}

const AirtablePageSchema = z.object({
  records: z.array(z.object({ fields: z.record(z.string(), z.unknown()) }).loose()),
  offset: z.string().optional(),
});
type Fields = Record<string, unknown>;

async function fetchRows(env: Record<string, string | undefined>, upTo: number): Promise<Fields[]> {
  const { AIRTABLE_API_TOKEN, AIRTABLE_BASE_ID } = env;
  if (!AIRTABLE_API_TOKEN || !AIRTABLE_BASE_ID) throw new Error("Airtable keys are required");
  const table = encodeURIComponent(env["AIRTABLE_TABLE_NAME"] ?? "Leads");
  const rows: Fields[] = [];
  let offset: string | undefined;
  do {
    const q = new URLSearchParams({ pageSize: "100", view: "Grid view" });
    if (offset) q.set("offset", offset);
    const res = await fetch(
      `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${table}?${q.toString()}`,
      {
        headers: { authorization: `Bearer ${AIRTABLE_API_TOKEN}` },
      },
    );
    if (!res.ok) throw new Error(`Airtable returned HTTP ${String(res.status)}`);
    const page = AirtablePageSchema.parse(await res.json());
    rows.push(...page.records.map((r) => r.fields));
    offset = page.offset;
  } while (offset && rows.length < upTo);
  return rows;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

function toLead(f: Fields): FounderSearchLead {
  const name = normalizeName({
    full_name: str(f["full_name"]),
    first_name: str(f["first_name"]),
    middle_name: null,
    last_name: str(f["last_name"]),
  });
  return {
    fullName: name.full,
    firstName: name.first,
    lastName: name.last,
    companyName: str(f["company_name"]),
    companyDomain: str(f["company_domain"]),
    linkedinUrl: str(f["linkedin_url"]),
  };
}

const VERDICT_TEXT = {
  current_link_confirmed: "FOUND: same profile as the current LinkedIn link",
  new_profile_suggested: "FOUND: a different profile (suggestion, check it)",
  needs_review: "CHECK: possible people at the company, none sure",
  not_found: "NOT FOUND",
} as const;

async function main() {
  const env = loadEnv();
  const rowNumbers = parseRows(args.rows);
  const parallel = Number(args.parallel);
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 8)
    throw new Error("--parallel must be 1 to 8");
  const { BRIGHTDATA_API_TOKEN: apiToken, BRIGHTDATA_SERP_ZONE: zone, DATABASE_URL } = env;
  if (!apiToken || !zone)
    throw new Error("BRIGHTDATA_API_TOKEN and BRIGHTDATA_SERP_ZONE are required");

  const started = Date.now();
  const all = await fetchRows(env, Math.max(...rowNumbers));
  const leads = rowNumbers.flatMap((row) => {
    const f = all[row - 1];
    return f ? [{ row, lead: toLead(f) }] : [];
  });

  const ctx: CallContext = {
    repo: DATABASE_URL ? createRepository(DATABASE_URL) : new MemoryRepository(),
    logger: noopLogger,
    mode: "live",
    retry: { maxAttempts: 2 },
  };

  // One flat list of searches, so the parallel limit holds across leads.
  const jobs = leads.flatMap(({ row, lead }) =>
    buildFounderQueries(lead).map((q) => ({ row, ...q })),
  );
  const answers = await mapWithConcurrency(jobs, parallel, async (job) => ({
    ...job,
    search: await googleSearch(job.query, { apiToken, zone }, ctx),
  }));

  let failed = 0;
  let retried = 0;
  let cached = 0;
  const tally: Record<string, number> = {};
  for (const { row, lead } of leads) {
    const mine = answers.filter((a) => a.row === row);
    const batches: { kind: FounderQueryKind; results: SearchResult[] }[] = [];
    let out = `\nrow ${String(row)} | ${lead.fullName ?? "-"} | ${lead.companyName ?? "-"}\n`;
    out += `  current link: ${lead.linkedinUrl ?? "(none)"}\n`;
    if (!mine.length) out += `  no search: company name missing\n`;
    for (const a of mine) {
      if (a.search.attempts > 1) retried++;
      if (a.search.kind === "failed") {
        failed++;
        out += `  ${a.kind}: FAILED (${a.search.reason}, ${String(a.search.attempts)} tries)\n`;
        continue;
      }
      if (a.search.fromCache) cached++;
      const profiles = a.search.results.filter((r) => /linkedin\.com\/in\//i.test(r.link)).length;
      out += `  ${a.kind}: ${String(a.search.results.length)} results, ${String(profiles)} LinkedIn profiles${a.search.attempts > 1 ? `, after ${String(a.search.attempts)} tries` : ""}\n`;
      batches.push({ kind: a.kind, results: a.search.results });
    }
    const outcome = rankFounderResults(lead, batches);
    tally[outcome.verdict] = (tally[outcome.verdict] ?? 0) + 1;
    out += `  => ${VERDICT_TEXT[outcome.verdict]}\n`;
    for (const c of outcome.candidates) {
      out += `     ${c.decision.toUpperCase().padEnd(6)} S=${c.score.toFixed(2)} (N ${c.n.toFixed(2)}, C ${String(c.c)}, T ${String(c.t)}) ${c.name ?? "-"} | ${c.url}\n`;
      out += `            ${c.headline.slice(0, 110)}\n`;
    }
    for (const w of outcome.webSources) out += `     web: ${w.title ?? "-"} | ${w.link}\n`;
    process.stdout.write(out);
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  process.stdout.write(
    `\n${String(leads.length)} leads, ${String(jobs.length)} searches (${String(cached)} from cache, ${String(retried)} needed a retry, ${String(failed)} failed), ${seconds} s\n` +
      `verdicts: ${Object.entries(tally)
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(", ")}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.message.split("\n")[0] ?? "error") : "error"}\n`,
  );
  process.exitCode = 1;
});
