/** Shared helpers for the CLI scripts. Node only (not used by the Worker). */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { neonConfig } from "@neondatabase/serverless";
import { z } from "zod";
import { stripQueryParams } from "../../src/lib/sentry";

/** The private lead list (git-ignored). Paths are relative to apps/worker, where scripts run. */
export const REAL_LEAD_CSV = "../../data/cfo_leads_cleaned.csv";
/** The synthetic list committed for anyone who clones the repo (MARKEYE-99). */
export const SAMPLE_LEAD_CSV = "../../data/sample_leads.csv";

/** The private list when it exists, else the sample, so a fresh clone works without data. */
export function defaultLeadCsv(): string {
  return existsSync(REAL_LEAD_CSV) ? REAL_LEAD_CSV : SAMPLE_LEAD_CSV;
}

/**
 * Neon's HTTP driver sends one fetch per query, and long runs stopped on a single dropped
 * request (import 2026-10-26, run-rows 2026-10-27). Retry only that request, and only when no
 * response arrived (a network error), so a retry never re-runs work the database answered.
 */
export function installNeonFetchRetry(attempts = 4): void {
  const base = globalThis.fetch.bind(globalThis);
  neonConfig.fetchFunction = async (...args: Parameters<typeof fetch>) => {
    for (let i = 1; ; i++) {
      try {
        return await base(...args);
      } catch (error) {
        if (!(error instanceof TypeError) || i >= attempts) throw error;
        process.stderr.write(
          `database request failed (attempt ${String(i)}/${String(attempts)}); retrying\n`,
        );
        await new Promise((r) => setTimeout(r, 1000 * i));
      }
    }
  };
}

/** Error text that is safe to print: no query parameters (they hold lead fields). */
export function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const cause =
    error.cause instanceof Error ? ` (cause: ${stripQueryParams(error.cause.message)})` : "";
  return `${stripQueryParams(error.message)}${cause}`;
}

/**
 * Reads apps/worker/.dev.vars (never printed). Lines are KEY=value; surrounding single or
 * double quotes are removed so a quoted value means the same as an unquoted one.
 */
export function loadDevVars(file = resolve(".dev.vars")): Record<string, string> {
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l))
      .map((l) => {
        const v = l.slice(l.indexOf("=") + 1).trim();
        const unquoted = /^(["'])(.*)\1$/.exec(v)?.[2] ?? v;
        return [l.slice(0, l.indexOf("=")), unquoted];
      }),
  );
}

/**
 * "5,26-30" → [5, 26, 27, 28, 29, 30]. Spaces also separate (PowerShell turns "a,b" into
 * "a b"). Stops as soon as more than `max` rows are named, so a huge range cannot exhaust
 * memory before the limit is checked.
 */
export function parseRows(spec: string | undefined, max: number): number[] {
  if (!spec) throw new Error('--rows is required, for example --rows "1-3,12"');
  const rows = new Set<number>();
  for (const part of spec.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new Error(`--rows: "${part}" is not a row number or range`);
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    if (a < 1 || b < a) throw new Error(`--rows: "${part}" is not a valid range`);
    for (let r = a; r <= b; r++) {
      rows.add(r);
      if (rows.size > max) throw new Error(`--rows: at most ${String(max)} rows at a time`);
    }
  }
  return [...rows].sort((x, y) => x - y);
}

const AirtablePageSchema = z.object({
  records: z.array(z.object({ fields: z.record(z.string(), z.unknown()) }).loose()),
  offset: z.string().optional(),
});

export interface AirtableConfig {
  token: string;
  baseId: string;
  table: string;
  /** View whose row order row numbers follow; default DEFAULT_ROW_VIEW. */
  view?: string;
}

/** The owner's full-table view (renamed from "Grid view" on 2026-11-02, MARKEYE-174). */
export const DEFAULT_ROW_VIEW = "Overall";

/**
 * Field maps of Airtable rows in the order of `cfg.view` (default DEFAULT_ROW_VIEW), reading pages of 100 (Airtable's maximum)
 * until `upTo` rows are loaded or the table ends. Responses are checked with Zod.
 */
export async function fetchAirtableRows(
  cfg: AirtableConfig,
  upTo: number,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let offset: string | undefined;
  do {
    const q = new URLSearchParams({ pageSize: "100", view: cfg.view ?? DEFAULT_ROW_VIEW });
    if (offset) q.set("offset", offset);
    const res = await fetch(
      `https://api.airtable.com/v0/${cfg.baseId}/${encodeURIComponent(cfg.table)}?${q.toString()}`,
      { headers: { authorization: `Bearer ${cfg.token}` } },
    );
    if (!res.ok) throw new Error(`Airtable returned HTTP ${String(res.status)}`);
    const page = AirtablePageSchema.parse(await res.json());
    rows.push(...page.records.map((r) => r.fields));
    offset = page.offset;
  } while (offset && rows.length < upTo);
  return rows;
}
