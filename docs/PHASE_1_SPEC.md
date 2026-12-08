# Phase 1 Spec — Lead Hygiene & Verification

Status: Draft v2 (2026-10-23) · Owner: Nihal Mishra · Linear project: Phase 1 – Lead Hygiene & Verification

> **v2 scope change (owner decision, 2026-10-23):** Phase 1 is list hygiene only:
> normalize, check LinkedIn, reconstruct and verify emails. ICP scoring, tiers and the
> scoring bonus rules move to a later phase (§6.5). Email verification is calibrated on
> 10 leads first, and the email patterns that work are then applied to the rest (§6.4).

## 1. Objective

Turn `data/cfo_leads_cleaned.csv` (243 leads: fractional CFOs, CPA firm owners/partners,
bookkeeping firm owners) into a hygiene-ready list in which every lead has:

- normalized, validated fields
- a LinkedIn existence result
- reconstructed email candidates, each verified by a verification provider
- at most one `verified_email`, promoted only under the rules in §6.4
- a hygiene `next_action` (§6.5)

Neon Postgres is the source of truth. Airtable is the review dashboard and receives
review-ready fields only.

### Out of scope (Phase 1)

ICP scoring and tiers (deferred), sending email, sequences, copywriting, reply
classification, CRM sync, meeting booking, campaign orchestration. No code path in this
repo may send an email. The score/tier columns exist in the schema but stay `null` in
Phase 1.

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
   normalize → LinkedIn check (Bright Data) → reconstruct candidates (+ optional Parallel fallback)
          → verify candidates (provider chain) → hygiene next_action → persist → Airtable sync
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
| 6 | `hygiene-outcome` | Hygiene outcome (§6.5) | never |
| 7 | `persist` | Neon | never |
| 8 | `airtable-sync` | Airtable | Airtable not configured. Failures here are non-fatal |

The master prompt's steps 6–7 (score, tier) are deferred to a later phase. The workflow
reserves a `score` step slot so it can be added without changing step ids.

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
- The response shape was checked against live Bright Data answers (MARKEYE-74); a hidden
  or private profile is `linkedin_unknown`, never not found. The adapter parses with a permissive Zod schema and stores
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
- Parallel.ai: used only as a fallback, and disabled by default
  (`PARALLEL_ENABLED=false`). When it is enabled, it runs only for leads whose pattern
  candidates produced no `safe` result. Whether to enable it is decided after the
  calibration run (§6.4). Parallel results are added as `source = parallel` candidates
  with `verification_status = pending` and are never treated as verified.
- Every candidate is upserted with `source ∈ {pattern, parallel, website, manual}`,
  `confidence_score` and `verification_status = pending`.

### 6.4 Email verification (`email-verification.agent.ts`)

Verification uses a provider chain (ADR 0001): Bouncer, then Emailable, then Kickbox, then
ZeroBounce, giving 550 free credits in total.

- Each adapter maps its native result onto the shared statuses
  `safe | risky | invalid | catch_all | unknown`. The native field names were
  checked against live answers (MARKEYE-74).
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
- **Calibrate on a small batch first, then apply what works** (owner decision):
  1. **Calibration** (`VERIFY_MODE=exhaustive`, 5–10 leads, live): every candidate is
     verified, which costs about 5 credits per lead on domains that are not catch-all, or
     roughly 50 in total.
  2. **Pattern report** (`pnpm hygiene:patterns`): for each pattern (`first`,
     `first.last`, `flast`, and so on), how many candidates came back `safe`, `invalid`
     or `catch_all`, plus how many domains are catch-all. A human reviews it.
  3. **Learned order** (`VERIFY_MODE=learned_order`, remaining leads): candidates are
     checked in order of how often each pattern was `safe` during calibration, and
     checking stops at the first `safe`. That is about 1–2 credits per lead, so roughly
     300–450 for the rest. A lead promoted this way records
     `notes: verified_by_learned_order` because a second valid alias would not be
     detected. That trade-off was accepted to fit the credit budget.
  - The calibration leads keep their exhaustive results. Rerunning with `force` repeats
    calibration.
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

### 6.5 Hygiene outcome (Phase 1) and deferred scoring

Phase 1 does not compute scores or tiers. `fit_score`, `intent_score`, `total_score`,
`tier`, `campaign_track`, `signal_type` and `signal_strength` stay `null`.
`lead-scoring.agent.ts` is created as the Phase 2 placeholder and is not wired into the
workflow. The scoring rules from the master prompt are kept in
`docs/PHASE_2_SCORING_NOTES.md` for that phase.

`next_action` comes from the hygiene results only. Rules are checked in this order and the
first match wins:

1. `exclude`: `campaign_status = not_interested`
2. `manual_review`: `multiple_valid_manual_review`, `catch_all_manual_review`,
   `campaign_status = email_changed`, or `linkedin_not_found`
3. `no_valid_email`: verification found no valid address (all invalid, or no candidates)
4. `needs_enrichment`: verification deferred, only risky or unknown results, or
   `linkedin_unknown`
5. `ready_for_phase_2`: `email_status = verified` and `linkedin_status = linkedin_live`
6. otherwise `manual_review`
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
   masked-email detection, candidate generation, LinkedIn URL normalization, verification
   result handling, failover, learned-order checking, hygiene outcome rules, and
   deduplication.
2. Drizzle migrations apply cleanly to an empty Neon branch.
3. `pnpm hygiene:sample -- --limit 10 --mode dry_run` processes exactly 10 leads with no paid
   calls and prints, for each lead: `lead_id, full_name, company, linkedin_status,
   email_status, verified_email, email_candidates, next_action`. The master prompt's
   `fit_score` and `tier` columns print as `—` (deferred).
4. Running the same command twice gives identical results and creates no duplicate
   candidate rows.
5. Rollout order, each step gated on human approval of the previous one:
   1. dry run on 10 leads
   2. live calibration on 10 leads (exhaustive)
   3. pattern report review
   4. remaining leads in learned order

## 10. Decisions log

| # | Decision (2026-10-23, owner) |
|---|---|
| D1 | Phase 1 is hygiene only: normalize, LinkedIn check, email reconstruction and verification. Scoring, tiers and bonus rules are deferred to a later phase. |
| D2 | Verify 5–10 leads exhaustively first, look at which email patterns work, then apply that learned order to the remaining leads. |
| D3 | Parallel.ai is a disabled-by-default fallback, enabled only if calibration shows pattern guessing is insufficient. |
| D4 | `email_changed` leads go to manual review (default; not contested). |