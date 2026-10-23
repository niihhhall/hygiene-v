# Phase 1 Spec — Lead Hygiene & Verification

Status: Draft v1 (2026-10-23) · Owner: Nihal Mishra · Linear project: Phase 1 – Lead Hygiene & Verification

## 1. Objective

Turn `data/cfo_leads_cleaned.csv` (243 leads: fractional CFOs, CPA firm owners/partners,
bookkeeping firm owners) into a hygiene-ready list in which every lead has:

- normalized, validated fields
- a LinkedIn existence result
- reconstructed email candidates, each verified by a verification provider
- at most one `verified_email`, promoted only under the rules in §6.4
- an ICP fit score, an intent score, a tier and a next action

Neon Postgres is the source of truth. Airtable is the review dashboard and receives
review-ready fields only.

### Out of scope (Phase 1)

Sending email, sequences, copywriting, reply classification, CRM sync, meeting booking,
campaign orchestration. No code path in this repo may send an email.

## 2. Input data profile

Measured from the CSV on 2026-10-23. The numbers are aggregates only; the file itself is
git-ignored PII.

| Fact | Value | Design consequence |
|---|---|---|
| Rows | 243, no duplicate `lead_id` | Dedup still runs (LinkedIn URL, domain + name) |
| Masked emails | 234, all shaped `x****@domain` (4 stars) | Mask hides local-part length; only the first initial is usable |
| Full emails | 9 | Verified directly; no reconstruction |
| First initial = first name's initial | 239 / 243 | Candidates starting with the last name are mostly filtered out (§6.3) |
| `email_domain` = `company_domain` | 205 / 243 | The masked email's domain is the primary domain; company domain is secondary |
| Distinct email domains | 243 | Leads do not share domains, so the domain-level cache saves nothing across leads, only within one lead |
| LinkedIn URL present | 242, all already `https://www.linkedin.com/in/{slug}` | Normalizer still enforces the form |
| Country | 243 × `US` | +5 US points for everyone |
| Prior replies > 0 | 9 (hot_lead 2, not_interested 3, out_of_office 3, email_changed 1) | Only `hot_lead` counts as a positive reply (§6.5) |
| Title or company says CFO / CPA / bookkeeping | 77; the other 166 say only Founder/Owner/etc. | Most leads are `campaign_track = unclear` until LinkedIn enrichment adds detail |

## 3. Architecture

```
POST /api/leads/import-csv ──► csv_imports row ──► event leads/csv.import.requested
                                                       │
                                            csvImportWorkflow (Inngest)
                                  parse → Zod validate → normalize → dedupe → upsert
                                                       │ fan-out: one event per valid lead
                                                       ▼
                                  leadHygieneWorkflow (Inngest, one run per lead)
   normalize → LinkedIn check (Bright Data) → reconstruct candidates (+ Parallel for high-potential)
          → verify candidates (provider chain) → score → tier + next action → persist → Airtable sync
```

- Runtime: Cloudflare Worker (Hono router) serving the API and the Inngest handler
  (`inngest/cloudflare`).
- Database: Neon over HTTP (`@neondatabase/serverless` + Drizzle `neon-http`).
- Every external call goes through a provider adapter under `apps/worker/src/services/`.
  The agents call adapters, never `fetch` directly.
- The agents are pure decision logic that receives injected dependencies
  (`providers`, `repo`, `clock`, `logger`). The Inngest workflow wraps each agent in a
  `step.run`. The same agents run in the local dry-run script with mocked providers and an
  in-memory repository.

## 4. Run modes

| Mode | Env | Behavior |
|---|---|---|
| `live` | `RUN_MODE=live` | Real provider calls. Requires all provider secrets |
| `dry_run` | `RUN_MODE=dry_run` | No paid API calls. Providers are replaced by deterministic fixtures; results are written with `provider = '<name>:dry_run'` so they are never mistaken for real verification |
| `test` | Vitest | Same mocked providers plus an in-memory repository; no network, no database |

`dry_run` is the default. `live` must be set explicitly, and `/api/health` reports the active
mode.

## 5. Workflows

### 5.1 `csvImportWorkflow`

Trigger: event `leads/csv.import.requested` `{ importId }`. The CSV text is stored in
`csv_imports` rather than in the event, which stays well under Inngest's payload limit.

1. Load the CSV text by `importId`.
2. Parse it (RFC 4180; quoted fields and embedded newlines allowed).
3. Validate each row with `CsvLeadRowSchema`. Invalid rows are recorded with the row
   number and Zod issues and do not stop the import.
4. Normalize each valid row (Normalizer agent).
5. Deduplicate in this order: `lead_id`, then normalized LinkedIn URL, then
   `email_domain + lower(full_name)`. The first occurrence wins and later ones count as
   duplicates.
