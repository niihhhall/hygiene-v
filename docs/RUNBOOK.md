# Runbook — Phase 1 Lead Hygiene

Operational guide. Commands assume the repo root and pnpm.

## 0. Golden rules

1. **Dry run first, always.** `RUN_MODE=dry_run` is the default. Never set `live` before the
   10-lead dry run has been reviewed and approved.
2. **10 leads before 243.** Live mode starts with `--limit 10`. The full CSV only after that
   batch is reviewed.
3. **Watch the credit budget.** Free verification credits total 550 across four providers;
   `VERIFICATION_CREDIT_BUDGET` (default 500) is a hard stop.
4. **Nothing sends email.** If you see anything that looks like sending, stop and report it.

## 1. Local setup

```powershell
pnpm install
Copy-Item .env.example apps/worker/.dev.vars      # fill in values; .dev.vars is git-ignored
$env:DATABASE_URL = "<neon dev branch url>"; pnpm db:migrate
pnpm dev                                           # wrangler dev on :8787 (set INNGEST_DEV=1 in .dev.vars)
npx inngest-cli@latest dev -u http://localhost:8787/api/inngest   # second terminal
```

Use a **Neon branch** (e.g. `dev`) for local work, never the main branch.

Before any API work, check the file itself (counts only, safe to share):

```powershell
pnpm hygiene:inspect
```

## 2. Import the CSV

The CSV lives at `data/cfo_leads_cleaned.csv` (git-ignored).

Upload without triggering hygiene, to check parsing and validation first:

```powershell
curl.exe -X POST http://localhost:8787/api/leads/import-csv `
  -H "Authorization: Bearer $env:API_TOKEN" `
  -F "file=@data/cfo_leads_cleaned.csv" -F "trigger_hygiene=false"
curl.exe http://localhost:8787/api/imports/<import_id> -H "Authorization: Bearer $env:API_TOKEN"
```

Expected summary for the current file: `total_rows 243, invalid_rows 0, duplicates 0`.
If `invalid_rows > 0`, read `invalid_rows[].issues`, fix the source CSV, and re-upload.

## 3. Run the 10-lead test

Dry run (no paid calls, no network to providers, no DB required):

```powershell
pnpm hygiene:sample -- --limit 10 --mode dry_run
pnpm hygiene:sample -- --limit 10 --mode dry_run --masked-only --details   # the calibration set
```

Prints one row per lead: `lead_id, full_name, company, linkedin_status, email_status,
verified_email, email_candidates, fit_score, tier, next_action` (score/tier show `—`: Phase 2),
then totals, simulated credits and the pattern report. `--details` lists every candidate.
The first 9 CSV rows are the prior-reply leads; `--masked-only` selects masked, no-reply leads.

Review checklist:
- [ ] All 10 have normalized LinkedIn URLs and email domains.
- [ ] Masked leads have candidates that all start with the masked first initial.
- [ ] No role addresses (`info@`, `hello@`, …) are selected.
- [ ] `next_action` matches spec §6.5 for 2–3 leads checked by hand.
- [ ] Running the command twice prints identical output.

Live calibration on the same 10 (only after the dry run is approved). Every candidate is
verified, about 50 credits:

```powershell
pnpm hygiene:sample -- --limit 10 --mode live --verify-mode exhaustive --masked-only --persist
pnpm hygiene:patterns          # which patterns came back safe / invalid / catch-all
```

Review the pattern report, decide the learned order (and whether to enable Parallel), then
run the rest with `--verify-mode learned_order` (`--offset 10 --limit 233 --masked-only`). Check `/api/health` for remaining credits
before and after.

## 4. Full run (243) — only after the live 10 pass review

```powershell
curl.exe -X POST http://localhost:8787/api/leads/import-csv `
  -H "Authorization: Bearer $env:API_TOKEN" -H "Content-Type: application/json" `
  -d '{\"import_id\":\"<import_id>\",\"trigger_hygiene\":true}'
```

Monitor progress in the Inngest dashboard (local: http://localhost:8288).

## 5. Review failures

| Where | What to look at |
|---|---|
| Inngest dashboard | Failed runs, which step failed, retry count |
| `GET /api/leads?next_action=manual_review` | Multiple safe emails, catch-all domains, `email_changed` |
| `GET /api/leads?email_status=verification_deferred` | Budget hit or all verifiers down |
| `GET /api/leads/:leadId` | Candidates, LinkedIn result, agent run history with errors |
| `agent_runs` table | `WHERE status = 'failed' ORDER BY started_at DESC` |
| `provider_responses` table | `WHERE success = false` — status codes per provider |
| `provider_health` table | Which verifier is cooling down or exhausted |

Common causes:

| Symptom | Likely cause | Action |
|---|---|---|
| Many `linkedin_unknown` | Bright Data rate limit or blocks | Lower `BRIGHTDATA_RPS`, rerun those leads later |
| Verifier stuck `misconfigured` | Wrong/missing API key | Fix the secret, then `UPDATE provider_health SET state='available' WHERE provider='…'` |
| All verifiers `exhausted` | Free credits used up | Wait for ZeroBounce monthly refill or buy credits; deferred leads rerun automatically when budget allows |
| `airtable_sync_status = failed` | Airtable token/field mismatch | Fix, then wait for `airtableRetrySweep` (30 min) or rerun the lead |

## 6. Rerun leads

Single lead (uses cached provider responses — no extra credits):

```powershell
curl.exe -X POST http://localhost:8787/api/leads/<lead_id>/rerun `
  -H "Authorization: Bearer $env:API_TOKEN" -H "Content-Type: application/json" -d '{}'
```

Force fresh provider calls (spends credits): body `{"force": true}`.

Add a manually found email:

```powershell
curl.exe -X POST http://localhost:8787/api/leads/<lead_id>/manual-email `
  -H "Authorization: Bearer $env:API_TOKEN" -H "Content-Type: application/json" `
  -d '{\"email\":\"jane@acme.com\",\"note\":\"found on firm website\"}'
```

## 7. Deploy

```powershell
cd apps/worker
npx wrangler secret put DATABASE_URL        # repeat for every secret in .env.example
npx wrangler deploy
```

Then register the Inngest app at `https://<worker-url>/api/inngest` in the Inngest Cloud
dashboard and confirm `GET /api/health` shows `inngest.configured: true`.

## 8. Secret rotation

Rotate a key at the provider, then `npx wrangler secret put <NAME>` and redeploy. Secrets
are never stored in git, logs, or `provider_responses.request_payload`.
