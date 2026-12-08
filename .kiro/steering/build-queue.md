# Build queue: where we are, what's next

Snapshot on 2026-10-30. Linear and git are the source of truth. Keep this file and Linear up
to date after every piece of work (see `conventions.md`).

## State

- M1: Foundation, M2: Hygiene agents, M3: Workflows & API, M4: Airtable sync and M5: Testing &
  10-lead dry run are Done in Linear. MARKEYE-71 (dry run gate) was approved by the owner on
  2026-10-27.
- M6: Live calibration & rollout. Set up and loaded: Neon (7 tables), Airtable base "Lead
  Hygiene List" (id in `AIRTABLE_BASE_ID`, table `Leads`, 22 fields checked), Bright Data, three
  email checkers, and all 243 leads in Neon and Airtable (`pnpm hygiene:import`, about 40 s).
- **MARKEYE-76 In Review: live calibration done on 2026-10-27** (first 10 masked leads,
  exhaustive). Result: ready_for_phase_2 7, manual_review 2, no_valid_email 1; 8 verified
  emails, all in Airtable. 55 Bouncer credits used (45 left); Emailable 250 and Kickbox 100
  untouched. Pattern safe rates: first 55%, flast 36%, first.last 9%, firstlast 0%,
  first_last 0%. Learned order: first, flast, last, lastfirst, first.last, firstlast,
  first_last. Estimate for the other 233 leads: about 419 credits (range 336 to 503) against
  395 free credits left, so some leads may end as verification_deferred. Details are in the
  Linear comment on MARKEYE-76.
- Findings from the live run (MARKEYE-74): Bright Data returned `dead_page` with "The profile
  is hidden or private." for one lead, which we classed linkedin_not_found (likely should be
  linkedin_unknown); `hygiene:sample` has no request-level retry and stopped once on a dropped
  Neon request; a crashed step left one agent run stuck in `running`; Bright Data credits are
  recorded as 0; the LinkedIn name for a one-word CSV name can end in a credential (`First Last, CPA`) and the tool used `CPA` as the last name, so 4 of 5 email guesses for that lead were junk. One fix PR is proposed, waiting for the owner's OK.
