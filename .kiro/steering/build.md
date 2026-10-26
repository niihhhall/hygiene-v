# Build — stack, commands, environment, deploy

## Stack

- pnpm 10 monorepo (`pnpm@10.33.0`), Node ≥ 20.19, ESM, TypeScript 6 strict
  (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).
- Runtime: Cloudflare Worker (`apps/worker`, `wrangler.toml`, `nodejs_compat`).
- HTTP: Hono. Workflows: Inngest v4 (`inngest/cloudflare`). Validation: Zod 4.
- DB: Neon Postgres over HTTP (`@neondatabase/serverless`) + Drizzle ORM; tests use PGlite
  (in-process Postgres) and an in-memory repository. No Docker needed.
- Tests: Vitest 5 projects (`apps/*`, `packages/*`), v8 coverage. Lint: ESLint 10 +
  typescript-eslint strictTypeChecked. Format: Prettier.
- Dependencies are pinned to exact versions. Keep it that way.

## Commands (repo root)

| Goal | Command |
|---|---|
| Install | `pnpm install` |
| Full gate (run before every commit) | `pnpm check` = typecheck + lint + format:check + test |
| Coverage (what CI runs) | `pnpm test:coverage` |
| Fix lint / format | `pnpm lint:fix` · `pnpm format` |
| CSV counts only (no PII printed) | `pnpm hygiene:inspect` |
| 10-lead dry run, no network, no DB | `pnpm hygiene:sample -- --limit 10 --mode dry_run` |
| Calibration set view | `... --masked-only --details` |
| Live calibration (needs Neon + keys) | `pnpm hygiene:sample -- --limit 10 --mode live --verify-mode exhaustive --masked-only --persist` |
| Pattern report from Neon | `pnpm hygiene:patterns` |
| DB migration | `pnpm db:generate` (from schema.ts) · `pnpm db:migrate` (needs `DATABASE_URL`) |
| Local Worker | `pnpm dev` (wrangler on :8787) + `npx inngest-cli@latest dev -u http://localhost:8787/api/inngest` |

`pnpm dev` and the Inngest dev server are long-running: ask the user to start them.
Baseline on 2026-10-26: `pnpm check` green, 19 test files, 401 tests.

## Environment

- Contract: `apps/worker/src/lib/env.ts` (Zod). Template: `.env.example`.
- Local secrets file: `apps/worker/.dev.vars` (git-ignored). Wrangler and the scripts read it.
  Never print values from it; refer to keys by name.
- `RUN_MODE=dry_run` is the default; `live` requires API_TOKEN, DATABASE_URL,
  INNGEST_EVENT_KEY, INNGEST_SIGNING_KEY, BRIGHTDATA_API_TOKEN, BRIGHTDATA_DATASET_ID and at
  least one verifier key. Verifiers without a key are dropped from the chain in live mode.
- Linear scripts (`scripts/linear-sync.ps1`, `scripts/linear-status.ps1`) read
  `$env:LINEAR_API_KEY` from the shell, not from `.dev.vars`.

## CI (`.github/workflows/ci.yml`)

On push to main and every PR: install --frozen-lockfile, typecheck, lint, format:check,
`test:coverage` with thresholds, plus a gitleaks secret scan over full history.

## Deploy

`cd apps/worker` → `npx wrangler secret put <NAME>` for every secret → `npx wrangler deploy`
→ register `https://<worker>.workers.dev/api/inngest` in Inngest Cloud → check
`GET /api/health` with the bearer token. Production deploys and live runs need the owner's
explicit go-ahead.