6. Upsert into `leads` keyed on `lead_id`, then count inserted vs updated.
7. Send one `leads/hygiene.requested` event per valid lead. Event id
   `hygiene:{lead_id}:{import_id}` makes re-sending the same import a no-op.
8. Write and return the summary: `total_rows, inserted, updated, duplicates, invalid_rows,
   triggered_workflows`.

Options: `limit` (for example 10 for the first test) and `trigger_hygiene` (default true).

### 5.2 `leadHygieneWorkflow`

Trigger: event `leads/hygiene.requested` `{ leadId, runKey, force? }`.
Concurrency: at most 1 run per `leadId` at a time, with a global cap set by
`HYGIENE_CONCURRENCY` (default 5).

| # | Step id | Agent / service | Skipped when |
|---|---|---|---|
| 1 | `normalize` | Normalizer | never (pure, cheap) |
| 2 | `linkedin-validate` | LinkedIn agent: URL format | no URL |
| 3 | `linkedin-enrich` | LinkedIn agent: Bright Data | no URL, or a non-error result younger than `LINKEDIN_RESULT_TTL_DAYS` unless `force` |
| 4 | `email-reconstruct` | Email reconstruction (+ Parallel) | full email present (it becomes the single candidate) |
| 5 | `email-verify` | Email verification chain | every candidate already has a final result |
| 6 | `score` | Lead scoring | never |
| 7 | `assign-tier` | Lead scoring | never |
| 8 | `persist` | Neon | never |
| 9 | `airtable-sync` | Airtable | Airtable not configured. Failures here are non-fatal |

### 5.3 Idempotency and retries

The workflow is safe to rerun for the same `lead_id`.

- Step memoization: within a run, Inngest does not re-execute steps that already
  succeeded, so a failure in step 5 retries step 5 only.
- Cross-run provider cache: before any external call, the adapter computes
  `request_hash = sha256(provider + endpoint + canonical(payload))` and reuses a successful
  `provider_responses` row with the same hash inside the provider's TTL. Reruns therefore
  do not pay for the same Bright Data lookup or email verification twice. `force: true`
  bypasses the cache.
- Upserts everywhere: `leads` on `lead_id`, `email_candidates` on
  `(lead_id, candidate_email)`, `linkedin_results` as append-only history with the latest
  row used.
- Retries: HTTP 429, 500, 502, 503, 504 and network timeouts get exponential backoff with
  full jitter (base 1 s, factor 2, cap 30 s, max 4 attempts per call). The step itself has
  Inngest `retries: 3`. 4xx errors other than 429 are not retried.
- Rate limits: a token bucket per provider inside the adapter, plus an Inngest `throttle`
  per provider-heavy function.

## 6. Agents

All agent inputs and outputs are Zod schemas in `packages/shared/src/schemas`.

### 6.1 Normalizer (`normalizer.agent.ts`)

Pure function: `CsvLeadRow → NormalizedLead`.

- Trim every string, collapse internal whitespace, and turn empty strings into `null`.
- Company domain: lowercase, then strip the scheme, `www.`, path, query, port and trailing
  dot or slash. `https://www.Acme.com/about` becomes `acme.com`.
- LinkedIn: accept `linkedin.com/in/{slug}` in any scheme, subdomain or case, with
  trailing path or query, and output `https://www.linkedin.com/in/{slug}` with the slug
  URL-decoded and lowercased. Anything else (for example `/company/`, `/pub/`, or a
  non-LinkedIn host) is invalid: `linkedin_url = null`, with a note added.
- Email: lowercase it. `email_masked = true` when the local part matches `^[a-z0-9]\*+$`
  (one visible character followed by stars). Extract `email_domain`,
  `email_local_masked` and `email_first_initial`.
- Country: map names and aliases to ISO 3166-1 alpha-2 (`United States`, `USA`, `U.S.` →
  `US`). Unmapped values are kept uppercase and flagged in the notes.
- Initial statuses:
  - `email_status`: `masked_needs_verification`, `full_needs_verification` or `missing`
  - `linkedin_status`: `present_needs_existence_check` or `missing`
- Dedup keys are computed here (`dedupeKeys()`) and used by the import workflow.

### 6.2 LinkedIn (`linkedin.agent.ts`)

- Calls the Bright Data Web Scraper API (LinkedIn People Profile dataset) through
  `brightdata.service.ts`.
- Saves the full raw response to `provider_responses` and the extracted fields to
  `linkedin_results`.
- Classification:

| Result | Condition |
|---|---|
| `linkedin_live` | Profile returned with an identifier or name |
| `linkedin_not_found` | Only when Bright Data explicitly reports profile-not-found (exact signal: TODO, confirm from live docs) |
| `linkedin_unknown` | 429, 999, login or authwall redirects, timeouts, empty or partial results, an ambiguous error |
| `linkedin_error` | Our own failure: bad request, auth or config errors, schema-parse failure |

- Extracts `full_name, current_title, current_company, location, profile_url,
  public_identifier` and the intent signals that are available (about text, recent
  activity, experience descriptions). These feed scoring.
- The `TODO(confirm-schema)` markers stay until the response shape is checked against
  live Bright Data docs. The adapter parses with a permissive Zod schema and stores
  whatever it cannot map in `raw_response`.

### 6.3 Email reconstruction (`email-reconstruction.agent.ts`)

- Domains: the masked email's domain is primary. `company_domain` is secondary and only
  used when it differs.
- Patterns, applied to normalized ASCII names (lowercase, diacritics removed, letters
  only): `first`, `firstlast`, `first.last`, `flast`, `first_last`, `lastfirst`, `last`.
  The master prompt lists `firstinitiallast` separately, but it produces exactly the same
  address as `flast`, so the duplicate is removed.
- Filter: keep a candidate only if its first character equals `email_first_initial`. In
  this dataset that usually removes `lastfirst` and `last`.
- Generic role local parts (`info, hello, admin, support, contact, office, team, sales,
  accounts, billing, mail, hr`) are never primary candidates.
- Confidence (0–100) comes from pattern prior × domain rank. The secondary domain is
  worth 0.6 of the primary.
- Parallel.ai: called when the lead is high-potential, meaning provisional score ≥
  `PARALLEL_MIN_PROVISIONAL_SCORE` (default 60) or a prior positive reply. Provisional
  score is §6.5 run with the information available at this point. Parallel results are
  added as `source = parallel` candidates with `verification_status = pending` and are
  never treated as verified.
- Every candidate is upserted with `source ∈ {pattern, parallel, website, manual}`,
  `confidence_score` and `verification_status = pending`.

### 6.4 Email verification (`email-verification.agent.ts`)

Verification uses a provider chain (ADR 0001): Bouncer, then Emailable, then Kickbox, then
ZeroBounce, giving 550 free credits in total.

- Each adapter maps its native result onto the shared statuses
  `safe | risky | invalid | catch_all | unknown`. The exact native field names are
  `TODO(confirm-schema)` per provider.
- Failover to the next provider happens only on transport or availability failures: retries
  exhausted on 429/5xx or timeout, an auth error, or out of credits. Those also put the
  provider into a cooldown (`PROVIDER_COOLDOWN_MINUTES`, default 30). A real verdict is
  final and is never re-asked of a second provider.
- If every provider is unavailable, the candidate stays `unknown`, the lead gets
  `email_status = verification_deferred`, and the step succeeds so the rest of the
  workflow continues.
- Credit discipline:
  1. Candidates are checked in descending confidence order.
  2. A `catch_all` result on a domain marks all remaining candidates on that domain as
     `catch_all` without spending credits.
  3. Results are cached per address across leads and reruns.
  4. Hard budget: `VERIFICATION_CREDIT_BUDGET` (default 500, leaving a safety margin under
     550). When it is reached, the remaining leads get `verification_deferred`.
  5. Mode `VERIFY_MODE=exhaustive` (default) checks every remaining candidate on
     non-catch-all domains, as the "exactly one safe" rule requires. The alternative,
     `stop_on_first_safe`, is described in open question Q2.
- Promotion to `verified_email` happens only if all of these hold:
  - exactly one candidate is `safe`
  - it is not a role address
  - for masked emails, its first character equals `email_first_initial`
- Outcomes:

| Situation | `email_status` | `next_action` contribution |
|---|---|---|
| Exactly one eligible safe | `verified` | (scoring decides) |
| More than one safe | `multiple_valid_manual_review` | `manual_review` |
| Domain is catch-all, no safe | `catch_all_manual_review` | `manual_review` |
| Only risky or unknown | `no_valid_email` | `manual_review_or_enrichment` → mapped to `needs_enrichment` |
| All invalid / no candidates | `no_valid_email` | `no_valid_email` |
| Budget exhausted / all providers down | `verification_deferred` | `needs_enrichment` |

### 6.5 Lead scoring (`lead-scoring.agent.ts`)

Deterministic and pure. Each point is recorded as a reason in `agent_runs.output.reasons`,
so any score can be explained.

`fit_score` (cap 60):

