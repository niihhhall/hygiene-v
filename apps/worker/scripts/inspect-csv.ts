/**
 * `pnpm hygiene:inspect [path]` — parse, validate, normalize and dedupe a lead CSV and print
 * AGGREGATE counts only (no names, emails or URLs), so output is safe to paste anywhere.
 * Makes no network calls and writes nothing.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { deduplicate, normalizeLead } from "../src/agents/normalizer.agent";
import { parseLeadCsv } from "../src/services/csv.service";
import { defaultLeadCsv } from "./lib/cli";

const path = resolve(process.argv[2] ?? defaultLeadCsv());
const csv = parseLeadCsv(readFileSync(path, "utf8"));
const normalized = csv.valid.map((v) => normalizeLead(v.row));
const { unique, duplicates } = deduplicate(normalized);

const tally = <T>(items: readonly T[], key: (t: T) => string | null) =>
  Object.fromEntries(
    [
      ...items.reduce(
        (m, t) => m.set(key(t) ?? "(null)", (m.get(key(t) ?? "(null)") ?? 0) + 1),
        new Map<string, number>(),
      ),
    ].sort((a, b) => b[1] - a[1]),
  );

// Notes are categorized by their fixed prefix so no lead data is printed.
const noteKinds = normalized.flatMap((l) =>
  (l.notes ?? "")
    .split("; ")
    .filter(Boolean)
    .map((n) => n.replace(/"[^"]*"/g, '"…"')),
);

const report = {
  file: path.split(/[\\/]/).slice(-2).join("/"),
  total_rows: csv.totalRows,
  valid_rows: csv.valid.length,
  invalid_rows: csv.invalid.map((r) => ({
    row_number: r.row_number,
    issues: r.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
  })),
  duplicates: duplicates.map((d) => ({ matched_on: d.matchedOn })),
  unique_leads: unique.length,
  email_status: tally(unique, (l) => l.email_status),
  linkedin_status: tally(unique, (l) => l.linkedin_status),
  country: tally(unique, (l) => l.country),
  campaign_status: tally(unique, (l) => l.campaign_status),
  has_first_and_last_name: unique.filter((l) => l.first_name && l.last_name).length,
  first_initial_matches_first_name: unique.filter(
    (l) => l.email_first_initial && l.first_name?.toLowerCase().startsWith(l.email_first_initial),
  ).length,
  first_initial_matches_last_name_only: unique.filter(
    (l) =>
      l.email_first_initial &&
      !l.first_name?.toLowerCase().startsWith(l.email_first_initial) &&
      l.last_name?.toLowerCase().startsWith(l.email_first_initial),
  ).length,
  email_domain_differs_from_company_domain: unique.filter(
    (l) => l.email_domain && l.company_domain && l.email_domain !== l.company_domain,
  ).length,
  normalization_notes: tally(noteKinds, (n) => n),
};

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
