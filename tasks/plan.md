# Phase 1 Implementation Plan

Source for the Linear project "Phase 1 – Lead Hygiene & Verification" (team MARKEYE).
Each task = one Linear issue. `Blocks` lists issue numbers in this file. Estimates are
points (1 ≈ ½ day). Labels: `infra`, `db`, `agent`, `provider`, `workflow`, `api`,
`airtable`, `test`, `docs`, `ops`.

## M1 — Foundation

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 1 | Scaffold pnpm monorepo (`apps/worker`, `packages/shared`) with strict TS, ESLint, Prettier, Vitest | infra | 2 | — | `pnpm typecheck/lint/test` run green on empty project; tree matches master prompt |
| 2 | `env.ts`: Zod env schema, `RUN_MODE` default `dry_run`, `.env.example`, `.dev.vars` support | infra | 1 | 1 | Missing required secret in live mode fails fast with a named error; dry run boots with no secrets |
| 3 | `logger.ts` structured JSON logger with secret redaction and email masking | infra | 1 | 1 | Unit test: keys/tokens redacted, `jane@acme.com` → `j***@acme.com` |
| 4 | `retry.ts` (exp backoff + jitter, 429/5xx/timeout, max attempts) and `rate-limit.ts` (token bucket) | infra | 1 | 1 | Unit tests with fake clock: retry counts, no retry on 4xx, bucket throughput |
| 5 | Shared Zod schemas + constants (statuses, enums, CsvLeadRow, NormalizedLead, API bodies) | infra | 2 | 1 | Schemas exported from `packages/shared`; types inferred, no duplicate hand-written types |
| 6 | Drizzle schema for all 7 tables + indexes + constraints; generate initial migration | db | 2 | 5 | Migration applies to an empty Neon branch; matches DATABASE_SCHEMA.md |
| 7 | `db/client.ts` (neon-http) + repository layer with in-memory implementation for tests | db | 2 | 6 | Same repository contract passes against in-memory and Neon (integration test gated by `DATABASE_URL`) |
| 8 | Provider call wrapper: `provider_responses` logging, `request_hash` cache, dry-run fixture switch | provider | 2 | 4, 7 | Second identical call hits cache; dry run never calls `fetch`; secrets absent from stored payload |
| 9 | CI: GitHub Actions running typecheck, lint, test, gitleaks | infra | 1 | 1 | Workflow green on PR |

## M2 — Agents

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 10 | `csv.service.ts`: RFC 4180 parser + row validation with row-numbered issues | agent | 1 | 5 | Tests: quoted commas/newlines, BOM, empty fields → null, invalid row reported not thrown |
| 11 | Normalizer agent: text, domain, LinkedIn, email/mask, country, initial statuses | agent | 2 | 5 | Tests for every rule in spec §6.1; property test: normalize is idempotent |
| 12 | Deduplication (lead_id → LinkedIn → domain+name) | agent | 1 | 11 | Tests for each key order and first-wins |
| 13 | Bright Data adapter (`brightdata.service.ts`) — trigger/poll snapshot, lenient parse | provider | 2 | 8 | Fixture tests; `TODO(confirm-schema)` marks; request id stored |
| 14 | LinkedIn agent: classification + field/signal extraction | agent | 2 | 13 | Tests: 429/999/authwall/timeout → unknown; only explicit not-found → not_found |
| 15 | Email reconstruction agent: patterns, initial filter, role blocklist, confidence | agent | 2 | 11 | Tests: all patterns, `flast` dedupe, diacritics, initial filter, secondary domain |
| 16 | Parallel.ai adapter + high-potential gating | provider | 2 | 8, 15 | Fixture test; candidate added as `parallel`/`pending`; never verified |
| 17 | Verifier adapters ×4 (Bouncer, Emailable, Kickbox, ZeroBounce) with status mapping | provider | 3 | 8 | Each maps fixtures to the 5 statuses + `unavailable` reasons; `TODO(confirm-schema)` marks |
| 18 | Verification chain: failover, cooldown in `provider_health`, budget, catch-all short-circuit | agent | 3 | 17 | Tests: verdict never re-asked; failover on each unavailable reason; budget stop → deferred |
| 19 | Email verification agent: promotion rule + outcome statuses | agent | 2 | 18 | Tests for every row of spec §6.4 outcome table |
| 20 | Lead scoring agent: fit/intent, caps, tier, track, signal, next_action, reasons | agent | 2 | 5 | Tests: role exclusivity, caps, tier boundaries 59/60/79/80, each next_action rule |

