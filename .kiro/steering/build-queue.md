# Build queue: where we are, what's next

Snapshot on 2026-10-26. Linear and git are the source of truth. Keep this file and Linear up
to date after every piece of work (see `conventions.md`).

## State

- M1: Foundation, M2: Hygiene agents, M3: Workflows & API and M4: Airtable sync are 100% Done
  in Linear (MARKEYE-36 to 70 and 72).
- M5: Testing & 10-lead dry run is at 89%. **MARKEYE-71, the gate for the 10-lead dry run, is
  In Review** and waits on owner approval.
- M6: Live calibration & rollout: **MARKEYE-73 In Progress**. Neon project `hygiene-v`
  (AWS US East 2, Postgres 18) created; DATABASE_URL (pooled, sslmode=require) is in
  `.dev.vars`; `pnpm db:migrate` applied migration 0000 on 2026-10-26: all 7 tables exist,
  0 rows. Airtable base "Lead Hygiene List" (`appI9npRI1SSf30dm`), table `Leads`: token and
  base id in `.dev.vars`; meta API check on 2026-10-26 found all 22 fields with the right
  names and types (19 system-owned, 3 reviewer-owned). Omni added stray select options
  (for example Connected, Pending, Tier 1, Call); harmless, owner may delete them. Only the
  default Grid view exists. **2026-10-26: all 243 leads loaded** into Neon (0 invalid, 0
  duplicates) and Airtable (243 rows, 243 unique lead_id, all `airtable_sync_status=synced`).
  No LinkedIn or email checks run yet. `pnpm hygiene:import` (PR #7, merged 2026-10-27)
  reloads all 243 leads in about 40 s (was ~30 min): bulk upserts, one sync update, retry of
  dropped network requests only, no lead data in its output. MARKEYE-74 to 78
  Backlog.
- Do not run the repository contract test against this database: it TRUNCATEs every table.
  It only uses `TEST_DATABASE_URL`, which must point at a throwaway branch.
- M7: Monitoring & CRM (new): MARKEYE-94 Sentry, MARKEYE-95 Attio scope decision (ADR 0003),
  MARKEYE-96 Attio sync (blocked by 95).
- M8: Open source release (new): MARKEYE-97 license, MARKEYE-98 history audit, MARKEYE-99
  sample CSV, MARKEYE-100 contributor docs, MARKEYE-101 harden GitHub and go public (blocked
  by 97 to 100). Repo is PRIVATE today. Checked: no `.csv`, `.env` or `.dev.vars` was ever
  committed.
- Scope change: Attio CRM sync was out of scope in `docs/PHASE_1_SPEC.md` §1. The owner asked
  for it on 2026-10-26; MARKEYE-95 records the decision before any code.
- `main` is green. `pnpm check` passes (401 tests). The dry run is deterministic and needs no
  network.
- Merged: PR #1 to #7. PR #5: Bright Data timeout fix (live 1-profile test passed in 14 s). PR #6: Sentry (MARKEYE-94 Done), with three privacy fixes from the bots: stays off without scrub hooks, no request data collected, DB query params stripped. Sentry dashboard event not yet confirmed by owner. 413 tests.
- Old: PR #1, #2, #3. Docs now go straight to main; code goes through a PR.
- Review bots on GitHub: CodeRabbit and Macroscope. CodeRabbit reviewed PR #4 (one wording
  fix in this file, now done). Macroscope reviews when mentioned (@macroscope-app); set Correctness = Always run to make it automatic.
- Linear project "Lead Hygiene & Verification", status In Progress. Milestones use
  `M1: Foundation` style names (no dashes).
- `apps/worker/.dev.vars` has a paste spot and a "where to find it" note for every key,
  including SENTRY_DSN and ATTIO_API_KEY (the code does not read these yet).
- Linear app user `markeye-bot` exists (OAuth app). Not connected yet.

## Next, in order

1. Owner reviews the dry run (RUNBOOK §3 checklist) → approve MARKEYE-71.
   `pnpm hygiene:sample -- --limit 10 --mode dry_run --masked-only --details`
2. Owner confirms the Sentry test event in the dashboard.
3. MARKEYE-73: collect secrets, Neon `dev` branch + `pnpm db:migrate`, Airtable base and
   fields, import the CSV with `trigger_hygiene=false` (expect 243 rows, 0 invalid, 0
   duplicates).
5. MARKEYE-74: confirm live response shapes and resolve every `TODO(confirm-schema)`.
6. MARKEYE-75: deploy the Worker and register the Inngest app.
7. MARKEYE-76 (gate): live calibration, 10 leads, exhaustive, about 50 credits.
8. MARKEYE-77 (gate): `pnpm hygiene:patterns`. Owner decides learned order and Parallel.
9. MARKEYE-78: remaining 233 leads in `learned_order`, then reviewer pass in Airtable.
10. MARKEYE-95 then 96: Attio CRM.
11. M8 open source: 97, 98, 99, 100, then 101 (go public, owner go-ahead).
12. Phase 2 ICP scoring: settle the open questions in `docs/PHASE_2_SCORING_NOTES.md` first.

## Waiting on owner (keys go in apps/worker/.dev.vars)

- Approval of the 10-lead dry run (MARKEYE-71).
- Answers for MARKEYE-95 (Attio scope) and MARKEYE-97 (license: MIT, Apache 2.0 or AGPL).
- markeye-bot: Client ID and Client secret, to post updates as the bot.
- Parallel.ai: owner decided to use it (2026-10-26, ~80k credits) for missing LinkedIn
  profiles and email research. New task MARKEYE-102. Needs PARALLEL_API_KEY.
- Already filled: API_TOKEN and the non-secret settings.
- Filled and checked: DATABASE_URL, AIRTABLE_API_TOKEN, AIRTABLE_BASE_ID,
  BRIGHTDATA_API_TOKEN, BRIGHTDATA_DATASET_ID (`gd_l1viktl72bvl7bjuj0`, LinkedIn people
  profiles). Bright Data free tier: 5,000 credits/month, 1 credit per profile, hard stop.
  First live 1-profile test (2026-10-26) timed out at our 60 s client timeout; fix is in
  MARKEYE-74 (longer timeout or async trigger + poll).
- Email checkers (checked 2026-10-27): Bouncer 100 credits, Emailable 250, Kickbox 100 (per owner;
  key has no balance permission, verify not yet tested). ZeroBounce skipped (no key; its firewall
  blocked our local check with error 1020). About 450 checks, enough for calibration.
- Empty: INNGEST_EVENT_KEY, INNGEST_SIGNING_KEY (Inngest Cloud), BOUNCER_API_KEY, EMAILABLE_API_KEY,
  KICKBOX_API_KEY, ZEROBOUNCE_API_KEY, AIRTABLE_API_TOKEN, AIRTABLE_BASE_ID, SENTRY_DSN,
  ATTIO_API_KEY, PARALLEL_API_KEY (only if Parallel gets enabled).
- LINEAR_API_KEY is only for the PowerShell Linear scripts. Set it in the shell.