- Parallel test (2026-10-27, about $0.07 spent): no LinkedIn URL and no email found for the 2 test leads. The lead without a LinkedIn link turned out to have the wrong contact name in the CSV; the owner found the founder's profile by hand and corrected name, title and LinkedIn in Airtable. Airtable edits to system-owned columns are overwritten by the next sync, so the correction was also applied in Neon (profile live, name and company match). That lead stays in manual_review (past campaign said the email changed).
- Owner corrected Airtable rows 1 to 3, 12, 14 and 19 by hand (name, company, LinkedIn, email). Those 6 emails are saved in Neon as `manual` candidates, status pending, not yet verified. Rows 4 to 9 checked on 2026-10-27 with the owner's founder-search method: 1 ready, 2 manual_review (catch-all domain; hidden LinkedIn and the contact is an analyst, not the founder), 3 exclude (past reply not interested). 3 Bouncer credits used, so 42 left. Proposed founder-discovery step is on MARKEYE-102 (needs a PR).
- Founder search, MARKEYE-102 (step-by-step test, 2026-10-27; merged in PR #8, issue Done):
  - Step 1, link format: rows 26 to 30, all in the right form.
  - Step 2, Bright Data batch (one trigger for all URLs): 5 profiles in 31 s, all live and
    matching, Airtable synced. A plain no-login open got HTTP 999 on 4 of 5, so Bright Data
    is needed.
  - Step 3, Google search through the Bright Data SERP zone (`BRIGHTDATA_SERP_ZONE`), built
    as `pnpm hygiene:founder-search -- --rows "5,26-30"`. It is read-only: leads are not
    changed, and results are cached 7 days in provider_responses. Queries: name + company,
    company only, and company + founder words off LinkedIn. Score S = 0.45 N + 0.35 C + 0.20 T;
    accept only at S >= 0.75 with a company match.
  - Retest on 6 leads: 6 of 6 found the current profile (18 searches, about 1 minute). Fixes
    found in the test:
    - Nickname matching (Bob = Robert).
    - Most company words must match.
    - Wrapped google.com/goto links are skipped.
    - Bright Data's 15 s "query recently failed" block is waited out.
    - Empty answers are retried, with at most 4 searches at a time.
  - It also lists other people at the company with a founder title for review (one lead:
    one more Fractional CFO at the same firm).
  - Rows 31 to 40: Bright Data open is the main check (8 of 10 pass, now counting the
    company named in the profile's About text). Google search alone found only 5 of 10, so
    it is the second check, used when the profile's current company differs. One more lead
    was confirmed from the firm's own team page; one stays manual_review (profile shows
    another employer and the firm website blocks all access). Result: 9 of 10 verified.
- Do not run the repository contract test against this database: it TRUNCATEs every table.
  It only uses `TEST_DATABASE_URL`, which must point at a throwaway branch.
- M7: Monitoring & CRM: MARKEYE-94 Sentry is Done (PR #6). MARKEYE-95 Attio scope decision
  (ADR 0003) and MARKEYE-96 Attio sync (blocked by 95) are open.
- M8: Open source release: MARKEYE-97 license, MARKEYE-98 history audit, MARKEYE-99 sample
  CSV, MARKEYE-100 contributor docs, MARKEYE-101 harden GitHub and go public (blocked by 97 to
  100). Repo is PRIVATE today. Checked: no `.csv`, `.env` or `.dev.vars` was ever committed.
- Scope change: Attio CRM sync was out of scope in `docs/PHASE_1_SPEC.md` §1. The owner asked
  for it on 2026-10-26; MARKEYE-95 records the decision before any code.
- `main` is green. `pnpm check` passes (about 694 tests after PR #9). The dry run is deterministic and needs no
  network.
- Merged: PR #1 to #13. PR #13 (daily LinkedIn check + Airtable to Neon, 2026-10-30, 39 bot findings fixed or answered, 756 tests; migration 0003 applied). PR #12 (alert test crash reaches Cloudflare Issues, 2026-10-30). PR #11 (every verified lead, refill, alerts, alert test, 2026-10-30). PR #10 (weekends, outreach live, 2026-10-30). PR #9 (M9 LinkedIn outreach, dry run, 2026-10-30). PR #8 (MARKEYE-102, 2026-10-27): LinkedIn check, founder search,
  email finders, published-address step, run-rows, approve-email, tools:screen; 24 bot
  findings fixed, none new on the second pass. PR #5: Bright Data timeout fix. PR #6: Sentry, with three privacy fixes
  from the bots (stays off without scrub hooks, no request data collected, DB query params
  stripped); the Sentry dashboard event is not yet confirmed by the owner. PR #7: fast import.
  Docs go straight to main; code goes through a PR.
- Review bots on GitHub: CodeRabbit and Macroscope. Macroscope reviews when mentioned
  (`@macroscope-app`); setting Correctness = Always run in its app makes it automatic.
- Linear project "Lead Hygiene & Verification", status In Progress. Milestones use
  `M1: Foundation` style names (no dashes).
- Linear app user `markeye-bot` exists (OAuth app). Not connected yet.

## Next, in order

1. Owner reviews the calibration results (MARKEYE-76, then the MARKEYE-77 gate): confirm the
   learned order and choose how to cover the credit gap (see Waiting on owner).
2. Owner confirms the Sentry test event in the dashboard.
3. **Done: MARKEYE-74** (PR #19 merged `2f7e4ff`, 2026-12-08): every `TODO(confirm-schema)` checked
   against live answers; hidden LinkedIn profiles are linkedin_unknown, and the 15 such leads were
   moved to manual_review. Deploy pending: wrangler login expired on the owner's PC. MARKEYE-73
   Done (health all configured).
4. MARKEYE-75: deploy the Worker and register the Inngest app.
5. MARKEYE-102: LinkedIn method approved by the owner on 2026-10-27 for the first 40 Airtable
   rows (owner reviews the manual_review ones by hand). Use the same method for every later
   batch of 40: Bright Data open first (name + company, also in About), then Google and the
   firm's team page, else manual_review.
6. Email finding for the first 40 rows (owner plan, 2026-10-27), in this order:
   1. Fix the "CPA as last name" bug first (MARKEYE-74), so guesses use the real name.
   2. Guesses from the verified LinkedIn name, kept only if they start with the masked first
      initial, tried in learned order (first, flast, last, ...), with nickname and formal name.
   3. Check each guess through Bouncer, then Emailable, then Kickbox; stop at the first safe.
   4. Catch-all domain or no safe guess: one Parallel.ai search for a published email (with
      a dollar cap). Any email it finds is checked again by the checkers.
   5. Parallel finds nothing: the lead is no_valid_email. Skip excluded leads (no credits).
   Owner approves each live step. Outreach drafts are Phase 2, not built here.
   Built and run on 2026-10-27 (`pnpm hygiene:run-rows -- --rows "..." --live --parallel
   --finders`; it reads leads from Neon and never rewrites them from the CSV). Checker order
   is now Emailable, Kickbox, Bouncer. Result for the first 40 rows: 25 with a verified
   email, 12 catch-all (finder suggestion in notes, not promoted), 3 excluded. Credits:
   Emailable 32, Prospeo 7, Hunter 10, Parallel 0 (no lead ended no_valid_email). Fixed on
   the way: Prospeo 429 (finders now 1 request per second) and a lone emoji half that made
   Postgres reject a LinkedIn row.
   Catch-all rule (owner OK 2026-10-27), copied from yc-outreach (that repo unchanged): read
   the firm's own pages (Bright Data unlocker zone `BRIGHTDATA_UNLOCKER_ZONE`) and Google
   "@domain"; promote a catch-all address only if it is on the firm's own site or two
   independent sources name it. Run with `--published --finders`. Nickname list vendored
   (carltonnorthern/nicknames, Apache-2.0). Airtable check after the run: ready_for_phase_2
   23, manual_review 14 (11 catch-all, 3 with an email but another reason), exclude 3. Only 1
   catch-all lead was confirmed; most firm sites gave 0 to 2 readable pages and no personal
   address. Rows 7 to 9 (excluded) show an email in Airtable that Neon does not have.
   Kickbox second opinion on the 11 catch-all suggestions: 2 deliverable on a domain Kickbox
   says is not catch-all; owner approved both (`pnpm hygiene:approve-email -- --row N --yes`).
   Airtable now: ready_for_phase_2 25, manual_review 12, exclude 3. Kickbox about 89 left.
   Apollo free plan cannot reveal emails (API key and MCP connector both paid only).
   BounceBan (`BOUNCEBAN_API_KEY`, 91 credits left) and Tomba (`TOMBA_API_KEY`,
   `TOMBA_API_SECRET`, free plan, about 5 API calls a day) checked the 9 catch-all leads:
   BounceBan gives 97 to every catch-all address (weak hint only); row 38 got 99 on a
   non-catch-all domain; row 35 undeliverable; Tomba matched Hunter on row 31. Proposed:
   promote rows 31 and 38, drop row 35's suggestion. Owner approved; done with
   `pnpm hygiene:approve-email -- --row N --evidence "..." --yes` (and `--reject`). Airtable
   rows 1 to 40: ready_for_phase_2 27, manual_review 10, exclude 3. Tomba lookups for rows
   32, 34, 35 and 36 are left for the next day.
   Merged in PR #8 on 2026-10-27.
7. M9: LinkedIn outreach. Built in dry run and merged in PR #9 on 2026-10-30 (merge commit
   `847edad`, 7 bot rounds, 25 findings fixed, about 694 tests). MARKEYE-147, 148 and 149
   Done. HeyReach sends plain connection requests from the owner's own account; Inngest on
   the Cloudflare Worker paces them (20 per day incl. weekends, 09:00 to 13:00 New York);
   the scout writes status to Airtable and posts acceptances to Slack. Airtable fields
   `li_request_status`, `li_request_sent_at`, `li_accepted_at` added by the owner and checked.
   Done 2026-10-30: migrations 0001 and 0002 applied to Neon (3 applied, `linkedin_outreach`
   empty, 243 leads intact); Worker deployed in dry run (MARKEYE-75 Done), 39 secrets loaded
   from `.dev.vars` (not RUN_MODE, LOG_LEVEL, LINKEDIN_OUTREACH_MODE, INNGEST_DEV;
   SENTRY_ENVIRONMENT=production), `/api/health` ok, Inngest Cloud registered. Worker URL:
   Cloudflare dashboard or `npx wrangler deployments list` (not written here, repo goes public).
   PR #10 merged 2026-10-30 (`c73562b`, CodeRabbit 2 findings fixed, Macroscope no issues):
   weekend flag `LINKEDIN_SEND_WEEKENDS`, flaky Bright Data timer test fixed, outreach LIVE
   (`RUN_MODE`, `LINKEDIN_OUTREACH_MODE` live, weekends on). Deployed, health live, Inngest
   re-synced. Secrets: `LINKEDIN_DAILY_LIMIT=5` for the pilot, `HEYREACH_TRIAL_ENDS_ON=2026-11-11`.
   Later on 2026-10-30: owner started the campaign (IN_PROGRESS); both HeyReach webhooks
   created and active; sender account active, no cooldown. Read-only IsConnection on all 40
   verified leads: 0 connected. **Sending PAUSED** (secret `LINKEDIN_OUTREACH_PAUSED=true`):
   the owner's LinkedIn Sent invitations (239 of 386 pasted) matched 11 leads, now
   `sent_manually` in Airtable, including 4 of the 5 first pilot picks (rows 1, 2, 3, 5).
   Verified next leads (not connected, not invited, linkedin_live): rows 10, 11, 12, 13, 15,
   then 16, 17, 18, 20, 22. Owner said go: the 11 are also sent_manually in Neon, sending unpaused. Owner then asked for 15 more: LINKEDIN_DAILY_LIMIT=20 from 2026-10-30, 20 verified leads queued for tonight.
   MARKEYE-151 PR #11 merged 2026-10-30 (`e6d37f3`, 11 bot findings fixed, 709 tests) and deployed at 09:44 UTC. Alert test: Slack 7 of 7 delivered, Sentry warning sent, Inngest `alert-test` Failed on purpose, Cloudflare crash now outcome exception (PR #12). Owner connected Sentry (alert rule to #alerts-linkedin) and Cloudflare Issues (tracking enabled, automation on 1 occurrence); all 4 alert paths confirmed in Slack by the owner. MARKEYE-151 Done. Built: send to every
   linkedin_live lead (no ready_for_phase_2 filter), same-day refill of skipped slots, Slack
   alerts for every step, Sentry warnings, `/api/alerts/test` false alarm. Rows 4 and 19 fixed in
   Neon (done).
   **Done: MARKEYE-152** (PR #13) (branch `markeye-152-daily-linkedin-check`): daily LinkedIn check on the Worker, laptop off. Each send day at 07:00 New York the next 20 unchecked leads (oldest first) get a Bright Data check with the approved name and company rule; match = `linkedin_live` (joins the 09:00 send), mismatch = manual_review, no profile = not found, unreadable = retried once. Airtable sync right away, one Slack line. Setting `LINKEDIN_VERIFY_DAILY` (default 20). No PhantomBuster (owner, 2026-10-30).
   **Done: MARKEYE-153** (PR #13): Airtable to Neon every 30 minutes. An owner edit (value differs from Neon and changed after our last sync) is copied into Neon; watched fields full_name, job_title, company_name, company_domain, linkedin_url, linkedin_status. New link alone = unchecked again (07:00 check); link plus linkedin_live = trusted (owner chose A+B). New Airtable rows become new leads after a duplicate check. Every change logged in a new Neon table `airtable_changes`.
   Remaining:
   1. **Done: MARKEYE-154** (PR #14 merged `f464fd7`, deployed version `b4a7432b` on 2026-10-30, Inngest re-synced, `LINKEDIN_DAILY_LIMIT=20`). Owner sent 21 requests by hand on 2026-10-30 (Airtable Grid view rows 1 to 21); all 24 Airtable sent_manually marks are sent_manually in Neon (none left scheduled), 24 verified leads eligible for 31 Oct. Details: (branch `markeye-154-free-plan-steps`, owner 2026-10-30: he sends today's 20 by hand, Worker must do 20 from 31 Oct). Free plan allows 50 calls per Worker run; the 2026-10-30 day run failed at the 11th lead. Two causes, both fixed: Inngest checkpointing ran many steps in one Worker run (now `checkpointing: false`), and single steps made up to 139 calls. Plan, owner marks, resets, scout, daily check and Airtable import now run in small steps with one bulk lead lookup (`listLeadsWithOutreach`); the daily check polls Bright Data at most 10 times and writes Airtable in its own step. A test counts calls per step: worst step 30 (budget 40). After merge: deploy, Inngest re-sync, `LINKEDIN_DAILY_LIMIT=20` before 13:00 UTC on 31 Oct; mark the leads the owner sent by hand as sent_manually first.
   2. 31 Oct first runs: daily check (20 checked, 13 live) and plan (20) worked on the free plan. The first send stopped with account_warning: the HeyReach sender had authIsValid=false (LinkedIn login lost; owner reconnected) and isActive=false (no running campaign, campaign Finished). Nothing sent; the 20 went back to not_sent. **Done: MARKEYE-155** (PR #15 merged `8bda974`, deployed `d10196c1` on 2026-10-31): stop only on a lost login or a connection cooldown, ignore isActive, Slack names the real reason. Today's HeyReach stop cleared; 20 leads not_sent, waiting for the next run. 31 Oct rerun sent 20.
   3. 1 Nov: only 4 planned (3 sent, 1 failed: HeyReach added 0, failed 0, lead not in the campaign; likely skipped by HeyReach's exclude settings, owner to check). **Done: MARKEYE-173** (PR #16 merged `dd45f06`, deployed `98edb9cf` on 2026-11-01; also: leads without a last name are never planned, 6 cut CSV names fixed from their LinkedIn links and the leads requeued). The 26 unsynced leads are written by the 07:00 New York check's recovery step, before the 09:00 plan. Airtable's single-record GET rejects `fields[]` with 422, so every Airtable write after a LinkedIn check failed and 25 new linkedin_live leads stayed `airtable_sync_status=failed` (not eligible). Fix drops the query string; after deploy the check's recovery and the import write them.
   4. LinkedIn check for rows 41 to 243 in batches of 40; each live lead joins the queue.
   HeyReach trial ends about 2026-11-11. Full context: `tasks/HANDOVER.md`.
8. MARKEYE-78: remaining 233 leads in `learned_order`, then reviewer pass in Airtable.
9. MARKEYE-95 then 96: Attio CRM.
10. M8 open source: 97 (MIT), 98 (audit in docs/OPEN_SOURCE_AUDIT.md), 99 (data/sample_leads.csv) and 100 (CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, issue forms) done on 2026-12-08. 101 done 2026-12-08: the repo is PUBLIC (owner confirmed; history items accepted, no rewrite). PR #18 merged (4709e96); all branches merged, no open PRs.
11. Phase 2 ICP scoring: settle the open questions in `docs/PHASE_2_SCORING_NOTES.md` first.

## Waiting on owner (keys go in apps/worker/.dev.vars)

- Review of the calibration results and the OK for the fix PR (MARKEYE-76, MARKEYE-74).
- Decision on the credit gap for the 233 leads: use Parallel for the leftovers, add a
  fourth checker (ZeroBounce is blocked locally), buy a few credits, or accept some
  verification_deferred leads and finish later.
- Answers for MARKEYE-95 (Attio scope). License chosen: MIT (MARKEYE-97, 2026-12-08).
- markeye-bot: Client ID and Client secret, to post updates as the bot.
- M9 LinkedIn outreach: pilot day choice and go-ahead (MARKEYE-150); exact HeyReach trial end
  date for `HEYREACH_TRIAL_ENDS_ON`. Migrations and deploy are done (2026-10-30). HEYREACH_API_KEY filled and checked 2026-10-29 (1 LinkedIn
  account connected, daily connection limit set to 20). HeyReach trial started 2026-10-28
  (ends about 2026-11-11). HeyReach campaign "CFO Leads" set up as DRAFT, 0 leads, id in
  `HEYREACH_CAMPAIGN_ID`. Send window 09:00 to 13:00 New York, every day (weekends on 2026-10-30). Owner's switch:
  only Airtable `linkedin_status = linkedin_live` leads are sent, read right before each
  send. Context handover for a new session: `tasks/HANDOVER.md`.
  Airtable outreach fields added by the owner and checked by API on 2026-10-30:
  `li_request_status` (single select, the 9 values), `li_request_sent_at` and
  `li_accepted_at` (date with time, America/New_York). `linkedin_status` also has three
  owner-added options (Connected, Pending, Not Connected); any of them on a lead means an
  outreach hold, so the owner tracks requests in `li_request_status` instead.
  Build: PR #9 (MARKEYE-148, dry run only) in bot review, not merged.
- Filled and checked: API_TOKEN, DATABASE_URL, AIRTABLE_API_TOKEN, AIRTABLE_BASE_ID,
  BRIGHTDATA_API_TOKEN, BRIGHTDATA_DATASET_ID (LinkedIn people profiles dataset), BOUNCER_API_KEY,
  EMAILABLE_API_KEY, PARALLEL_API_KEY.
- Filled, not fully tested: KICKBOX_API_KEY (balance permission off on purpose; no real
  email checked yet), INNGEST_EVENT_KEY and INNGEST_SIGNING_KEY (tested at deploy),
  SENTRY_DSN (event not confirmed), ATTIO_API_KEY (read-only check passed).
- Empty on purpose: ZEROBOUNCE_API_KEY (its firewall blocked our local check with error 1020).
  `PARALLEL_ENABLED` stays false in .dev.vars; `run-rows --parallel` turns it on per run.
- Filled and checked 2026-10-27: HUNTER_API_KEY, PROSPEO_API_KEY, BOUNCEBAN_API_KEY,
  TOMBA_API_KEY, TOMBA_API_SECRET. APOLLO_API_KEY empty (free plan cannot reveal emails).
- Bright Data free tier: 5,000 credits per month, 1 credit per profile, hard stop.
- Parallel.ai: owner decided to use it (2026-10-26). Account balance is $80, not 80k credits (corrected 2026-10-27). Task API: base $0.01 per search, core $0.025. MARKEYE-102 will add a dollar cap per run.
- LINEAR_API_KEY is only for the PowerShell Linear scripts. Set it in the shell.