## M3 — Workflows & API

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 21 | Inngest client + Worker handler (`/api/inngest`) | workflow | 1 | 2 | Local Inngest dev server discovers both functions |
| 22 | `leadHygieneWorkflow`: 9 steps, concurrency per lead, step retries, agent_runs | workflow | 3 | 14, 16, 19, 20, 21 | Failing step 5 retries only step 5; rerun reuses cached provider responses |
| 23 | `csvImportWorkflow`: csv_imports, parse, validate, dedupe, upsert, fan-out, summary | workflow | 2 | 10, 12, 21 | Summary counts correct on fixture CSV; re-import of same content triggers no duplicates |
| 24 | API: Hono router, bearer auth, error envelope, `import-csv`, `GET /api/imports/:id` | api | 2 | 23 | 401 without token; 413 over 5 MB; 202 with import_id |
| 25 | API: `GET /api/leads` (filters, pagination) and `GET /api/leads/:leadId` | api | 2 | 7 | 422 on bad enum; pagination math tested |
| 26 | API: `rerun` and `manual-email` | api | 1 | 22 | Manual email added as `manual` candidate and verified |
| 27 | API: `GET /api/health` (public minimal, authenticated full) | api | 1 | 18, 21 | Never returns secret values; reports mode, DB, chain state, budget |

## M4 — Airtable sync

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 28 | `airtable.service.ts`: upsert on lead_id, batches of 10, system-owned fields only | airtable | 2 | 8 | Fixture test: reviewer fields never in payload; 429 retried |
| 29 | Wire non-fatal sync step + `airtableRetrySweep` cron | airtable | 1 | 22, 28 | Airtable failure leaves workflow succeeded and status `failed`; sweep retries |

## M5 — Testing & 10-lead dry run

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 30 | Dry-run fixtures for Bright Data, Parallel, 4 verifiers (deterministic per input) | test | 1 | 13, 16, 17 | Same input → same fixture; covers live/unknown/not_found and all 5 verdicts |
| 31 | `pnpm hygiene:sample --limit N --mode dry_run` script with summary table and `--explain` | test | 2 | 22, 30 | Prints the 10 required fields per lead; runs without DB or network |
| 32 | Idempotency integration test (sample twice → identical, no duplicate rows) | test | 1 | 31 | Passes in CI with in-memory repository |
| 33 | Coverage thresholds per CONSTRAINTS.md | test | 1 | 20, 19 | `vitest --coverage` enforces thresholds |
| 34 | Run 10-lead dry run and post results for review | ops | 1 | 31, 32 | Output shared; human approval recorded on the issue |
| 35 | README: local setup + deployment | docs | 1 | 31 | Fresh clone → dry run following README only |

## M6 — Live enablement (after approval of #34)

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 36 | Collect secrets; set Wrangler secrets; create Neon prod branch; Airtable base + fields | ops | 1 | 34 | `/api/health` all configured |
| 37 | Confirm live response schemas (Bright Data, Parallel, 4 verifiers); resolve `TODO(confirm-schema)` | provider | 2 | 36 | No `TODO(confirm-schema)` left; fixtures updated from real samples (PII scrubbed) |
| 38 | Deploy Worker + register Inngest app | ops | 1 | 36 | Production health ok |
| 39 | Live run: 10 leads, review results and credit usage | ops | 1 | 37, 38 | Results reviewed; credits used vs estimate recorded |
| 40 | Full run: 243 leads, review queue in Airtable | ops | 1 | 39 | All leads have a next_action; failures triaged per runbook |

Total: 40 issues, ~64 points.
