# Handover: hygiene-v (Markeye), state on 2026-10-30

Paste this file into a new Kiro session, or say "read `tasks/HANDOVER.md` first". The steering
files in `.kiro/steering/` (product, conventions, code-map, build, build-queue) load on their
own and hold the full rules. This file is the short version plus where we are today.

## Who and how to work

- Owner: Nihal Mishra, non-technical, in India. Short, plain-language replies. No en or em
  dashes anywhere (chat, docs, code, commits). End long replies with a "Weak points" section.
- Show the plan first and wait for "yes" before changing anything big.
- Always commit and push every step.
  - Docs only (`.md`, `tasks/`, `.kiro/steering/`): commit and push straight to `main`.
  - Any code or config: branch `markeye-<num>-<slug>`, PR into `main`.
- Every code PR: wait for CI, CodeRabbit and Macroscope (Macroscope is set to Always run; if it
  has not posted after about 5 minutes, comment `@macroscope-app please review this PR.`).
  Read every finding, fix the valid ones, reply on the rest with a reason, repeat until clean,
  then tell the owner "merge" or "not yet". Merge only when he says so.
- After each finished piece of work: move the Linear issue and add a comment with the PR link,
  and update `.kiro/steering/build-queue.md`.
- When the owner asks to "create a workflow", launch a visible Kiro workflow run.
- Secrets live in `apps/worker/.dev.vars` (git-ignored). Never print values, only key names.
- The repo will go public: no real lead names, emails, LinkedIn URLs, account ids or tokens in
  code, tests, fixtures or commit messages. Real leads stay in git-ignored `data/*.csv`, Neon
  and Airtable.
- Never send email. The only outreach is M9 below.
- `dry_run` is the default. Every live step needs the owner's OK for that exact step.
- Never change the yc-outreach repo (copying ideas from it is fine).
- Don't ask the owner how he found a founder's details.
- Kiro blocks the agent from writing `.kiro/settings/` (MCP config). Give the owner a command
  with a full path instead. An earlier relative-path command wiped the global MCP file
  `C:\Users\nihal\.kiro\settings\mcp.json`; it now has only apollo and linear.

## Phase 1: lead hygiene (done for rows 1 to 40)

- Merged in PR #8 (MARKEYE-102 Done). Airtable rows 1 to 40: ready_for_phase_2 27,
  manual_review 10, exclude 3.
- Tools on `main`:
  - `pnpm hygiene:run-rows -- --rows "1-40" [--live --parallel --published --finders]`
  - `pnpm hygiene:approve-email -- --row N [--checker kickbox | --evidence "..." | --reject "..."] --yes`
  - `pnpm hygiene:founder-search`, `pnpm hygiene:linkedin-check`, `pnpm tools:screen`
- Checker order: Emailable, Kickbox, Bouncer. Catch-all rule: promote only if the address is
  on the firm's own site or two independent sources name it.
- Credits left (about): Emailable 218, Kickbox 89, Bouncer 42, BounceBan 91. Prospeo and
  Hunter free tiers, a few used. Tomba free, about 5 calls a day.
- Leftover, not blocking: Tomba lookups for catch-all rows 32, 34, 35 and 36.
- Not started: the remaining 203 leads (MARKEYE-78), in batches of 40 with the same method.

## M9: LinkedIn outreach (built in dry run, merged)

Goal: send a plain LinkedIn connection request (no note, no message) to verified leads, at a
safe pace, and track who accepts.

Decisions (all by the owner):
- **HeyReach** sends from the owner's own standard LinkedIn account (ban risk accepted).
  LinkedIn's official API and Zernio cannot send connection requests.
- **Inngest on the existing Cloudflare Worker** schedules and paces. No Temporal, no Render.
  Works with the laptop off.
- **20 requests per day, every day including weekends** (owner, 2026-10-30; was weekdays),
  **09:00 to 13:00 New York time** (about 18:30 to 22:30 India until the US clock change on
  1 Nov, then 19:30 to 23:30),
  random gaps. HeyReach proxy region stays India.
- **Owner's switch**: only leads whose Airtable `linkedin_status` is `linkedin_live` are sent,
  read right before each send. A change he makes is saved in Neon as a permanent hold
  (`skipped_owner_hold`) that a later sync never undoes. `LINKEDIN_OUTREACH_PAUSED=true` stops
  every send.
