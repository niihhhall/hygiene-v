import { neon } from "@neondatabase/serverless";
import { migrate } from "drizzle-orm/neon-http/migrator";
import { createNeonDb } from "../../src/db/client";
import { DrizzleRepository } from "../../src/db/drizzle-repository";
import type { Repository } from "../../src/db/repository";
import { migrationsFolder, TABLES } from "./pglite";

declare const process: { env: Record<string, string | undefined> };

/**
 * Opt-in only. TEST_DATABASE_URL must point at a DISPOSABLE Neon branch: the harness runs
 * migrations and TRUNCATEs every table between tests. Never point it at real data.
 */
export const testDatabaseUrl = process.env["TEST_DATABASE_URL"];

export async function startNeon(
  url: string,
): Promise<{ repo: Repository; reset: () => Promise<void>; close: () => Promise<void> }> {
  const db = createNeonDb(url);
  await migrate(db, { migrationsFolder: migrationsFolder() });
  const sql = neon(url);
  return {
    repo: new DrizzleRepository(db),
    reset: async () => {
      await sql.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    },
    close: () => Promise.resolve(),
  };
}
