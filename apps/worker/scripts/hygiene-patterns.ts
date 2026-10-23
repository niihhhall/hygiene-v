/**
 * `pnpm hygiene:patterns` — pattern report from candidates stored in Neon (MARKEYE-68).
 * Shows, per email pattern, how often verification returned each status, and the learned
 * order that `--verify-mode learned_order` will use. Read-only; needs DATABASE_URL.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { learnedPatternOrder } from "../src/agents/email-verification.agent";
import { createRepository } from "../src/db/client";

function databaseUrl(): string | undefined {
  if (process.env["DATABASE_URL"]) return process.env["DATABASE_URL"];
  const file = resolve(".dev.vars");
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .find((l) => l.trim().startsWith("DATABASE_URL="));
  if (!line) return undefined;
  const value = line
    .slice(line.indexOf("=") + 1)
    .trim()
    .replace(/^"(.*)"$/, "$1");
  return value === "" ? undefined : value;
}

async function main() {
  const url = databaseUrl();
  if (!url) throw new Error("DATABASE_URL is required (env or apps/worker/.dev.vars)");
  const stats = await createRepository(url).patternStats();
  const order = learnedPatternOrder(stats);
  const statuses = ["safe", "invalid", "catch_all", "risky", "unknown"] as const;
  process.stdout.write(
    `\n${"pattern".padEnd(12)}${statuses.map((s) => s.padStart(10)).join("")}${"safe rate".padStart(11)}\n`,
  );
  for (const p of order) {
    const row = Object.fromEntries(
      statuses.map((s) => [s, stats.find((x) => x.pattern === p && x.status === s)?.count ?? 0]),
    );
    const decided = (row["safe"] ?? 0) + (row["invalid"] ?? 0) + (row["risky"] ?? 0);
    const rate = decided ? `${Math.round(((row["safe"] ?? 0) / decided) * 100)}%` : "—";
    process.stdout.write(
      `${p.padEnd(12)}${statuses.map((s) => String(row[s]).padStart(10)).join("")}${rate.padStart(11)}\n`,
    );
  }
  process.stdout.write(
    `\nlearned order: ${order.join(" > ")}\n(catch_all and unknown results are excluded from the ranking)\n\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
