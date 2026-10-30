# Database Schema — Neon Postgres (Drizzle)

Source of truth for all lead state. Migrations live in `apps/worker/drizzle/` and are
generated from `apps/worker/src/db/schema.ts` with `drizzle-kit generate`. Never edit an
applied migration; add a new one.

Conventions: `uuid` PKs default `gen_random_uuid()`; timestamps are `timestamptz`;
`created_at`/`updated_at` default `now()` and `updated_at` is set by the repository on
every update. Status columns are `text` validated by Zod enums in
`packages/shared/src/constants` (enum changes then need no migration).

Additions beyond the master prompt are marked **(+)** with the reason.

## leads

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| lead_id | text NOT NULL UNIQUE | External id from the CSV |
| full_name, first_name, middle_name, last_name | text | |
| job_title, company_name, company_domain, company_website | text | |
| linkedin_url | text | Normalized `https://www.linkedin.com/in/{slug}` |
| linkedin_status | text | `present_needs_existence_check, missing, linkedin_live, linkedin_not_found, linkedin_unknown, linkedin_error` |
| email_raw | text | As received (may be masked) |
| email_masked | boolean NOT NULL default false | |
| email_domain, email_local_masked, email_first_initial | text | |
| email_status | text | `masked_needs_verification, full_needs_verification, missing, verified, multiple_valid_manual_review, catch_all_manual_review, no_valid_email, verification_deferred` |
| verified_email | text | Set only by the promotion rule (spec §6.4) |
| country | text | ISO alpha-2 |
| campaign_status | text | From CSV |
| prior_emails_sent, prior_replies | integer NOT NULL default 0 | |
| latest_sent_at, latest_reply_at | timestamptz | CSV values are parsed as UTC |
| previous_context | text | |
| fit_score, intent_score, total_score | integer | |
| tier | text | `A, B, C` |
| campaign_track, signal_type, signal_strength | text | |
| research_status | text | `not_started, in_progress, complete, skipped, failed` |
| next_action | text | `ready_for_phase_2, needs_enrichment, manual_review, exclude, no_valid_email` |
| notes | text | System notes |
| score_reasons | jsonb **(+)** | Scoring explanation (array of `{signal, points}`) so every score is auditable |
| hygiene_status | text **(+)** | `pending, running, complete, failed` — last workflow outcome |
| last_hygiene_run_at | timestamptz **(+)** | |
| airtable_record_id | text **(+)** | Cached Airtable id |
| airtable_sync_status | text **(+)** | `pending, synced, failed, skipped` — drives the retry sweep |
| last_synced_at | timestamptz **(+)** | Required by the Airtable rules |
| created_at, updated_at | timestamptz NOT NULL | |

Indexes: `lead_id` (unique), `email_domain`, `linkedin_url`, `tier`, `email_status`,
**(+)** `next_action`, **(+)** `airtable_sync_status` (partial: `WHERE airtable_sync_status = 'failed'`).

## linkedin_results

Append-only history; the latest row per lead is current.

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| lead_id | uuid NOT NULL → leads.id ON DELETE CASCADE | |
| provider | text NOT NULL | `brightdata` or `brightdata:dry_run` |
| status | text NOT NULL | `linkedin_live, linkedin_not_found, linkedin_unknown, linkedin_error` |
| profile_title, profile_company, profile_location | text | |
| profile_full_name, public_identifier **(+)** | text | Extracted fields the prompt requires |
| intent_signals **(+)** | jsonb | Extracted signals used by scoring |
| provider_request_id **(+)** | text | Bright Data snapshot/request id |
| raw_response | jsonb | Full provider response |
| checked_at | timestamptz NOT NULL | |

Indexes: `lead_id`, `(lead_id, checked_at DESC)`.

## email_candidates

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| lead_id | uuid NOT NULL → leads.id ON DELETE CASCADE | |
| candidate_email | text NOT NULL | Lowercase |
| pattern **(+)** | text | e.g. `first.last`; null for parallel/manual |
| source | text NOT NULL | `pattern, parallel, website, manual` |
| confidence_score | integer NOT NULL | 0–100 |
| verification_status | text NOT NULL default `pending` | `pending, safe, risky, invalid, catch_all, unknown` |
| verification_provider **(+)** | text | Which provider in the chain answered |
| provider_response | jsonb | Raw verification response |
| is_role_address **(+)** | boolean NOT NULL default false | Blocks promotion |
| is_selected | boolean NOT NULL default false | True only for the promoted email |
| checked_at | timestamptz | |

Constraints: **(+)** `UNIQUE (lead_id, candidate_email)` — makes reconstruction idempotent;
**(+)** partial unique index `(lead_id) WHERE is_selected` — at most one selected email.
Indexes: `lead_id`.

## agent_runs

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| lead_id | uuid → leads.id ON DELETE CASCADE | Nullable for import-level runs |
| agent_name | text NOT NULL | `normalizer, linkedin, email_reconstruction, email_verification, lead_scoring, airtable_sync` |
| status | text NOT NULL | `running, succeeded, failed, skipped` |
| run_key **(+)** | text | Inngest run id — groups the steps of one workflow run |
| mode **(+)** | text NOT NULL | `live, dry_run, test` |
| input, output | jsonb | Redacted of secrets |
| error | text | |
| started_at | timestamptz NOT NULL | |
| finished_at | timestamptz | |

