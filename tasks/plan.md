# Phase 1 Implementation Plan (v2 — hygiene only)

Source for the Linear project "Phase 1 – Lead Hygiene & Verification" (team MARKEYE).
Each task = one Linear issue (identifier linked at the start of the task cell). `Blocked by` lists
task numbers in this file. Estimates are points (1 ≈ ½ day).

Scope: normalize → LinkedIn check → email reconstruction → email verification (calibrate on
10, then learned order) → hygiene next_action → Neon → Airtable. Scoring is deferred
(docs/PHASE_2_SCORING_NOTES.md).

## M1 — Foundation

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 1 | [MARKEYE-36](https://linear.app/markeye/issue/MARKEYE-36/scaffold-pnpm-monorepo-appsworker-packagesshared-with-strict-ts-eslint) Scaffold pnpm monorepo (`apps/worker`, `packages/shared`) with strict TS, ESLint, Prettier, Vitest | infra | 2 | — | `pnpm typecheck/lint/test` green on empty project; tree matches master prompt |
| 2 | [MARKEYE-37](https://linear.app/markeye/issue/MARKEYE-37/envts-zod-env-schema-run-mode-default-dry-run-envexample-devvars) `env.ts`: Zod env schema, `RUN_MODE` default `dry_run`, `.env.example`, `.dev.vars` support | infra | 1 | 1 | Live mode with a missing secret fails fast naming it; dry run boots with no secrets |
| 3 | [MARKEYE-38](https://linear.app/markeye/issue/MARKEYE-38/loggerts-structured-json-logger-with-secret-redaction-and-email) `logger.ts`: structured JSON logger with secret redaction and email masking | infra | 1 | 1 | Unit test: tokens redacted; `jane@acme.com` → `j***@acme.com` |
| 4 | [MARKEYE-39](https://linear.app/markeye/issue/MARKEYE-39/retryts-exp-backoff-jitter-on-4295xxtimeout-max-attempts-and-rate) `retry.ts` (exp backoff + jitter on 429/5xx/timeout, max attempts) and `rate-limit.ts` (token bucket) | infra | 1 | 1 | Fake-clock tests: retry counts, no retry on other 4xx, bucket throughput |
| 5 | [MARKEYE-40](https://linear.app/markeye/issue/MARKEYE-40/shared-zod-schemas-constants-statuses-csvleadrow-normalizedlead-api) Shared Zod schemas + constants (statuses, CsvLeadRow, NormalizedLead, API bodies, provider outcomes) | infra | 2 | 1 | Types inferred from schemas; no duplicated hand-written types |
| 6 | [MARKEYE-41](https://linear.app/markeye/issue/MARKEYE-41/drizzle-schema-for-all-7-tables-indexes-constraints-initial-migration) Drizzle schema for all 7 tables + indexes + constraints; initial migration | db | 2 | 5 | Migration applies to an empty Neon branch; matches DATABASE_SCHEMA.md |
| 7 | [MARKEYE-42](https://linear.app/markeye/issue/MARKEYE-42/dbclientts-neon-http-repository-layer-with-in-memory-implementation) `db/client.ts` (neon-http) + repository layer with in-memory implementation | db | 2 | 6 | Same repository contract tests pass on in-memory and Neon (gated by `DATABASE_URL`) |
| 8 | [MARKEYE-43](https://linear.app/markeye/issue/MARKEYE-43/provider-call-wrapper-provider-responses-logging-request-hash-cache) Provider call wrapper: `provider_responses` logging, `request_hash` cache, dry-run fixture switch | provider | 2 | 4, 7 | Identical second call hits cache; dry run never calls `fetch`; no secrets stored |
| 9 | [MARKEYE-44](https://linear.app/markeye/issue/MARKEYE-44/ci-github-actions-typecheck-lint-test-gitleaks) CI: GitHub Actions typecheck, lint, test, gitleaks | infra | 1 | 1 | Workflow green on PR |

## M2 — Hygiene agents

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 10 | [MARKEYE-45](https://linear.app/markeye/issue/MARKEYE-45/csvservicets-rfc-4180-parser-row-validation-with-row-numbered-issues) `csv.service.ts`: RFC 4180 parser + row validation with row-numbered issues | agent | 1 | 5 | Tests: quoted commas/newlines, BOM, empty → null, invalid row reported not thrown |
| 11 | [MARKEYE-46](https://linear.app/markeye/issue/MARKEYE-46/normalizer-agent-text-domain-linkedin-emailmask-country-initial) Normalizer agent: text, domain, LinkedIn, email/mask, country, initial statuses | agent | 2 | 5 | Tests for every rule in spec §6.1; normalize is idempotent |
| 12 | [MARKEYE-47](https://linear.app/markeye/issue/MARKEYE-47/deduplication-lead-id-linkedin-url-domain-name) Deduplication (lead_id → LinkedIn URL → domain + name) | agent | 1 | 11 | Tests for each key and first-wins |
| 13 | [MARKEYE-48](https://linear.app/markeye/issue/MARKEYE-48/bright-data-adapter-triggerpoll-snapshot-lenient-parse-request-id) Bright Data adapter — trigger/poll snapshot, lenient parse, request id stored | provider | 2 | 8 | Fixture tests; `TODO(confirm-schema)` marks |
| 14 | [MARKEYE-49](https://linear.app/markeye/issue/MARKEYE-49/linkedin-agent-classification-field-extraction) LinkedIn agent: classification + field extraction | agent | 2 | 13 | 429/999/authwall/timeout → unknown; only explicit not-found → not_found |
| 15 | [MARKEYE-50](https://linear.app/markeye/issue/MARKEYE-50/email-reconstruction-agent-patterns-initial-filter-role-blocklist) Email reconstruction agent: patterns, initial filter, role blocklist, confidence | agent | 2 | 11 | Tests: all patterns, `flast` dedupe, diacritics, initial filter, secondary domain |
| 16 | [MARKEYE-51](https://linear.app/markeye/issue/MARKEYE-51/parallelai-adapter-as-disabled-by-default-fallback) Parallel.ai adapter as disabled-by-default fallback | provider | 1 | 8, 15 | Only runs when `PARALLEL_ENABLED` and no safe pattern candidate; result is `pending` |
| 17 | [MARKEYE-52](https://linear.app/markeye/issue/MARKEYE-52/verifier-adapters-4-bouncer-emailable-kickbox-zerobounce-with-status) Verifier adapters ×4 (Bouncer, Emailable, Kickbox, ZeroBounce) with status mapping | provider | 3 | 8 | Each maps fixtures to 5 statuses + `unavailable` reasons; `TODO(confirm-schema)` marks |
| 18 | [MARKEYE-53](https://linear.app/markeye/issue/MARKEYE-53/verification-chain-failover-cooldown-in-provider-health-budget-catch) Verification chain: failover, cooldown in `provider_health`, budget, catch-all short-circuit | agent | 3 | 17 | Verdict never re-asked; failover per unavailable reason; budget stop → deferred |
| 19 | [MARKEYE-54](https://linear.app/markeye/issue/MARKEYE-54/email-verification-agent-promotion-rule-outcome-statuses) Email verification agent: promotion rule + outcome statuses | agent | 2 | 18 | Tests for every row of spec §6.4 outcome table |
| 20 | [MARKEYE-55](https://linear.app/markeye/issue/MARKEYE-55/verify-modes-exhaustive-calibration-and-learned-order-stop-at-first) Verify modes: `exhaustive` (calibration) and `learned_order` (stop at first safe) | agent | 2 | 19 | Learned order ranks patterns by calibration safe-rate; early-stop recorded in notes |
| 21 | [MARKEYE-56](https://linear.app/markeye/issue/MARKEYE-56/hygiene-outcome-rules-next-action-lead-scoringagentts-placeholder-not) Hygiene outcome rules → `next_action`; `lead-scoring.agent.ts` placeholder (not wired) | agent | 1 | 14, 19 | Tests for each rule in spec §6.5; score columns stay null |

## M3 — Workflows & API

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 22 | [MARKEYE-57](https://linear.app/markeye/issue/MARKEYE-57/inngest-client-worker-handler-apiinngest) Inngest client + Worker handler (`/api/inngest`) | workflow | 1 | 2 | Local Inngest dev server discovers functions |
| 23 | [MARKEYE-58](https://linear.app/markeye/issue/MARKEYE-58/leadhygieneworkflow-steps-concurrency-per-lead-step-retries-agent-runs) `leadHygieneWorkflow`: steps, concurrency per lead, step retries, agent_runs | workflow | 3 | 14, 16, 20, 21, 22 | Failing verify step retries only that step; rerun reuses cached provider responses |
| 24 | [MARKEYE-59](https://linear.app/markeye/issue/MARKEYE-59/csvimportworkflow-csv-imports-parse-validate-dedupe-upsert-fan-out) `csvImportWorkflow`: csv_imports, parse, validate, dedupe, upsert, fan-out, summary | workflow | 2 | 10, 12, 22 | Correct summary on fixture CSV; re-import of same content creates no duplicates |
| 25 | [MARKEYE-60](https://linear.app/markeye/issue/MARKEYE-60/api-router-bearer-auth-error-envelope-import-csv-get-apiimportsid) API: router, bearer auth, error envelope, `import-csv`, `GET /api/imports/:id` | api | 2 | 24 | 401 without token; 413 over 5 MB; 202 with import_id |
| 26 | [MARKEYE-61](https://linear.app/markeye/issue/MARKEYE-61/api-get-apileads-filters-pagination-and-get-apileadsleadid) API: `GET /api/leads` (filters, pagination) and `GET /api/leads/:leadId` | api | 2 | 7 | 422 on bad enum; pagination tested |
| 27 | [MARKEYE-62](https://linear.app/markeye/issue/MARKEYE-62/api-rerun-and-manual-email) API: `rerun` and `manual-email` | api | 1 | 23 | Manual email added as `manual` candidate and verified |
| 28 | [MARKEYE-63](https://linear.app/markeye/issue/MARKEYE-63/api-get-apihealth-public-minimal-authenticated-full) API: `GET /api/health` (public minimal, authenticated full) | api | 1 | 18, 22 | No secret values; reports mode, DB, chain state, budget |

## M4 — Airtable sync

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 29 | [MARKEYE-64](https://linear.app/markeye/issue/MARKEYE-64/airtableservicets-upsert-on-lead-id-batches-of-10-system-owned-fields) `airtable.service.ts`: upsert on lead_id, batches of 10, system-owned fields only | airtable | 2 | 8 | Reviewer fields never in payload; 429 retried |
| 30 | [MARKEYE-65](https://linear.app/markeye/issue/MARKEYE-65/non-fatal-sync-step-airtableretrysweep-cron) Non-fatal sync step + `airtableRetrySweep` cron | airtable | 1 | 23, 29 | Airtable failure leaves workflow succeeded, status `failed`; sweep retries |

## M5 — Testing & 10-lead dry run

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 31 | [MARKEYE-66](https://linear.app/markeye/issue/MARKEYE-66/dry-run-fixtures-bright-data-parallel-4-verifiers-deterministic-per) Dry-run fixtures: Bright Data, Parallel, 4 verifiers (deterministic per input) | test | 1 | 13, 16, 17 | Same input → same fixture; covers every status |
| 32 | [MARKEYE-67](https://linear.app/markeye/issue/MARKEYE-67/pnpm-hygienesample-limit-n-mode-dry-runlive-with-summary-table) `pnpm hygiene:sample --limit N --mode <dry_run/live>` with summary table | test | 2 | 23, 31 | Prints required fields per lead; dry run needs no DB or network |
| 33 | [MARKEYE-68](https://linear.app/markeye/issue/MARKEYE-68/pnpm-hygienepatterns-pattern-report-safeinvalidcatch-all-per-pattern) `pnpm hygiene:patterns` pattern report (safe/invalid/catch-all per pattern) | test | 1 | 20 | Report reproducible from stored candidates |
| 34 | [MARKEYE-69](https://linear.app/markeye/issue/MARKEYE-69/idempotency-integration-test-sample-twice-identical-no-duplicate-rows) Idempotency integration test (sample twice → identical, no duplicate rows) | test | 1 | 32 | Passes in CI |
| 35 | [MARKEYE-70](https://linear.app/markeye/issue/MARKEYE-70/coverage-thresholds-per-constraintsmd) Coverage thresholds per CONSTRAINTS.md | test | 1 | 21 | `vitest --coverage` enforces thresholds |
| 36 | [MARKEYE-71](https://linear.app/markeye/issue/MARKEYE-71/gate-run-10-lead-dry-run-post-results-for-approval) **Gate:** run 10-lead dry run, post results for approval | ops | 1 | 32, 34 | Output posted; approval recorded on the issue |
| 37 | [MARKEYE-72](https://linear.app/markeye/issue/MARKEYE-72/readme-local-setup-deployment) README: local setup + deployment | docs | 1 | 32 | Fresh clone → dry run following README only |

## M6 — Live calibration & rollout

| # | Task | Labels | Est | Blocked by | Acceptance criteria |
|---|---|---|---|---|---|
| 38 | [MARKEYE-73](https://linear.app/markeye/issue/MARKEYE-73/collect-secrets-wrangler-secrets-neon-prod-branch-airtable-base-fields) Collect secrets; Wrangler secrets; Neon prod branch; Airtable base + fields | ops | 1 | 36 | `/api/health` all configured |
| 39 | [MARKEYE-74](https://linear.app/markeye/issue/MARKEYE-74/confirm-live-response-schemas-bright-data-4-verifiers-parallel-resolve) Confirm live response schemas (Bright Data, 4 verifiers, Parallel); resolve `TODO(confirm-schema)` | provider | 2 | 38 | No TODOs left; fixtures refreshed from scrubbed real samples |
| 40 | [MARKEYE-75](https://linear.app/markeye/issue/MARKEYE-75/deploy-worker-register-inngest-app) Deploy Worker + register Inngest app | ops | 1 | 38 | Production health ok |
| 41 | [MARKEYE-76](https://linear.app/markeye/issue/MARKEYE-76/gate-live-calibration-10-leads-exhaustive) **Gate:** live calibration — 10 leads, `exhaustive` | ops | 1 | 39, 40 | Results + credits used posted for review |
| 42 | [MARKEYE-77](https://linear.app/markeye/issue/MARKEYE-77/gate-pattern-report-review-decide-learned-order-and-whether-to-enable) **Gate:** pattern report review; decide learned order and whether to enable Parallel | ops | 1 | 33, 41 | Decision recorded on the issue |
| 43 | [MARKEYE-78](https://linear.app/markeye/issue/MARKEYE-78/run-remaining-233-leads-in-learned-order-review-queue-in-airtable) Run remaining 233 leads in `learned_order`; review queue in Airtable | ops | 1 | 42 | Every lead has a next_action; credits within budget; failures triaged |

Total: 43 issues, ~66 points.
