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

Apply every migration to the production database first (`pnpm db:migrate` with that
`DATABASE_URL`). The LinkedIn outreach functions read the `linkedin_outreach` table, and
the scout cron runs as soon as the app is registered in Inngest, so the Worker must not be
deployed or registered before the migration has succeeded.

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

## 9. LinkedIn outreach

Decision record: `docs/adr/0004-linkedin-outreach.md`. This is the only part of the system
that contacts anyone, and it only sends a plain LinkedIn connection request: no note, no
message, no InMail. HeyReach sends from your own LinkedIn account.

### What it does

- Every send day (Monday to Friday, or every day when `LINKEDIN_SEND_WEEKENDS=true`, which is
  on since 2026-10-30) at 09:00 New York it picks up to 20 leads and sends their requests at random
  times between 09:00 and 13:00 New York, at least 3 minutes apart.
- A lead is picked only when it is `ready_for_phase_2`, has a live LinkedIn profile, and has
  no request yet.
- Right before each request it reads that lead's `linkedin_status` in Airtable. Only
  `linkedin_live` is sent. It also asks HeyReach whether you are already connected.
- A check (the scout) runs every day at 08:00 and 16:00 New York. It looks for accepted
  requests, posts each acceptance to Slack, and at 16:00 posts a short summary.

### One-time setup

0. **Database.** Apply the migration that adds the `linkedin_outreach` table before the
   Worker is deployed or registered in Inngest (see section 7).
1. **Airtable.** In the `Leads` table, create three fields with exactly these names:
   - `li_request_status`: single select with the nine values in the table below.
   - `li_request_sent_at`: date with time.
   - `li_accepted_at`: date with time.

   Only the outreach code writes these fields. The hygiene sync never touches them.
2. **Worker secrets** (`npx wrangler secret put <NAME>` in `apps/worker`):
   `HEYREACH_API_KEY`, `HEYREACH_CAMPAIGN_ID`, `HEYREACH_WEBHOOK_SECRET` (any long random
   text you choose), `SLACK_WEBHOOK_URL`, and optionally `HEYREACH_TRIAL_ENDS_ON` (last trial
   day, `YYYY-MM-DD`).
3. **HeyReach webhooks.** In HeyReach, create two webhooks for the campaign "CFO Leads", one
   for `CONNECTION_REQUEST_SENT` and one for `CONNECTION_REQUEST_ACCEPTED`. Both use this URL:

   ```
   https://<worker-url>/webhooks/heyreach?token=<HEYREACH_WEBHOOK_SECRET>
   ```

   Put the secret's value after `token=`. Treat the full URL like a password.
   HeyReach refuses a webhook for a campaign in DRAFT ("statuses which are not allowed"), so
   create both right after the campaign is started on pilot day. The API call is
   `POST /webhooks/CreateWebhook` with `webhookName` (at most 25 characters), `webhookUrl`,
   `eventType` and `campaignIds`.
4. **Start the campaign** in HeyReach on pilot day. Requests are only sent while the
   campaign is running.

### Dry run (safe, nothing is sent)

```powershell
pnpm outreach:dry-run -- --leads 5
```

It uses made-up leads and fixtures, needs no network, and prints the planned time and status
of each lead after the day run and after the 16:00 check. It refuses to run in live mode.

Outreach is live only when `LINKEDIN_OUTREACH_MODE=live` and `RUN_MODE=live` are both set.
`wrangler.toml` keeps `LINKEDIN_OUTREACH_MODE = "dry_run"`, so going live needs a reviewed
change and your OK for that step (5-lead pilot first, MARKEYE-150).

### Pause everything

Either one works:

- Pause the campaign "CFO Leads" in HeyReach. The system sees it before the next request and
  stops for the day.
- Or in `apps/worker` run `npx wrangler secret put LINKEDIN_OUTREACH_PAUSED` and type `true`.
  To resume, do the same and type `false`.

### Stop one lead

In Airtable, change the lead's `linkedin_status` from `linkedin_live` to anything else. This
works even after the lead was scheduled for today. The lead gets `skipped_owner_hold` and is
never sent, even if a later sync writes `linkedin_live` back. This is permanent: to undo it,
a developer has to clear the hold in the database.

### Requests you sent by hand

If you already sent a request to a lead on LinkedIn, set its `li_request_status` in Airtable
to `sent_manually`. The next check (08:00 or 16:00) takes it over: the system never sends that
lead a request, and marks it `accepted` when the person connects. You do not have to catch
every one: before each request the system also asks HeyReach whether you are already
connected, and HeyReach reports an earlier invitation.

### What `li_request_status` means

| Value | Meaning |
|---|---|
| `not_sent` | No request yet. The lead can be picked on a later send day. |
| `scheduled` | Picked for today; the request goes out at the planned time. |
| `sent` | The request was handed to HeyReach, which sends it within minutes. |
| `sent_manually` | You (or an earlier invitation) already sent a request. We never send one. |
| `already_connected` | You were already connected. Counts as accepted; no request sent. |
| `accepted` | The person accepted. Posted to Slack once. |
| `skipped_owner_hold` | You changed `linkedin_status` in Airtable. Never sent. |
| `pending_expired` | No answer after 21 days. HeyReach withdraws the request. |
| `failed` | HeyReach could not send it. The reason is in the database (`detail`). |

### Slack

Slack posts only happen in live mode: one message per accepted request, a summary at 16:00
New York, and one note if the trial ends or HeyReach refuses the key. In dry run nothing is
posted, even when `SLACK_WEBHOOK_URL` is set. If `SLACK_WEBHOOK_URL` is empty in live mode,
the alerts only go to the Worker log.

### When the HeyReach trial ends

After `HEYREACH_TRIAL_ENDS_ON`, or as soon as HeyReach refuses the API key, sending and the
checks stop and Slack gets one note. Acceptances after that are not tracked; check LinkedIn
by hand. With a new key, a developer has to reset the `heyreach` row in `provider_health`.