| Signal | Points | Note |
|---|---|---|
| Role: fractional or virtual CFO | 20 | Role signals are mutually exclusive: only the highest applies |
| Role: CPA or accounting firm owner/partner | 20 | |
| Role: bookkeeping firm owner | 15 | |
| Seniority: founder, owner, CEO, managing partner, partner, principal, president | 15 | |
| Firm appears to serve multiple clients | 10 | Firm-type company name or "clients" in the LinkedIn about text |
| US-based | 5 | |

The maximum is 20 + 15 + 10 + 5 = 50, so the 60 cap is never reached. Open question Q1
covers whether that is what you intended.

`intent_score` (cap 40): hiring finance/bookkeeping/reporting +15 · client reporting,
dashboards, month-end close or advisory mentioned +10 · offers CFO/advisory services +10 ·
uses QuickBooks/Xero/Karbon/TaxDome/Canopy +10 · prior positive reply (`hot_lead`) +20 ·
active relevant LinkedIn signal +5.

`total_score = fit + intent`. Tiers: A 80–100, B 60–79, C 0–59.

- `campaign_track`: `fractional_cfo | cpa_firm | bookkeeping_firm | unclear`, taken from
  the role signal that won.
- `signal_type`: the strongest intent signal's category, or `none`.
- `signal_strength`: strong (prior reply, hiring, or intent ≥ 25) · medium (intent 10–24)
  · weak (1–9) · none.
- `next_action`, first match wins:
  1. `exclude`: `campaign_status = not_interested`, or the LinkedIn profile is not found
     and there is no email
  2. `no_valid_email`: verification found no valid address
  3. `manual_review`: `multiple_valid_manual_review`, `catch_all_manual_review`, or
     `email_changed`
  4. `needs_enrichment`: deferred or unknown verification, or LinkedIn unknown and tier ≠ C
  5. `ready_for_phase_2`: `verified` and tier A or B
  6. otherwise `needs_enrichment`

## 7. Airtable sync

See ADR 0002.

- One-way: Neon to Airtable, upserting on `lead_id` with the Airtable upsert API
  (`performUpsert.fieldsToMergeOn`, batches of 10).
- The system writes only the review fields listed in the master prompt, plus
  `last_synced_at`.
- Reviewer-owned fields (`reviewer_notes`, `review_status`, `override_email`) are never
  written. `notes` holds system notes only; reviewers use `reviewer_notes`.
- Failures are logged, the lead's `airtable_sync_status` is set to `failed`, and the
  workflow still succeeds. Function `airtableRetrySweep` (cron, every 30 min) retries
  failed syncs.

## 8. Security and privacy

- Secrets come only from Worker secrets or `.dev.vars` locally, and `.env.example` lists
  names only.
- The logger redacts keys matching `/key|token|secret|authorization|password/i` and masks
  email local parts (`j***@acme.com`) in logs. Raw provider payloads go to the database
  only, never to logs.
- The lead CSV stays out of git.
- The API requires `Authorization: Bearer ${API_TOKEN}` on every route except
  `GET /api/health` (minimal output). The Inngest route is protected by the Inngest
  signing key.

## 9. Acceptance criteria

1. `pnpm typecheck`, `pnpm lint` and `pnpm test` pass. Unit tests cover CSV parsing,
   masked-email detection, candidate generation, LinkedIn URL normalization, scoring, tier
   assignment, verification result handling and failover, and deduplication.
2. Drizzle migrations apply cleanly to an empty Neon branch.
3. `pnpm hygiene:sample --limit 10 --mode dry_run` processes exactly 10 leads with no paid
   calls and prints, for each lead: `lead_id, full_name, company, linkedin_status,
   email_status, verified_email, email_candidates, fit_score, tier, next_action`.
4. Running the same command twice gives identical results and creates no duplicate
   candidate rows.
5. Live mode stays disabled until a human approves the dry-run output. Then a 10-lead live
   run comes first, and the full 243 only after that passes review.

## 10. Open questions

| # | Question | Default if unanswered |
|---|---|---|
| Q1 | The fit-score maximum is 50, not 60, so with intent ≤ 40, tier A needs intent ≥ 30. Is that intended? | Keep the weights as specified |
| Q2 | 550 credits vs roughly 5 candidates per lead on non-catch-all domains: verify all 243 exhaustively, or verify in tier order until the budget runs out? | Exhaustive, processed in descending provisional score until `VERIFICATION_CREDIT_BUDGET` |
| Q3 | Without a website/hiring research step, most intent signals come only from LinkedIn and Parallel. Should Parallel also be used for intent research on B-tier leads? | Parallel only for high-potential leads (§6.3) |
| Q4 | Should `email_changed` leads (1) skip reconstruction and go straight to manual review? | Manual review |
