# ADR 0004: LinkedIn outreach scope change

Date: 2026-10-29 · Status: Accepted

## Context

Phase 1 never contacts anyone. On 2026-10-27 the owner asked for one exception: send a plain
LinkedIn connection request to leads that are `ready_for_phase_2` and have a live, verified
LinkedIn profile. This is the first time the system reaches out to a person.

- Requests go out from the owner's own standard (not Premium) LinkedIn account. The owner knows
  automation can get an account restricted or banned and accepted that risk.
- Only a plain connection request: no note, no message, no InMail, no email.
- LinkedIn's official API and Zernio cannot send connection requests, so HeyReach (14-day free
  trial, API and webhooks) does the sending.
- Inngest on the existing Cloudflare Worker schedules and paces the requests. Temporal was
  considered and dropped (owner decision 2026-10-29): Inngest is already in the stack and free.
- Some leads already got a request from the owner by hand. Nobody may get a second one.
- The owner wants a switch per lead: only leads whose Airtable `linkedin_status` is
  `linkedin_live` are sent.

## Decision

- **Modes.** `LINKEDIN_OUTREACH_MODE` (`dry_run` by default) is separate from `RUN_MODE`.
  Outreach is live only when both are `live`. Otherwise every HeyReach, Airtable and Slack call
  is answered by fixtures and stored as `<provider>:dry_run`. Live outreach requires
  `HEYREACH_API_KEY`, `HEYREACH_CAMPAIGN_ID`, `HEYREACH_WEBHOOK_SECRET`, Airtable and
  `DATABASE_URL`. `wrangler.toml` sets `LINKEDIN_OUTREACH_MODE = "dry_run"`, so a deploy can
  only go live through a reviewed change.
- **Storage.** A new table `linkedin_outreach`, unique on `(lead_id, mode)`. It keeps the
  hygiene `leads` row and its Airtable sync untouched, gives one row per lead and mode, and
  keeps dry-run rows apart from live rows.
- **Owner hold is permanent.** A lead whose Airtable `linkedin_status` is not `linkedin_live`
  when it is read right before a send gets `hold = true` and `skipped_owner_hold`. The hold can
  only go from false to true, so a later hygiene sync that writes `linkedin_live` back to
  Airtable never turns the lead on again.
- **Eligibility.** `next_action = ready_for_phase_2`, `linkedin_status = linkedin_live` in
  Neon, a LinkedIn URL, already synced to Airtable (`airtable_sync_status = synced` and an
  `airtable_record_id`), and no outreach row for the mode or a row with `status = not_sent`
  and no hold.
- **Pacing.** One Inngest cron each send day (weekdays; every day when
  `LINKEDIN_SEND_WEEKENDS=true`, owner decision 2026-10-30 so no trial day is lost) at the window start in the send zone (default
  09:00 to 13:00 `America/New_York`). The run plans at most `LINKEDIN_DAILY_LIMIT` (20, cannot
  be raised) minus what was already sent or scheduled today, spreads them over the window with
  random times and gaps of at least 3 minutes, then sleeps until each time and sends one lead.
- **Send order for one lead.** Hard stops (pause switch, trial end, day stop, window, daily
  cap), lead still eligible in Neon, campaign running with exactly one sender and a healthy
  account, Airtable read of `linkedin_status` and `li_request_status`, HeyReach
  `IsConnection`, then the add with only first name, last name, profile URL, company and
  position.
- **Errors.** 401 or 403 from HeyReach stops sending and tracking. 429, 5xx or timeout after
  retries puts the lead back to `not_sent` and stops the day. 400 marks the lead `failed`.
  Database errors throw so Inngest retries the step.
- **Day stop** reuses `provider_health` for `heyreach` (`cooling_down` until the end of the
  day in the send zone; `exhausted` for trial end or auth failure).
