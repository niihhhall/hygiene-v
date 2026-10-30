# Product: what hygiene-v is (read by all Kiro agents)

## One line

Markeye Phase 1: take a lead CSV of 243 US fractional CFOs, CPA firm owners and bookkeeping
firm owners and turn it into a verified, review-ready list. **It never sends email.**

## Who

- Owner/operator: Nihal Mishra (non-technical; plain-language replies, short).
- Linear: workspace `markeye`, team `MARKEYE`, project `P-MARKEYE-6`
  "Lead Hygiene & Verification" (status In Progress). Issues MARKEYE-36 … MARKEYE-78.
- GitHub: `niihhhall/hygiene-v`.

## Pipeline (per lead)

normalize → LinkedIn existence check (Bright Data) → reconstruct masked emails from name
patterns → verify candidates through Bouncer → Emailable → Kickbox → ZeroBounce →
decide `next_action` → persist to Neon → sync review fields to Airtable.

## The data

- `data/cfo_leads_cleaned.csv` (git-ignored PII). 243 rows, no duplicate ids.
- 234 emails masked as `x****@domain` (only the first initial is known), 9 full emails.
- 9 leads have prior replies (hot_lead 2, not_interested 3, out_of_office 3, email_changed 1).
- Every lead has its own domain, so the domain cache only helps within a lead.

## Rules that define the product

- Promotion: a lead gets `verified_email` only if exactly one candidate is `safe`, it is not a
  role address (info@, hello@ …), and it starts with the masked first initial.
- A verifier verdict is final. Failover to the next provider only when a provider is
  unavailable (429/5xx/timeout after retries, auth, out of credits).
- LinkedIn `linkedin_not_found` only on an explicit not-found code; blocks, rate limits and
  timeouts are `linkedin_unknown`.
- Credits: 550 free across the four verifiers; hard stop `VERIFICATION_CREDIT_BUDGET=500`.
- Rollout is gated by the owner, in order: 10-lead dry run → live calibration on 10 leads
  (`exhaustive`, ~50 credits) → pattern report review → remaining 233 in `learned_order`.

## Outcomes

`email_status`: verified · multiple_valid_manual_review · catch_all_manual_review ·
no_valid_email · verification_deferred.
`next_action` (first match wins, `agents/hygiene-outcome.agent.ts`): exclude → manual_review →
no_valid_email → needs_enrichment → ready_for_phase_2 → manual_review.

## Out of scope

Sending email, sequences, copywriting, reply classification, meeting booking.

## LinkedIn outreach phase (owner request, 2026-10-27; milestone M9: LinkedIn outreach)

The one exception to "never contacts anyone", decided by the owner with the ban risk known.

- Sends a plain LinkedIn connection request (no note, no message, no InMail) to **every lead
  with a live, verified LinkedIn profile** (owner rule 2026-10-30, MARKEYE-151): email status,
  manual_review and past "not interested" replies do not matter. All 243 leads, and every
  future lead, get one request once their LinkedIn check marks them `linkedin_live`.
  Owner's own LinkedIn account (standard, not Premium).
- **Daily LinkedIn check on the Worker (owner, 2026-10-30, MARKEYE-152):** 20 leads a day, not big
  batches, 2 hours before the send window, so new leads are checked just before they are sent,
  with the laptop off. Bright Data only (logged out). Mismatches go to manual_review.
- **Airtable edits reach Neon (owner, 2026-10-30, MARKEYE-153):** every 30 minutes the Worker
  copies the owner's Airtable edits to watched lead fields into Neon and creates new rows as leads.
  A new LinkedIn link alone is checked again; link plus `linkedin_live` is trusted. All logged.
- A skipped slot (already invited, already connected, held, failed) is refilled the same day
  with the next eligible lead, so each day reaches its limit while leads and window remain.
- Every step alerts in the owner's Slack channel: morning plan, each send, each failure,
  any stop (LinkedIn limit or warning, HeyReach down, campaign not running, paused),
  acceptances, daily summary. Stops and failures also go to Sentry. `/api/alerts/test`
  fires a false alarm through Slack, Sentry, Inngest and Cloudflare to prove the chain.
