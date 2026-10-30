import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { DrizzleRepository } from "../../src/db/drizzle-repository";
import type { Repository } from "../../src/db/repository";
import * as schema from "../../src/db/schema";

/** Absolute filesystem path of apps/worker/drizzle (works on Windows and POSIX). */
export function migrationsFolder(): string {
  const p = decodeURIComponent(new URL("../../drizzle", import.meta.url).pathname);
  return p.replace(/^\/([A-Za-z]:)/, "$1");
}

export const TABLES = [
  "linkedin_outreach",
  "agent_runs",
  "provider_responses",
  "linkedin_results",
  "email_candidates",
  "leads",
  "csv_imports",
  "provider_health",
];

export interface PgliteHarness {
  repo: Repository;
  /** Empties every table (fast; keeps the migrated schema). */
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

/** In-process Postgres (PGlite) with all Drizzle migrations applied. Start once per file. */
export async function startPglite(): Promise<PgliteHarness> {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: migrationsFolder() });
  return {
    repo: new DrizzleRepository(db),
    reset: async () => {
      await client.exec(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    },
    close: () => client.close(),
  };
}
