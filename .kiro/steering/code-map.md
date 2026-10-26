# Code map — where everything lives

All paths are relative to the repo root. `src/` below means `apps/worker/src/`.

## Request and event flow

```
HTTP ──► src/index.ts ──┬─ /api/inngest ──► Inngest functions (src/inngest/functions)
                        └─ /api/*       ──► Hono API (src/api/app.ts)
Inngest functions ──► runtime-agnostic pipeline cores (src/pipeline) ──► agents + services
CLI scripts (apps/worker/scripts) ──► the same pipeline cores with inlineSteps + MemoryRepository
```

The agents hold the decision logic and make no network calls. Every external call goes through
`services/provider-client.ts`. Agents never call `fetch` directly.

## apps/worker/src

| Path | What it does |
|---|---|
| `index.ts` | Worker entry. Parses env, builds the logger, routes `/api/inngest` vs the API |
| `api/app.ts` | Hono API: bearer auth (fails closed), import-csv, imports/:id, leads list/detail, rerun, manual-email, health. Also has the serializers |
| `inngest/client.ts` | Inngest client, event names, event Zod schemas, event-id builders |
| `inngest/functions/leadHygieneWorkflow.ts` | One run per lead, with per-lead concurrency 1 and a global cap of `HYGIENE_CONCURRENCY`. Also handles `manual-email.submitted` |
| `inngest/functions/csvImportWorkflow.ts` | CSV import workflow, plus `airtableRetrySweep` (cron every 30 min) |
| `pipeline/lead-hygiene.ts` | `runLeadHygiene`. Steps: normalize → linkedin-enrich → email-reconstruct → email-verify (+ Parallel) → persist (next_action) → airtable-sync. Also `mergeNotes` and the skip for not_interested / email_changed |
| `pipeline/csv-import.ts` | `runCsvImport`: parse → validate → normalize → dedupe → upsert → fan-out → summary |
| `pipeline/services.ts` | `buildServices`: the dependency container (repo, chain, providers, fixtures in dry run) |
| `agents/normalizer.agent.ts` | CSV row → NormalizedLead. Names, domains, LinkedIn URL, email mask, country, dedupe |
| `agents/linkedin.agent.ts` | Classifies a Bright Data result as live / not_found / unknown / error. `NOT_FOUND_CODES` |
| `agents/email-reconstruction.agent.ts` | Name patterns × domains, first-initial filter, role flags, `PATTERN_PRIOR` confidence |
| `agents/email-verification.agent.ts` | Runs the chain over candidates: catch-all short-circuit, cross-lead cache, exhaustive / learned_order, promotion rule |
| `agents/hygiene-outcome.agent.ts` | `decideNextAction` rule list |
| `agents/lead-scoring.agent.ts` | Phase 2 placeholder. Not wired in |
| `services/provider-client.ts` | `callProvider`. Logs every call to provider_responses, caches by request hash, returns fixtures in dry run, retries and rate-limits live calls |
| `services/verification-chain.service.ts` | Failover order, provider benching in provider_health, credit budget |
| `services/email-verifiers.service.ts` | Bouncer / Emailable / Kickbox / ZeroBounce specs mapped to safe/risky/invalid/catch_all/unknown |
| `services/brightdata.service.ts` | LinkedIn scrape, snapshot polling, lenient record schema |
| `services/parallel.service.ts` | Parallel.ai Task API email research. Off by default |
| `services/airtable.service.ts` | Upserts system-owned fields in batches of 10, plus the retry sweep |
| `services/csv.service.ts` | RFC 4180 parser and row validation |
| `services/fixtures.ts` | Deterministic dry-run responses in each provider's native format |
| `db/schema.ts` | Drizzle schema, 7 tables: leads, linkedin_results, email_candidates, agent_runs, provider_responses, csv_imports, provider_health |
| `db/repository.ts` | The `Repository` interface (the contract both stores must meet) |
| `db/drizzle-repository.ts` · `db/memory-repository.ts` | Neon/PGlite store and in-memory store. Both are held to the same contract test |
| `db/client.ts` | Neon HTTP client, `createRepository`, `pingDatabase` |
| `lib/env.ts` | Env schema, live-mode requirements, `configurationStatus` |
| `lib/logger.ts` | JSON logger that redacts secrets, masks emails and omits payloads |
| `lib/retry.ts` · `lib/rate-limit.ts` · `lib/errors.ts` · `lib/utils.ts` | Backoff, token bucket, HttpError/TimeoutError/EnvError, clock, sha256, canonical JSON |

## Other places

| Path | What it holds |
|---|---|
| `apps/worker/drizzle/` | SQL migrations, generated from schema.ts. Never edit one that has been applied |
| `apps/worker/scripts/` | `inspect-csv.ts`, `hygiene-sample.ts`, `hygiene-patterns.ts` |
| `apps/worker/test/` | Tests that mirror the src layout. `helpers/` has fake-clock, pglite, fixtures and neon |
| `packages/shared/src/constants` | All status vocabularies, role local parts, country aliases |
| `packages/shared/src/schemas` | Zod enums, CSV row, NormalizedLead, API bodies, provider outcomes |
| `packages/shared/src/utils` | parseEmail, isMaskedLocalPart, isRoleAddress, maskEmailForLog, parseCsvTimestamp |
| `docs/` | Spec, API contracts, DB schema, runbook, constraints, ADRs, Linear↔GitHub guide |
| `tasks/plan.md` | 43-task plan. Source for the Linear issues |
| `scripts/*.ps1` | Linear sync and status scripts (need `LINEAR_API_KEY`) |

## Where to change what

- New status value → `packages/shared/src/constants/statuses.ts`. No migration is needed, because status columns are plain text.
- New column → `db/schema.ts`, then `pnpm db:generate`. Update both repositories and the contract test.
- New provider → a spec or adapter in `services/` that goes through `callProvider`, a fixture in `fixtures.ts`, and its env keys in `lib/env.ts` and `.env.example`.
- Pipeline behavior → `pipeline/lead-hygiene.ts`. Step ids are stable, so don't rename them.
