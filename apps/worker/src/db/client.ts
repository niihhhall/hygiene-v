import { neon } from "@neondatabase/serverless";
import { drizzle, type NeonHttpDatabase } from "drizzle-orm/neon-http";
import { DrizzleRepository } from "./drizzle-repository";
import type { Repository } from "./repository";
import * as schema from "./schema";

/**
 * Neon over HTTP — one fetch per query, no connection pool, works in Workers.
 * Create per request/step; it holds no sockets.
 */
export function createNeonDb(databaseUrl: string): NeonHttpDatabase<typeof schema> {
  return drizzle(neon(databaseUrl), { schema });
}

export function createRepository(databaseUrl: string): Repository {
  return new DrizzleRepository(createNeonDb(databaseUrl));
}

/** Cheap connectivity probe for /api/health. */
export async function pingDatabase(
  databaseUrl: string,
): Promise<{ ok: boolean; latencyMs: number }> {
  const started = Date.now();
  try {
    await neon(databaseUrl)`select 1`;
    return { ok: true, latencyMs: Date.now() - started };
  } catch {
    return { ok: false, latencyMs: Date.now() - started };
  }
}
