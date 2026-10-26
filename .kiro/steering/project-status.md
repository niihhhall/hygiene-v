# Project Status — hygiene-v (read by all Kiro agents)

Where the project stands and what happens next. Sources of truth, in order: **Linear**
(MARKEYE team) for task status, **GitHub PRs** for in-flight work, **`docs/`** for the spec.
This file is a snapshot; when it disagrees with Linear or git, they win, and this file
should be updated in the same PR that changes the state.

Last updated: 2026-10-23 (from `main` @ `7647fd8`).

## What we are building

Phase 1 of the Markeye lead hygiene pipeline: a cleaned CSV of 243 fractional-CFO / CPA /
bookkeeping leads goes through normalize → LinkedIn validation → email reconstruction →
email verification → next action. Neon Postgres is the source of truth; Airtable is the
review dashboard. Spec: `docs/PHASE_1_SPEC.md`. Rules: `docs/CONSTRAINTS.md`.
Decisions: `docs/adr/`.

**ICP scoring (fit_score, intent_score, tier) is deferred to Phase 2** by owner decision on
2026-10-23. Phase 1 leaves those columns `null`; see `docs/PHASE_2_SCORING_NOTES.md`.

## Done (merged to `main`)

| Area | Linear | Key files |
|---|---|---|
| Env validation, redacting logger, retry, token bucket | MARKEYE-36–40 | `apps/worker/src/lib/` |
| Drizzle schema (7 tables), Neon client, repositories | MARKEYE-41, 42 | `apps/worker/src/db/` |
| Provider gateway: response log, request-hash cache, dry-run fixtures | MARKEYE-43, 66 | `services/provider-client.ts`, `services/fixtures.ts` |
| CI: typecheck, lint, format, test, gitleaks, coverage thresholds | MARKEYE-44, 70 | `.github/workflows/` |
| CSV parser + row validation, normalizer, dedup | MARKEYE-45–47 | `pipeline/csv-import.ts`, agents |
| LinkedIn via Bright Data, conservative classification | MARKEYE-48, 49 | `agents/linkedin.agent.ts`, `services/brightdata.service.ts` |
| Email reconstruction (first-initial filter, role flags) | MARKEYE-50 | `agents/email-reconstruction.agent.ts` |
| Parallel.ai fallback (disabled by default) | MARKEYE-51 | `services/parallel.service.ts` |
| Verifiers (Bouncer, Emailable, Kickbox, ZeroBounce) + failover chain + budget | MARKEYE-52, 53 | `services/email-verifiers.service.ts`, `services/verification-chain.service.ts` |
| Verification agent: promotion rule, catch-all, exhaustive / learned_order | MARKEYE-54, 55 | `agents/email-verification.agent.ts` |
| next_action rules; Phase 2 scoring placeholder (not wired) | MARKEYE-56 | `agents/hygiene-outcome.agent.ts` |
| Inngest workflows + Airtable sync and retry sweep | MARKEYE-57–59, 64, 65 | `inngest/`, `services/airtable.service.ts` |
| Worker API (bearer auth, import, rerun, manual email, health) | MARKEYE-60–63 | `api/app.ts` |
| `hygiene:sample` / `hygiene:patterns` scripts | MARKEYE-67, 68 | `scripts/` |
| Idempotent pipeline steps | MARKEYE-69 | `pipeline/lead-hygiene.ts` |
| README setup/deploy, runbook matches commands | MARKEYE-72 | `README.md`, `docs/RUNBOOK.md` |

MARKEYE-71 has no commit on `main`. Check its status in Linear.

### Verification on 2026-10-23

An independent read-only audit checked 9 safety claims and passed all of them, with no
high-severity findings: no email sending, no network calls in dry_run, a verdict is never
re-asked of another provider, the promotion rule, secrets kept out of logs and
provider_responses, fail-closed auth, Airtable writes only system-owned fields, idempotent
reruns, and the LinkedIn classification rules. At that time `pnpm check` passed (401 tests),
and the 10-lead dry run was deterministic and offline.

Low-severity notes from the audit (not defects): the `linkedin-validate` and `linkedin-enrich`
steps from spec §5.2 are implemented as merged steps; dry-run simulated credits are counted
under `<provider>:dry_run`.

## In flight

- **PR #1**, `docs/dual-agent-tracking`: dual-agent Git workflow (`docs/TRACKING.md`),
  `.kiro/steering/conventions.md`, and this file. Open and not yet reviewed.

## Next steps (in order, per `docs/RUNBOOK.md`)

1. **Review and merge PR #1.**
2. **Review the 10-lead dry run.** Run
   `pnpm hygiene:sample -- --limit 10 --mode dry_run --masked-only --details` and work through
   the RUNBOOK §3 checklist. The owner must approve before anything runs in live mode.
3. **Set up live infrastructure:** a Neon `dev` branch with `pnpm db:migrate`, `.dev.vars`
   with provider keys and `API_TOKEN`, and Inngest dev. Then import the CSV with
   `trigger_hygiene=false` and expect `243 rows, 0 invalid, 0 duplicates`.
4. **Live calibration on the same 10 leads:**
   `--mode live --verify-mode exhaustive --masked-only --persist`, about 50 credits. Then
   `pnpm hygiene:patterns`.
5. **Decide** the learned pattern order and whether to enable Parallel. These are owner
   decisions; record them in Linear or as an ADR.
6. **Run the remaining 233 leads:** `--verify-mode learned_order --offset 10 --limit 233
   --masked-only`. Check `/api/health` for credits before and after. The hard budget is
   `VERIFICATION_CREDIT_BUDGET=500`, out of 550 free credits.
7. **Reviewer pass in Airtable**, then close Phase 1.
8. **Phase 2 (ICP scoring):** first settle the open questions in
   `docs/PHASE_2_SCORING_NOTES.md` (do role bonuses stack, where intent signals come from).

## Rules that never bend

- Nothing sends email. If anything looks like sending, stop and report it.
- `dry_run` is the default. Never use `live` before the 10-lead dry run is approved.
- Never read or commit `data/*.csv`, `.dev.vars` or `.env`; they contain PII and secrets.
- Work happens on a branch per Linear issue, goes through a PR to `main`, and passes
  `pnpm check` before every commit (see `conventions.md`).