- **Scout.** Twice a day (08:00 and 16:00 in the send zone, every day) plus HeyReach webhooks:
  marks acceptances, expires requests after 21 days, posts each acceptance to Slack once and
  a daily summary at 16:00. An acceptance is one atomic conditional update, and the alert
  claims `alerted_at` in a second one before posting, so only one caller posts the Slack
  alert. An accepted row whose alert never went out (a step failed in between, or the Slack
  post failed and gave the claim back) is alerted by a retried webhook or the next scout run.
  A `sent_manually` row expires 21 days after it became `sent_manually` (`pending_since`), not
  after the row was created. An unreadable IsConnection answer is treated as "HeyReach
  unavailable", never as "not connected". Each scout run also writes Airtable again for
  outreach rows whose last write failed (after reading the owner's marks).
- **Planning and owner marks.** Before writing `scheduled` or resetting leftover rows to
  `not_sent`, the planner takes over the owner's `sent_manually` marks from Airtable, so a
  mark is never overwritten. If they cannot be read (or the list is incomplete), nothing is
  reset or planned that day (`airtable_unavailable`). Rows already scheduled for today (from
  a planning attempt that failed before returning) are planned again first. The send time of
  a retried add is the current time when HeyReach newly adds the lead, and the first
  attempt's time only when it reports the lead as already added by that attempt.
- **Owner guard on writes.** A mark set after that read is still kept: every write of
  `not_sent`, `scheduled`, `skipped_owner_hold` or `failed` first reads the records in the
  batch, and a record already marked `sent_manually` is left alone and taken over in Neon
  (it gets no slot). If that read fails, nothing in the batch is written and the retry sweep
  tries again later. Airtable has no conditional update, so a mark set in the fraction of a
  second between that read and the write can still be lost. A mark set after the write is
  seen by the send-time check.
- **Webhook.** `POST /webhooks/heyreach?token=<HEYREACH_WEBHOOK_SECRET>`, outside the bearer
  middleware, fails closed, token compared in constant time, body parsed leniently.
- **Slack** is an optional incoming webhook. Dry run and tests never post; messages outside
  live start with `[DRY RUN]`.
- **Airtable fields** `li_request_status`, `li_request_sent_at` and `li_accepted_at` are written
  only by the outreach writer. They are not system-owned in the sense of ADR 0002, so the
  hygiene sync never overwrites them. The writer updates the lead's existing record by
  record id and never creates one: a stub record with an empty `linkedin_status` would read
  as an owner hold at send time.

## HeyReach findings

Base `https://api.heyreach.io/api/public`, header `X-API-KEY`, limit 300 requests per minute,
429 above it ([Overview](https://docs.heyreach.io/hey-reach-api.md)).

1. **Add a lead.** `POST /campaign/AddLeadsToCampaignV2` with `campaignId`, `accountLeadPairs`
   (`linkedInAccountId` plus the lead), `resumeFinishedCampaign` and `resumePausedCampaign`;
   up to 100 leads; response `{addedLeadsCount, updatedLeadsCount, failedLeadsCount}`; errors
   400, 401, 404, 429
   ([AddLeadsToCampaignV2](https://docs.heyreach.io/hey-reach-api/campaigns/add-leads-to-campaign-v-2.md)).
   HeyReach never lets the same lead into a campaign twice; a repeat add shows as 0 added
   ([help: add leads to campaigns](https://help.heyreach.io/en/articles/11657798-how-to-add-leads-to-campaigns)).
2. **DRAFT or paused campaign.** The docs do not say whether a DRAFT campaign accepts leads.
   PAUSED runs no actions; FINISHED accepts new leads and returns to IN_PROGRESS
   ([HeyReach CLI docs, campaign statuses](https://github.com/HeyReach/HeyReach-CLI-releases/blob/main/docs.md)).
   We never depend on DRAFT: before each add we read `GET /campaign/GetById` and send only when
   the status is `IN_PROGRESS` or `FINISHED`, with `resumeFinishedCampaign: true` and
   `resumePausedCampaign: false`, so an owner pause in HeyReach is always respected. The owner
   starts the campaign on pilot day.
3. **Adding does not send at once.** The lead waits as Pending; HeyReach sends the request
   when the campaign runs inside its working hours and the account limit
   ([GetLeadsFromCampaign](https://docs.heyreach.io/hey-reach-api/campaigns/get-leads-from-campaign.md),
   [CLI docs](https://github.com/HeyReach/HeyReach-CLI-releases/blob/main/docs.md)). Our pacing
   controls order and gaps; `li_request_sent_at` is the add time, refined by the
   `CONNECTION_REQUEST_SENT` webhook.
4. **IsConnection.** `POST /MyNetwork/IsConnection` with `senderAccountId` and one of
   `leadProfileUrl` or `leadLinkedInId`, response `{isConnection}`
   ([IsConnection](https://docs.heyreach.io/hey-reach-api/my-network/is-connection.md)).
5. **"Already invited"** is not reported by the add call. It shows later on the campaign lead
   (`leadCampaignStatus`, `leadConnectionStatus`, `errorCode`, `leadCampaignStatusMessage`).
   Documented codes include `AlreadyAConnection`, `TryingToResendConnectionRequestTooSoon`,
   `FailedToSendConnection` and `AccountUnderReview`
   ([CLI docs, error codes](https://github.com/HeyReach/HeyReach-CLI-releases/blob/main/docs.md)).
   A pending invitation sent by hand has no documented code; HeyReach treats the lead as not
   connected
   ([help: sequence automation](https://help.heyreach.io/en/articles/10493916-what-can-be-automated-in-heyreach-sequence)).
   Mapping, to confirm at the pilot: `AlreadyAConnection` to `already_connected`;
   `TryingToResendConnectionRequestTooSoon` or a code or message matching `invit` or `pending`
   to `sent_manually`; an add with 0 added and at least 1 updated to `sent_manually` unless we
   had already attempted this add; `AccountUnderReview` stops the day; other failures to
   `failed`.
6. **Sender and account health.** `GetById` returns `campaignAccountIds`; exactly one is
   required and used as the sender, so no account id lives in env or code.
   `POST /li_account/GetAll` items carry `authIsValid`, `connectionRequestCooldown` and
   `isActive`, typed partly as strings
   ([GetAll](https://docs.heyreach.io/hey-reach-api/linked-in-accounts/get-all.md)). Invalid
   auth or an active cooldown stops the day.
7. **Webhooks.** Created in the UI or with `POST /webhooks/CreateWebhook`, one event type per
   webhook, including `CONNECTION_REQUEST_SENT` and `CONNECTION_REQUEST_ACCEPTED`
   ([Create Webhook](https://docs.heyreach.io/hey-reach-api/webhooks/create-webhook.md)). No
   signing or custom header is documented, and failed deliveries are retried up to 5 times in
   24 hours
   ([OutboundSync HeyReach webhook guide](https://outboundsync.com/docs/integrations/engagement/heyreach/webhooks/heyreach-webhook-guide/)).
   Hence the secret in the URL and lenient body parsing.
8. **Trial end** has no documented signal; a key that stops working returns 401. The optional
   `HEYREACH_TRIAL_ENDS_ON` date and any 401 or 403 both stop sending and tracking, and Slack
   says so once.

## Statuses

Airtable and Neon `li_request_status`:

| Value | Meaning |
|---|---|
| `not_sent` | Eligible, nothing sent yet |
| `scheduled` | Planned for a time slot today |
| `sent` | Added to the HeyReach campaign by us |
| `sent_manually` | The owner already sent a request by hand, or HeyReach reports one pending |
| `already_connected` | Already a connection; counted as accepted, no request |
| `accepted` | The person accepted the request |
| `skipped_owner_hold` | The owner turned the lead off in Airtable; permanent |
| `pending_expired` | No answer after 21 days (HeyReach withdraws it) |
| `failed` | HeyReach rejected the lead |

## Hard stops

- `LINKEDIN_OUTREACH_PAUSED=true`, or the HeyReach campaign is not running.
- The trial end date has passed, or HeyReach answers 401 or 403.
- The account is under review, has invalid auth or is in a connection cooldown.
- Outside the send window, or on a weekend.
- 20 requests already sent today.

## Consequences

- The system now contacts people, but only by plain connection request, at most 20 per
  day (weekends included since 2026-10-30), and only after a dry run, a 5-lead pilot and the owner's OK for each live step.
- The HeyReach trial ends about 2026-11-11. After that no requests go out and acceptances are
  no longer tracked, so sending starts on day 1 of the trial.
- The owner creates the three outreach fields in the Airtable base by hand (runbook).
- The HeyReach mapping and webhook body are not fully documented; they are parsed leniently
  and confirmed at the pilot.
