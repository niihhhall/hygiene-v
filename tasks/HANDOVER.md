# Handover: hygiene-v, LinkedIn outreach phase (M9)

Written 2026-10-29 to continue in a new Kiro session. Paste this file, or say "read
`tasks/HANDOVER.md` first". Also read the steering files in `.kiro/steering/` (product,
conventions, code-map, build, build-queue); they load automatically.

## Who and how to work

- Owner: Nihal Mishra, non-technical, in India. Short, plain-language replies, no en or em
  dashes, end long replies with "Weak points".
- Show the plan first and wait for "yes" before changing anything big.
- Always commit and push every step. Docs (`.md`) go straight to `main`; code goes on a branch
  `markeye-<num>-<slug>` and through a PR.
- Every code PR: CI, then CodeRabbit and Macroscope (comment `@macroscope-app please review this
  PR.` if it has not posted after about 5 minutes). Read every finding, fix valid ones, reply
  on each thread, repeat, then tell the owner "merge" or "not yet". Merge only when he says so.
- After each piece of work: update Linear (state + comment) and `.kiro/steering/build-queue.md`.
- Never print `.dev.vars` values; refer to keys by name. No real lead names, emails or LinkedIn
  ids in code, tests, fixtures or commit messages (the repo will go public).
- Kiro blocks the agent from writing `.kiro/settings/` (MCP config). Give the owner a command
  with a full path instead. Never write MCP files with a relative path (an earlier command ran
  in the home folder and wiped the global MCP settings; only Apollo and Linear were re-added).

## Where things stand

- Phase 1 (lead hygiene) for the first 40 Airtable rows is done and merged (PR #8, MARKEYE-102
  Done): ready_for_phase_2 27, manual_review 10, exclude 3. 484 tests pass on `main`.
- Leftover, not blocking: Tomba lookups for 4 catch-all rows (free plan allows about 5 calls a
  day).

## The new phase: M9 LinkedIn outreach (nothing built yet)

Goal: send a plain LinkedIn connection request (no note, no message) to the verified leads,
pace it safely, and track who accepts.

Decisions (all by the owner):
- **HeyReach** sends, from the owner's own standard LinkedIn account. He accepted the ban risk.
  LinkedIn's official API and Zernio cannot send connection requests.
- **Inngest on the existing Cloudflare Worker** does the scheduling and pacing. **No Temporal**
  and no Render (decided 2026-10-29): works with the laptop off and costs nothing.
- **20 requests per weekday**, inside **09:00 to 13:00 New York time** (about 19:30 to 23:30 in
  India), random gaps between requests.
- **Owner's switch**: only leads whose **Airtable `linkedin_status` = `linkedin_live`** are sent.
  Read Airtable for the lead right before each send. Airtable sync normally overwrites
  `linkedin_status` from Neon, so an owner change seen at send time must be saved in Neon as an
  outreach hold and never undone by a later sync.
- **Already sent by hand**: the owner sent requests to some leads himself. Before each send,
  HeyReach "Is connection" decides: connected = `already_connected` (no request); HeyReach
  "already invited" = `sent_manually`. The owner can also set `sent_manually` in Airtable. The
  scout tracks `sent_manually` leads until they accept. No up-front read-only sweep (owner).
- **Scout**: HeyReach webhooks to the Worker plus an Inngest check twice a day; writes
  sent / accepted / pending to Airtable; posts each acceptance and a daily summary to the
  owner's Slack channel.
- Same repo (hygiene-v), new phase. Dry run first, then a 5-lead live pilot, then the rest.

Accounts and setup done:
- HeyReach trial started 2026-10-28, ends about 2026-11-11 (acceptances after that are not
  tracked automatically). Proxy region: India. LinkedIn account connected, login valid, daily
  connection limit set to 20.
- HeyReach campaign "CFO Leads": id in `HEYREACH_CAMPAIGN_ID` (692808), status DRAFT, 0 leads,
  lead list "Hygiene List" (empty), one step "connection request", note empty, auto-withdraw
  after 21 days, Mon to Fri 09:00 to 13:00 New York, sender = owner, exclude options on.
  Do not launch it until pilot day.
- HeyReach API checked: base `https://api.heyreach.io/api/public`, header `X-API-KEY`;
  `GET /auth/CheckApiKey` 200; `POST /li_account/GetAll` and `POST /campaign/GetAll` work.
  Still to confirm in the docs: adding one lead to a campaign, whether a DRAFT campaign accepts
  leads, and the webhook event for "connection accepted".

`.dev.vars` (apps/worker, git-ignored) keys for this phase:
- Filled: `HEYREACH_API_KEY`, `HEYREACH_CAMPAIGN_ID`, `HEYREACH_WEBHOOK_SECRET` (random,
  generated), `LINKEDIN_OUTREACH_MODE=dry_run`, `LINKEDIN_DAILY_LIMIT=20`,
  `LINKEDIN_SEND_WINDOW=09:00-13:00`, `LINKEDIN_SEND_TIMEZONE=America/New_York`.
- Still empty: `SLACK_WEBHOOK_URL` (owner to create a Slack incoming webhook for his channel).
- Inngest keys (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) are filled from Phase 1 but untested.

Linear (team MARKEYE, project P-MARKEYE-6, milestone "M9: LinkedIn outreach"):
- MARKEYE-75: deploy the Worker and register the Inngest app (prerequisite; needs the owner to
  log in to Cloudflare once; production step needs his OK).
- MARKEYE-147: ADR 0004 scope change and setup (Airtable columns `li_request_status`,
  `li_request_sent_at`, `li_accepted_at`; env keys).
- MARKEYE-148: Inngest send workflow with the HeyReach adapter, dry run first, owner's switch.
- MARKEYE-149: scout for acceptances, Airtable writes, Slack alerts.
- MARKEYE-150: gate: 5-lead live pilot, then the rest at 20 per day.

## Next steps

1. Owner adds `SLACK_WEBHOOK_URL`. The build workflow was started 2026-10-29 without it
   (Slack is optional in dry run; alerts fall back to logs).
2. Agent launches one Kiro workflow that plans, builds (dry run only), reviews, opens the PR,
   runs the bot review loop, commits every step, and ends with "merge" or "not yet". Scope:
   MARKEYE-147, 148 and 149 in dry-run mode. Start by reading HeyReach's API docs for
   add-lead-to-campaign and webhooks.
3. After the owner merges: deploy the Worker (MARKEYE-75) with him, register Inngest, set the
   HeyReach webhook to the Worker.
4. Pilot (MARKEYE-150): owner launches the campaign, 5 real requests, check for any LinkedIn
   warning, Airtable and Slack. Stop at the first warning. Then the rest at 20 per day.

## Weak points

- The HeyReach trial ends about 2026-11-11, so the build and review should finish in 1 to 2 days.
- Some ban risk remains even at 20 a day; the 5-lead pilot is the check.
- Airtable sync can overwrite the owner's `linkedin_status` change; the send step must treat a
  change it sees as a permanent hold.