Indexes: `(lead_id, started_at DESC)`, `run_key`.

## provider_responses

Every external API call, success or failure. Also the cross-run cache (spec §5.3).

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| lead_id | uuid → leads.id ON DELETE SET NULL | Nullable (e.g. credit-balance checks) |
| provider | text NOT NULL | `brightdata, parallel, bouncer, emailable, kickbox, zerobounce, airtable` (`:dry_run` suffix in dry run) |
| endpoint | text NOT NULL | Path only, no query secrets |
| request_hash **(+)** | text NOT NULL | sha256(provider + endpoint + canonical payload) — cache key |
| request_payload | jsonb | Secrets stripped |
| response_payload | jsonb | |
| status_code | integer | Null on network failure |
| success | boolean NOT NULL | |
| credits_used **(+)** | integer NOT NULL default 0 | Feeds the verification budget |
| duration_ms **(+)** | integer | |
| created_at | timestamptz NOT NULL | |

Indexes: `lead_id`, `(request_hash, created_at DESC) WHERE success`, `(provider, created_at)`.

## csv_imports (+)

Holds uploaded CSVs so Inngest events carry only an id (payload-size limit), and stores
the import summary.

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| filename | text | |
| content_sha256 | text NOT NULL | Re-uploading identical content returns the existing import |
| csv_text | text NOT NULL | Raw CSV (PII — same protection as `leads`) |
| status | text NOT NULL | `uploaded, processing, complete, failed` |
| options | jsonb | `{ limit, trigger_hygiene }` |
| summary | jsonb | `{ total_rows, inserted, updated, duplicates, invalid_rows, triggered_workflows }` |
| invalid_rows | jsonb | `[{ row_number, issues }]` |
| created_at, finished_at | timestamptz | |

Index: `content_sha256`.

## provider_health (+)

One row per provider; powers failover cooldowns and `/api/health`.

| Column | Type | Notes |
|---|---|---|
| provider | text PK | |
| state | text NOT NULL | `available, cooling_down, exhausted, misconfigured` |
| cooldown_until | timestamptz | |
| last_error | text | |
| credits_remaining | integer | Last known balance (if the provider exposes one) |
| updated_at | timestamptz NOT NULL | |

LinkedIn outreach (ADR 0004) uses the `heyreach` row (`heyreach:dry_run` outside live):
`cooling_down` until local midnight stops sending for the day; `exhausted` (trial over or
key refused) stops sending and tracking until a developer resets it. `last_error` starting
with `tracking stopped, owner notified` means the one Slack note was already posted.

## linkedin_outreach (+)

LinkedIn connection requests (ADR 0004, M9; migrations `0001_clever_tag.sql` and `0002_confused_frightful_four.sql` for `pending_since`). One row per
lead and mode, so dry-run rows never mix with live rows. Kept apart from `leads`, so the
hygiene sync cannot change it.

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| lead_id | uuid NOT NULL FK → leads.id ON DELETE CASCADE | |
| mode | text NOT NULL | `live, dry_run` |
| status | text NOT NULL DEFAULT `not_sent` | `not_sent, scheduled, sent, sent_manually, already_connected, accepted, skipped_owner_hold, pending_expired, failed`; mirrored to Airtable `li_request_status` |
| hold | boolean NOT NULL DEFAULT false | Owner hold. Only goes from false to true; no code clears it |
| hold_reason | text | Why the hold was set (the Airtable value seen) |
| plan_day | text | Day in the send zone (`YYYY-MM-DD`) the lead was scheduled for |
| planned_for | timestamptz | Planned send time |
| add_attempted_at | timestamptz | Set right before the HeyReach add, so a retried add counts as `sent` |
| request_sent_at | timestamptz | Add time, refined by the `CONNECTION_REQUEST_SENT` webhook. Counts toward the daily limit |
| pending_since | timestamptz | When the row became `sent` or `sent_manually`. The 21-day expiry of a `sent_manually` row counts from here |
| accepted_at | timestamptz | When the request was accepted |
| alerted_at | timestamptz | Claimed in one conditional update right before the one Slack acceptance alert is posted; accepted rows without it are alerted by the next scout run |
| last_checked_at | timestamptz | Last IsConnection check by the scout |
| detail | text | Last HeyReach message or reason, no names |
| airtable_sync_status | text NOT NULL DEFAULT `pending` | `pending, synced, failed` for the outreach fields |
| created_at / updated_at | timestamptz NOT NULL | `created_at` is only the expiry fallback for `sent_manually` rows written before `pending_since` existed |

Indexes: unique `(lead_id, mode)`, `(mode, status)`, `(mode, request_sent_at)`.

## Relationships

```
leads 1─* linkedin_results
leads 1─* email_candidates
leads 1─* agent_runs
leads 1─* provider_responses
leads 1─* linkedin_outreach (at most one per mode)
csv_imports (standalone)   provider_health (standalone)
```
