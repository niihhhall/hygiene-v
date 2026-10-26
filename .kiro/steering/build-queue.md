# Build queue: where we are, what's next

Snapshot on 2026-10-26. Linear and git are the source of truth. Keep this file and Linear up
to date after every piece of work (see `conventions.md`).

## State

- M1 Foundation, M2 Hygiene agents, M3 Workflows & API and M4 Airtable sync are 100% Done in
  Linear (MARKEYE-36 to 70 and 72).
- M5 is at 89%. **MARKEYE-71, the gate for the 10-lead dry run, is In Review** and waits on owner approval.
- M6 Live calibration & rollout (MARKEYE-73 to 78) is all Backlog.
- `main` @ `d970a83`. `pnpm check` passes (401 tests). The dry run is deterministic and needs no network.
- PR #2 merged: plain-language README, technical guide in `docs/DEVELOPMENT.md`, version
  0.1.0, CHANGELOG.md, docs/LINEAR_GITHUB.md, PR template and `.kiro/steering/*`. GitHub About
  text and topics are set.
- PR #1 also merged (only added `docs/TRACKING.md`; its old steering files were replaced).
- `apps/worker/.dev.vars` is laid out with a paste spot and a "where to find it" note for every key.
- Linear project renamed "Lead Hygiene & Verification", status In Progress. Milestones use
  `M1: Foundation` style names (no dashes); `tasks/plan.md` and `scripts/linear-sync.ps1` match.
- Linear app user `markeye-bot` exists (OAuth app). Not connected to the repo yet; see
  "Waiting on owner".

## Next, in order

1. Owner reviews the dry run (RUNBOOK §3 checklist) → approve MARKEYE-71.
   `pnpm hygiene:sample -- --limit 10 --mode dry_run --masked-only --details`
2. MARKEYE-73: collect secrets in `apps/worker/.dev.vars` (see "Waiting on owner"). Create a
   Neon `dev` branch, run `pnpm db:migrate`, create the Airtable base and fields, then import the
   CSV with `trigger_hygiene=false` and expect 243 rows, 0 invalid, 0 duplicates.
3. MARKEYE-74: confirm live response shapes (Bright Data, the 4 verifiers, Parallel) and
   resolve every `TODO(confirm-schema)`.
4. MARKEYE-75: deploy the Worker and register the Inngest app.
5. MARKEYE-76 (gate): live calibration, 10 leads, exhaustive, about 50 credits.
6. MARKEYE-77 (gate): `pnpm hygiene:patterns`. Owner decides the learned order and whether to use Parallel.
7. MARKEYE-78: the remaining 233 leads in `learned_order`, then reviewer pass in Airtable.
8. Phase 2 ICP scoring: settle the open questions in `docs/PHASE_2_SCORING_NOTES.md` first.

## Waiting on owner (keys go in apps/worker/.dev.vars)

- Approval of the 10-lead dry run (MARKEYE-71).
- Review bots installed on GitHub: CodeRabbit and Macroscope. Every PR goes through them
  (see `conventions.md`).
- PR #4: `scripts/linear-sync.ps1` reads the new `M1: Foundation` milestone names. Needs
  merging before the sync script is used again.
- markeye-bot: owner decides how to connect it (bot posts the updates so they reach his inbox).
- Already filled: API_TOKEN and the non-secret settings.
- Empty: DATABASE_URL (Neon), INNGEST_EVENT_KEY, INNGEST_SIGNING_KEY (Inngest Cloud),
  BRIGHTDATA_API_TOKEN, BRIGHTDATA_DATASET_ID (Bright Data LinkedIn people-profiles dataset),
  BOUNCER_API_KEY, EMAILABLE_API_KEY, KICKBOX_API_KEY, ZEROBOUNCE_API_KEY,
  AIRTABLE_API_TOKEN, AIRTABLE_BASE_ID, PARALLEL_API_KEY (only if Parallel gets enabled).
- LINEAR_API_KEY is only for the PowerShell Linear scripts. Set it in the shell.
