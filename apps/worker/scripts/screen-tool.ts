/**
 * `pnpm tools:screen -- owner/repo [owner/repo ...]` — automatic gates G1 to G3 from
 * docs/TOOL_SCREENING.md for GitHub repositories: license, maintenance, language.
 * The manual gates (no sending, no logged-in LinkedIn, runs in a Worker, no new data sharing,
 * small) are printed as a reminder. Uses GITHUB_TOKEN when set (higher rate limit).
 * Exit code 1 when any repo fails an automatic gate.
 */
import { z } from "zod";

const ALLOWED_LICENSES = new Set([
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "CC0-1.0",
  "Unlicense",
]);
const OK_LANGUAGES = new Set(["TypeScript", "JavaScript"]);
const MAX_AGE_DAYS = 365;

const RepoSchema = z.object({
  full_name: z.string(),
  archived: z.boolean(),
  pushed_at: z.string(),
  language: z.string().nullable(),
  stargazers_count: z.number(),
  license: z.object({ spdx_id: z.string().nullable() }).nullable(),
});

export interface GateResult {
  repo: string;
  license: { ok: boolean; value: string };
  maintained: { ok: boolean; value: string };
  language: { ok: boolean; value: string };
  stars: number;
}

/**
 * How we would use the repo. `code`: install or import it, so the language must be one we
 * run. `data`: vendor only a data file (CSV, JSON). `port`: rewrite its rules in TypeScript.
 * For `data` and `port` the language does not matter; the license still does.
 */
export type UseMode = "code" | "data" | "port";

/**
 * Applies G1 to G3. GitHub omits the language when it cannot detect one, so a repo with no
 * language fails G3 for `code` use; vendoring its data (`data`) or porting it (`port`) passes.
 */
export function screen(
  repo: z.infer<typeof RepoSchema>,
  now: Date,
  use: UseMode = "code",
): GateResult {
  const spdx = repo.license?.spdx_id ?? "none";
  const ageDays = Math.floor((now.getTime() - new Date(repo.pushed_at).getTime()) / 86_400_000);
  const lang = repo.language ?? "data only";
  return {
    repo: repo.full_name,
    license: { ok: ALLOWED_LICENSES.has(spdx), value: spdx },
    maintained: {
      ok: !repo.archived && ageDays <= MAX_AGE_DAYS,
      value: repo.archived ? "archived" : `pushed ${String(ageDays)} days ago`,
    },
    language:
      use === "code"
        ? {
            ok: repo.language !== null && OK_LANGUAGES.has(repo.language),
            value: repo.language ?? "not detected",
          }
        : { ok: true, value: `${lang}, used as ${use}` },
    stars: repo.stargazers_count,
  };
}

async function main() {
  const repos = process.argv.slice(2).filter((a) => a !== "--");
  const usage = "usage: pnpm tools:screen -- owner/repo[:code|:data|:port] ...";
  if (!repos.length) throw new Error(usage);
  // Every argument must be valid: a typo must not be skipped and leave the run "passing".
  const bad = repos.filter((a) => !/^[\w.-]+\/[\w.-]+(?::(?:code|data|port))?$/.test(a));
  if (bad.length) throw new Error(`not a repository argument: ${bad.join(", ")} (${usage})`);
  const headers: Record<string, string> = { accept: "application/vnd.github+json" };
  if (process.env["GITHUB_TOKEN"])
    headers["authorization"] = `Bearer ${process.env["GITHUB_TOKEN"]}`;
  let failed = 0;
  for (const arg of repos) {
    const [name = "", use = "code"] = arg.split(":");
    const res = await fetch(`https://api.github.com/repos/${name}`, { headers });
    if (!res.ok) {
      process.stdout.write(`${name}: GitHub returned HTTP ${String(res.status)}\n`);
      failed++;
      continue;
    }
    const r = screen(RepoSchema.parse(await res.json()), new Date(), use as UseMode);
    const mark = (g: { ok: boolean; value: string }) => `${g.ok ? "pass" : "FAIL"} (${g.value})`;
    const ok = r.license.ok && r.maintained.ok && r.language.ok;
    if (!ok) failed++;
    process.stdout.write(
      `\n${r.repo} (${String(r.stars)} stars): ${ok ? "automatic gates PASS" : "REJECT"}\n` +
        `  G1 license     ${mark(r.license)}\n  G2 maintained  ${mark(r.maintained)}\n  G3 language    ${mark(r.language)}\n`,
    );
  }
  process.stdout.write(
    "\nManual gates (docs/TOOL_SCREENING.md): G4 never sends email · G5 no logged-in LinkedIn · " +
      "G6 runs in a Worker or as an approved CLI step · G7 no new third party gets lead data · G8 small\n",
  );
  if (failed) process.exitCode = 1;
}

if (process.argv[1]?.endsWith("screen-tool.ts")) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : "error"}\n`);
    process.exitCode = 1;
  });
}