- **Inngest** on the existing **Cloudflare Worker** schedules and paces: at most 20 requests
  per day, every day including Saturday and Sunday (owner, 2026-10-30, flag
  `LINKEDIN_SEND_WEEKENDS`), inside a set time window, with random gaps. **HeyReach** (14-day free
  trial, API + webhooks) does the sending. Runs with the owner's laptop off. Temporal was
  considered and dropped (owner decision 2026-10-29): Inngest is already in the stack and free.
  Zernio and LinkedIn's official API cannot send connection requests.
- **No PhantomBuster (owner decision 2026-10-30).** It was considered for profile checks and
  the sent-invitation export and dropped. Bright Data stays the LinkedIn checker, and the
  owner pastes his LinkedIn Sent invitations page before each new batch.
- **Scout agent**: watches HeyReach webhooks (received by the Worker) plus a twice-daily
  Inngest check, writes
  sent / accepted / pending to Airtable, and posts each acceptance to the owner's Slack channel.
- Acceptances arrive with delay (hours), and tracking stops when the HeyReach trial ends,
  so sending starts on day 1 of the trial.
- **Owner's switch (2026-10-29): only leads whose Airtable `linkedin_status` is `linkedin_live`
  are sent.** The status is read from Airtable right before each request, so the owner can
  stop a lead at any time by changing it there, even after it was queued. Airtable sync
  normally overwrites `linkedin_status` from Neon, so an owner change seen at send time is
  saved in Neon as an outreach hold; a later sync must never turn that lead back on.
- **Requests the owner already sent by hand (2026-10-29)**: some leads already got a request
  from the owner on LinkedIn. Never send twice. Right before each send, call HeyReach
  "Is connection" (`MyNetwork/IsConnection`, sender + lead LinkedIn URL): connected means
  `already_connected` (counted as accepted, no request). If HeyReach reports the person was
  already invited, mark `sent_manually` (not an error). The owner can also set `sent_manually`
  in Airtable after checking LinkedIn's Sent invitations page. The scout keeps checking
  `sent_manually` leads and marks them `accepted` when they connect.
- **Before a batch goes out, verify the list (owner rule 2026-10-30).** HeyReach's API only
  knows connections, not pending invites. So the owner pastes his LinkedIn Sent invitations
  page, names are matched against all leads, matches are set `sent_manually` in Airtable,
  and the owner approves the verified next leads before sending is unpaused. On
  2026-10-30, 11 matches were found (4 of the 5 first pilot picks).
- Airtable `li_request_status` values: not_sent, scheduled, sent, sent_manually,
  already_connected, accepted, skipped_owner_hold, pending_expired, failed.
- HeyReach campaign "CFO Leads" (id in `HEYREACH_CAMPAIGN_ID`): one step, plain connection
  request, no note, auto-withdraw after 21 days, 09:00 to 13:00 New York time (schedule must
  include Saturday and Sunday), sender = owner. Live on the Worker since 2026-10-30 (PR #10).
- Dry run first, then a 5-lead live pilot, then the rest. Each live step needs the owner's OK.
- The repo will be public: no real lead data, account ids or tokens in code or fixtures.

## Planned additions (owner request, 2026-10-26)

- **Sentry** error tracking for the whole system, with PII scrubbed (MARKEYE-94).
- **Attio CRM**: one-way sync of reviewed leads. This changes the original "no CRM sync"
  scope; decide details in ADR 0003 (MARKEYE-95) before building (MARKEYE-96).
- **Open source**: the repo will become public (milestone M8: Open source release). Treat
  every file, test, fixture and commit message as public: no real lead data, no secrets,
  no customer names. Real leads stay only in git-ignored `data/*.csv`.
ICP scoring and tiers are Phase 2 (`docs/PHASE_2_SCORING_NOTES.md`); score/tier columns stay
`null` and `agents/lead-scoring.agent.ts` is a placeholder that is not wired in.

## Source documents

Spec `docs/PHASE_1_SPEC.md` · API `docs/API_CONTRACTS.md` · schema `docs/DATABASE_SCHEMA.md` ·
runbook `docs/RUNBOOK.md` · quality bar `docs/CONSTRAINTS.md` · decisions `docs/adr/` ·
task plan `tasks/plan.md`. When these disagree with code, read the code and flag the gap.
