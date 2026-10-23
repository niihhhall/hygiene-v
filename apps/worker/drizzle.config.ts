import { defineConfig } from "drizzle-kit";

// Runs under Node via drizzle-kit; the worker tsconfig only has Workers types.
declare const process: { env: Record<string, string | undefined> };

// `generate` needs no database. `migrate` reads DATABASE_URL from the environment
// (e.g. `$env:DATABASE_URL = "<neon branch url>"; pnpm db:migrate`).
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env["DATABASE_URL"] ?? "" },
  strict: true,
  verbose: true,
});