- **Never send twice**: before each send, HeyReach `MyNetwork/IsConnection`. Connected means
  `already_connected` (counted as accepted). HeyReach "already invited" means `sent_manually`.
  The owner can also set `sent_manually` in Airtable. The scout tracks those until they accept.
  No up-front read-only sweep.
- **Scout**: HeyReach webhooks to the Worker plus an Inngest check twice a day. Writes status to
  Airtable and posts each acceptance and a daily summary to the owner's Slack channel.

What PR #9 built (merged 2026-10-30, merge commit `847edad`, 7 bot rounds, 25 findings fixed,
about 694 tests green):
- `apps/worker/src/pipeline/linkedin-outreach.ts`, `pipeline/outreach-services.ts`
- `agents/linkedin-outreach.agent.ts`
- `services/heyreach.service.ts`, `services/airtable-outreach.service.ts`, `services/slack.service.ts`
- `inngest/functions/linkedinOutreach.ts`, `lib/timezone.ts`
- HeyReach webhook route in `api/app.ts`, cron changes in `wrangler.toml`
- New table `linkedin_outreach`: migrations `drizzle/0001_clever_tag.sql` and
  `0002_confused_frightful_four.sql`. **Not applied to Neon yet.**
- `docs/adr/0004-linkedin-outreach.md`, `docs/RUNBOOK.md` section 9 (incl. "When the HeyReach
  trial ends")
- `pnpm outreach:dry-run` (no network, no sends)

Accounts and setup:
- HeyReach trial started 2026-10-28, ends about 2026-11-11. After that, sending and acceptance
  tracking stop.
- HeyReach API: base `https://api.heyreach.io/api/public`, header `X-API-KEY`.
- HeyReach campaign "CFO Leads": id in `HEYREACH_CAMPAIGN_ID`, status DRAFT, 0 leads, one step
  (plain connection request, no note), auto-withdraw after 21 days, 09:00 to 13:00 New York,
  sender = owner. Owner must start it and add Saturday and Sunday to its schedule.
- Check in HeyReach settings that the daily connection limit is 20 (25 or 40 was seen once).
- Airtable base "Lead Hygiene List", table `Leads`: owner added `li_request_status` (single
  select: not_sent, scheduled, sent, sent_manually, already_connected, accepted,
  skipped_owner_hold, pending_expired, failed), `li_request_sent_at` and `li_accepted_at`
  (date and time, America/New_York). Checked by API 2026-10-30.
- Slack incoming webhook (app "alerts") created; URL in `SLACK_WEBHOOK_URL`.

`.dev.vars` keys for M9 (names only):
- Set: `HEYREACH_API_KEY`, `HEYREACH_CAMPAIGN_ID`, `HEYREACH_WEBHOOK_SECRET`,
  `SLACK_WEBHOOK_URL`, `LINKEDIN_OUTREACH_MODE` (dry_run), `LINKEDIN_DAILY_LIMIT` (20),
  `LINKEDIN_SEND_WINDOW` (09:00-13:00), `LINKEDIN_SEND_TIMEZONE` (America/New_York).
- Not in `.dev.vars` yet: `HEYREACH_TRIAL_ENDS_ON` (optional, YYYY-MM-DD; set it to the trial
  end day so sending stops on time) and `LINKEDIN_OUTREACH_PAUSED` (defaults to false).
- Inngest keys (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) are filled but untested until deploy.

Linear (workspace markeye, team MARKEYE, project P-MARKEYE-6, milestone "M9: LinkedIn outreach"):
- MARKEYE-147 ADR and setup, 148 send workflow, 149 scout and Slack: Done (PR #9).
- MARKEYE-75: deploy the Worker and register Inngest. Next.
- MARKEYE-150: live gate (5-lead pilot, then the rest).

## Next steps, in order (each live step needs the owner's OK)

Done on 2026-10-30:
- `pnpm outreach:dry-run` on `main`: 5 synthetic leads planned 09:12 to 12:26 New York, all
  sent in fixtures, 1 accepted by the scout, nothing real called.
- Migrations 0001 and 0002 applied to Neon (`linkedin_outreach` table, empty; 243 leads
  intact). `pnpm db:migrate` needs `DATABASE_URL` in the shell (load it from `.dev.vars`).
  Never run the repository contract test against this database; it empties every table.
- Worker deployed (dry run) with 39 secrets from `.dev.vars` via `npx wrangler secret bulk`
  (skipped RUN_MODE, LOG_LEVEL, LINKEDIN_OUTREACH_MODE, INNGEST_DEV; SENTRY_ENVIRONMENT set
  to production). `/api/health` ok, Inngest Cloud registered (`PUT /api/inngest`). Wrangler
  is logged in to the owner's Cloudflare account. Worker URL: `npx wrangler deployments list`.
- HeyReach webhooks NOT created: HeyReach refuses them while the campaign is DRAFT.

- PR #10 merged 2026-10-30 (merge `c73562b`): weekend flag `LINKEDIN_SEND_WEEKENDS`, flaky
  Bright Data timer test fixed, and `wrangler.toml` now has `RUN_MODE=live`,
  `LINKEDIN_OUTREACH_MODE=live`, `LINKEDIN_SEND_WEEKENDS=true`. Deployed, health says live,
  Inngest re-synced. Worker secrets: `LINKEDIN_DAILY_LIMIT=5` (pilot),
  `HEYREACH_TRIAL_ENDS_ON=2026-11-11`. Stop switch: `npx wrangler secret put
  LINKEDIN_OUTREACH_PAUSED` with `true`.
- 27 leads in Neon are ready_for_phase_2 and linkedin_live.

- Owner started the campaign; both HeyReach webhooks created and active.
- **Sending is PAUSED** (`LINKEDIN_OUTREACH_PAUSED=true`). The owner had sent requests by
  hand and did not remember to whom. HeyReach's API cannot list pending invites, so he
  pasted LinkedIn's Sent invitations page (239 of 386). 11 leads matched and are now
  `sent_manually` in Airtable, including 4 of the 5 first pilot picks. Owner rule now:
  verify the list before every batch.
- Verified next leads (not connected, not invited): rows 10, 11, 12, 13, 15, then 16, 17,
  18, 20, 22. Owner said go; the 11 are also sent_manually in Neon; sending unpaused 2026-10-30. Owner then raised the limit to 20 (secret `LINKEDIN_DAILY_LIMIT=20`); 20 verified leads queued.
- MARKEYE-151 merged (PR #11, `e6d37f3`) and deployed; alert test passed (Slack 7/7, Inngest job failed on purpose, Sentry and Cloudflare events sent; PR #12 makes the crash a real Worker exception). Owner connected Sentry and Cloudflare Issues to #alerts-linkedin; all 4 alert paths confirmed in Slack. MARKEYE-151 Done. Built: send to every linkedin_live lead, same-day refill of skipped
  slots, Slack alert for every step plus Sentry warnings, `/api/alerts/test` false alarm,
  rows 4 and 19 fixed in Neon.

1. Owner OK on the verified list, then `"false" | npx wrangler secret put
   LINKEDIN_OUTREACH_PAUSED` (in `apps/worker`).
2. MARKEYE-151: PR, both bots, merge, deploy, alert test confirmed by the owner.
3. LinkedIn check for rows 41 to 243 in batches of 40.
4. Clean pilot and owner OK: `LINKEDIN_DAILY_LIMIT` secret back to 20.
3. Older items waiting on the owner: Sentry test event, MARKEYE-95 Attio scope (then 96),
   MARKEYE-97 license, markeye-bot credentials, credit-gap decision for the remaining leads.

## Weak points

- The HeyReach trial ends about 2026-11-11, so deploy and pilot should happen in the next few
  days. Each day lost is up to 20 fewer requests.
- Migrations are not applied, so a deploy before `pnpm db:migrate` will fail on the new table.
- Some ban risk remains even at 20 a day. The 5-lead pilot is the check.
- The HeyReach daily limit in its own settings should match 20; our code caps at 20 either way.

## Update 2026-10-30 evening

- PR #13 merged (`868bb00`): daily LinkedIn check of the next 20 leads at 07:00 New York (MARKEYE-152) and Airtable edits and new rows to Neon every 30 minutes at :15/:45 (MARKEYE-153). Migration 0003 applied (table `airtable_changes`). Deployed.
- MARKEYE-154 open: Cloudflare free plan allows 50 outside calls per Worker run. The first 20-lead day run failed after planning 10. `LINKEDIN_DAILY_LIMIT` is 5 until PR #14 splits the work into small steps. Owner cannot pay for Workers Paid.

