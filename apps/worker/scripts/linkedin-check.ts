/**
 * `pnpm hygiene:linkedin-check -- --from 26 --to 30` â€” checks the LinkedIn links of a range
 * of Airtable rows (Overall view order, 1-based), one step at a time:
 *
 *   1. format: https://www.linkedin.com/in/{slug}, no query or tracking parts
 *   2. plain open: requests the page without logging in (LinkedIn usually blocks this)
 *   3. Bright Data open: reads the public profile (1 free credit per profile; reruns within
 *      30 days are served from the cache and cost nothing)
 *   4. match: profile name and company against the row
 *
 * Read-only for leads: it changes nothing in Neon or Airtable except the provider log that
 * every Bright Data call writes. Prints names and links of the checked rows only.
 * Env is read from process.env, then apps/worker/.dev.vars (never printed).
 */
import { parseArgs } from "node:util";
import { companyMatch, nameScore } from "../src/agents/founder-search.agent";
import { classifyLinkedIn } from "../src/agents/linkedin.agent";
import { normalizeLinkedInUrl } from "../src/agents/normalizer.agent";
import { createRepository } from "../src/db/client";
import { noopLogger } from "../src/lib/logger";
import { lookupLinkedInProfile } from "../src/services/brightdata.service";
import { fetchAirtableRows, loadDevVars } from "./lib/cli";

const { values: args } = parseArgs({
  options: {
    from: { type: "string", default: "26" },
    to: { type: "string", default: "30" },
    "no-brightdata": { type: "boolean", default: false },
  },
});

interface AirtableRow {
  fields: Record<string, unknown>;
}

const str = (v: unknown) => (typeof v === "string" ? v : null);

async function main() {
  const env: Record<string, string | undefined> = { ...loadDevVars(), ...process.env };
  const from = Number(args.from);
  const to = Number(args.to);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to - from > 24)
    throw new Error("--from and --to must be row numbers, at most 25 rows at a time");
  const {
    AIRTABLE_API_TOKEN,
    AIRTABLE_BASE_ID,
    DATABASE_URL,
    BRIGHTDATA_API_TOKEN,
    BRIGHTDATA_DATASET_ID,
  } = env;
  if (!AIRTABLE_API_TOKEN || !AIRTABLE_BASE_ID) throw new Error("Airtable keys are required");

  const rows: AirtableRow[] = (
    await fetchAirtableRows(
      {
        token: AIRTABLE_API_TOKEN,
        baseId: AIRTABLE_BASE_ID,
        table: env["AIRTABLE_TABLE_NAME"] ?? "Leads",
      },
      to,
    )
  )
    .slice(from - 1, to)
    .map((fields) => ({ fields }));

  const bd =
    !args["no-brightdata"] && DATABASE_URL && BRIGHTDATA_API_TOKEN && BRIGHTDATA_DATASET_ID
      ? {
          repo: createRepository(DATABASE_URL),
          apiToken: BRIGHTDATA_API_TOKEN,
          datasetId: BRIGHTDATA_DATASET_ID,
        }
      : null;
  // All rows at the same time (each Bright Data lookup takes 15 to 60 s); print in row order.
  const reports = await Promise.all(rows.map((r, i) => checkRow(r, from + i, bd)));
  for (const rep of reports) process.stdout.write(rep.text);
  const ok = reports.filter((rep) => rep.pass).length;
  process.stdout.write(
    `\n${ok} of ${rows.length} rows: profile opens and matches name and company\n`,
  );
}

async function checkRow(
  r: AirtableRow,
  rowNumber: number,
  bd: { repo: ReturnType<typeof createRepository>; apiToken: string; datasetId: string } | null,
): Promise<{ text: string; pass: boolean }> {
  let out = "";
  const write = (s: string) => {
    out += s;
  };
  const f = r.fields;
  const name = str(f["full_name"]);
  const company = str(f["company_name"]);
  const domain = str(f["company_domain"]);
  const url = str(f["linkedin_url"]);
  write(`\nrow ${rowNumber} | ${name ?? "-"} | ${company ?? "-"}\n`);

  // 1. format
  const norm = normalizeLinkedInUrl(url);
  const canonical = !!norm && url === norm.url;
  write(
    `  1 format:      ${norm ? "ok" : "BAD"}${norm && !canonical ? " (works, but not in canonical form)" : ""}  ${url ?? "(no link)"}\n`,
  );
  if (!norm) return { text: out, pass: false };

  // 2. plain open, no login
  try {
    const plain = await fetch(norm.url, { redirect: "manual" });
    const where = plain.headers.get("location") ?? "";
    const label =
      plain.status === 200
        ? "page returned"
        : plain.status === 999
          ? "blocked by LinkedIn (999)"
          : /authwall|login|signup/i.test(where)
            ? "redirected to the login wall"
            : `HTTP ${plain.status}`;
    write(`  2 plain open:  ${label}\n`);
  } catch {
    write(`  2 plain open:  network error\n`);
  }

  // 3. Bright Data open
  if (!bd) {
    write(`  3 Bright Data: skipped\n`);
    return { text: out, pass: false };
  }
  const lookup = await lookupLinkedInProfile(
    norm.url,
    { apiToken: bd.apiToken, datasetId: bd.datasetId },
    { repo: bd.repo, logger: noopLogger, mode: "live", retry: { maxAttempts: 2 } },
  );
  const c = classifyLinkedIn(lookup);
  const cached = lookup.kind === "records" && lookup.fromCache ? ", from cache" : "";
  write(`  3 Bright Data: ${c.status}${c.reason ? ` (${c.reason})` : ""}${cached}\n`);
  if (c.status !== "linkedin_live" || !c.profile) return { text: out, pass: false };

  // 4. match
  const n = nameScore(name, c.profile.fullName);
  const top = companyMatch(
    company,
    domain,
    `${c.profile.currentCompany ?? ""} ${c.profile.currentTitle ?? ""}`,
  );
  // Founders often list another job as "current company" and name their own firm in the
  // About text ("Founder of X"), so the About text also counts as a company match.
  const about = c.profile.intentSignals
    .filter((s) => s.type === "about")
    .map((s) => s.text)
    .join(" ");
  const inAbout = !top && companyMatch(company, domain, about);
  const co = top || inAbout;
  const pass = n >= 0.5 && co;
  write(
    `  4 match:       ${pass ? "PASS" : "CHECK"}  name ${n.toFixed(2)} (profile: ${c.profile.fullName ?? "-"}) | company ${top ? "yes" : inAbout ? "yes, in About" : "no"} (profile: ${c.profile.currentCompany ?? "-"}${c.profile.currentTitle ? `, ${c.profile.currentTitle}` : ""})\n`,
  );
  return { text: out, pass };
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message.split("\n")[0] : "error"}\n`);
  process.exitCode = 1;
});
