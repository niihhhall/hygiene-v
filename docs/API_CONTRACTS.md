# API Contracts

Base: Cloudflare Worker (`apps/worker`), router Hono. All bodies JSON unless stated.
Every request/response body is defined as a Zod schema in `packages/shared/src/schemas/api.ts`;
this document mirrors them.

## Conventions

- **Auth:** `Authorization: Bearer <API_TOKEN>` on every route except `GET /api/health`,
  the Inngest route (`/api/inngest`, verified by `INNGEST_SIGNING_KEY`) and the HeyReach
  webhook (`/webhooks/heyreach`, query token `HEYREACH_WEBHOOK_SECRET`).
- **Errors:** always
  ```json
  { "error": { "code": "VALIDATION_FAILED", "message": "…", "details": [ … ] } }
  ```
  Codes: `UNAUTHORIZED` 401, `NOT_FOUND` 404, `VALIDATION_FAILED` 422,
  `PAYLOAD_TOO_LARGE` 413, `CONFLICT` 409, `INTERNAL` 500.
- **Ids:** `:leadId` is the external `lead_id` from the CSV, not the internal UUID.
- **Async work** returns `202 Accepted` with ids to poll; nothing long-running happens inside
  the request.

---

## POST /api/leads/import-csv

Starts `csvImportWorkflow`.

Request — either:
- `multipart/form-data` with field `file` (CSV, max 5 MB) and optional fields `limit`,
  `trigger_hygiene`; or
- JSON referencing an already-uploaded import:
  ```json
  { "import_id": "uuid", "limit": 10, "trigger_hygiene": true }
  ```

Response `202`:
```json
{ "import_id": "uuid", "status": "processing", "deduplicated_upload": false, "inngest_event_ids": ["…"] }
```
`deduplicated_upload: true` when identical content (same sha256) was uploaded before; the
existing `import_id` is returned and re-processed.

### GET /api/imports/:importId (+)

Polls the import. Not in the master prompt; needed to read the summary the workflow returns.

Response `200`:
```json
{
  "import_id": "uuid",
  "status": "complete",
  "summary": { "total_rows": 243, "inserted": 243, "updated": 0, "duplicates": 0, "invalid_rows": 0, "triggered_workflows": 243 },
  "invalid_rows": [ { "row_number": 17, "issues": [ { "path": ["linkedin_url"], "message": "Invalid url" } ] } ]
}
```

---

## POST /api/leads/:leadId/rerun

Re-runs `leadHygieneWorkflow` for one lead.

Request:
```json
{ "force": false }
```
`force: true` bypasses the provider-response cache (spends credits again).

Response `202`: `{ "lead_id": "…", "event_id": "…" }` · `404` if the lead does not exist.

---

## POST /api/leads/:leadId/manual-email

Adds a manually supplied email as a `source = manual` candidate, verifies it through the
provider chain, and re-runs the promotion rule and scoring.

Request:
```json
{ "email": "jane@acme.com", "note": "From conference badge" }
```
Validation: valid email syntax; not a role address unless `"allow_role_address": true`.
A masked-initial mismatch is allowed but recorded in `notes`.

Response `202`: `{ "lead_id": "…", "candidate_id": "uuid", "event_id": "…" }`.
The candidate is verified asynchronously; fetch the lead to see the result.

---

## GET /api/leads

Query parameters (all optional):

| Param | Type | Values |
|---|---|---|
| tier | enum | `A, B, C` |
| email_status | enum | see DATABASE_SCHEMA.md |
| linkedin_status | enum | see DATABASE_SCHEMA.md |
| campaign_track | enum | `fractional_cfo, cpa_firm, bookkeeping_firm, unclear` |
| next_action | enum | `ready_for_phase_2, needs_enrichment, manual_review, exclude, no_valid_email` |
| page | int ≥ 1 | default 1 |
| page_size | int 1–100 | default 25 |
| sort | enum | `total_score_desc` (default), `updated_at_desc`, `lead_id_asc` |

Response `200`:
```json
{
  "data": [ { "lead_id": "…", "full_name": "…", "company_name": "…", "tier": "A", "total_score": 85,
              "email_status": "verified", "verified_email": "…", "linkedin_status": "linkedin_live",
              "campaign_track": "fractional_cfo", "next_action": "ready_for_phase_2", "updated_at": "…" } ],
  "pagination": { "page": 1, "page_size": 25, "total": 243, "total_pages": 10 }
}
```
Unknown enum values → `422`.

---

## GET /api/leads/:leadId

Response `200`:
```json
{
  "lead": { "…all leads columns…": "" },
  "email_candidates": [ { "candidate_email": "…", "source": "pattern", "pattern": "first.last",
                          "confidence_score": 72, "verification_status": "safe",
                          "verification_provider": "bouncer", "is_selected": true, "checked_at": "…" } ],
  "linkedin_result": { "status": "linkedin_live", "profile_title": "…", "profile_company": "…",
                       "profile_location": "…", "checked_at": "…" },
  "agent_runs": [ { "agent_name": "email_verification", "status": "succeeded", "mode": "dry_run",
                    "started_at": "…", "finished_at": "…", "error": null } ]
}
```
Raw provider payloads are not returned here (size and sensitivity); they stay in the DB.

---

## GET /api/health

Unauthenticated, minimal: `{ "status": "ok" | "degraded" }`.
With a valid bearer token, the full report:

```json
{
  "status": "degraded",
  "mode": "dry_run",
  "database": { "ok": true, "latency_ms": 41 },
  "inngest": { "configured": true },
  "providers": {
    "brightdata": { "configured": true },
    "parallel":   { "configured": false },
    "airtable":   { "configured": true },
    "verification_chain": [
      { "provider": "bouncer",    "configured": true, "state": "available",    "credits_remaining": 100 },
      { "provider": "emailable",  "configured": true, "state": "cooling_down", "cooldown_until": "…" },
      { "provider": "kickbox",    "configured": true, "state": "available",    "credits_remaining": null },
      { "provider": "zerobounce", "configured": true, "state": "exhausted",    "credits_remaining": 0 }
    ],
    "verification_budget": { "limit": 500, "used": 37 }
  }
}
```
`status` is `ok` when the database is reachable and, in live mode, at least one verifier
is available. Values are never secrets — only `configured: true/false`.

---

## POST /webhooks/heyreach (+)

HeyReach webhook receiver for LinkedIn outreach (ADR 0004, M9). Outside `/api/*`, so no
bearer token: HeyReach documents no signing or custom header, so the secret travels in the
URL and is compared in constant time. The token is never logged.

```
POST /webhooks/heyreach?token=<HEYREACH_WEBHOOK_SECRET>
```

Configure one HeyReach webhook per event type on the campaign: `CONNECTION_REQUEST_SENT` and
`CONNECTION_REQUEST_ACCEPTED`. The body is not documented by HeyReach, so it is parsed
leniently (never stored, so not confirmed live; the twice-daily scout also reads the campaign, MARKEYE-74):

- event type from `eventType`, `event_type` or `type` (case-insensitive);
- profile URL from `lead.profileUrl`, `lead.profile_url`, `lead.linkedin_url`,
  `linkedInUserProfile.profileUrl`, `profileUrl` or `linkedin_url`, normalized to
  `https://www.linkedin.com/in/<slug>`;
- time from `occurredAt`, `occurred_at`, `timestamp`, `createdAt` or `created_at`.

| Case | Response |
|---|---|
| `HEYREACH_WEBHOOK_SECRET` unset, token missing or wrong | `401` `UNAUTHORIZED` |
| Body above 64 KB | `413` `PAYLOAD_TOO_LARGE` |
| Not JSON, or not a JSON object | `422` `VALIDATION_FAILED` |
| Another event type, or no LinkedIn profile URL | `202` `{ "ignored": true }`, no event |
| Tracked event | `202` `{ "accepted": true }`, one `linkedin/heyreach.webhook.received` event |

The event carries only `{ eventType, profileUrl, occurredAt }` (no names). A repeated
delivery gets the same event id, so Inngest drops it; the accept step is also atomic, so a
lead is accepted, written to Airtable and posted to Slack once.

---

## Internal: Inngest events

| Event | Data | Producer → Consumer |
|---|---|---|
| `leads/csv.import.requested` | `{ importId: uuid, limit?: int, triggerHygiene: bool }` | API → csvImportWorkflow |
| `leads/hygiene.requested` | `{ leadId: string, runKey: string, force?: bool }` | csvImportWorkflow / API → leadHygieneWorkflow |
| `leads/manual-email.submitted` | `{ leadId: string, candidateId: uuid }` | API → leadHygieneWorkflow (verify-only path) |
| `linkedin/heyreach.webhook.received` | `{ eventType: "CONNECTION_REQUEST_SENT" \| "CONNECTION_REQUEST_ACCEPTED", profileUrl: string, occurredAt: string \| null }` | `/webhooks/heyreach` → heyreach-webhook (one run per profile at a time) |

The LinkedIn outreach crons need no event: `linkedin-outreach-day` (Mon to Fri at the
window start in `LINKEDIN_SEND_TIMEZONE`) and `linkedin-outreach-scout` (daily 08:00 and
16:00 there; the 16:00 run posts the summary).

Event ids: `csv-import:{importId}`, `hygiene:{leadId}:{runKey}`,
`heyreach:{eventType}:{sha256(profileUrl)}:{occurredAt or "no-time"}`. Inngest dedupes identical
ids within 24 h, which makes double-submits harmless.

## Internal: provider adapter interfaces

Defined in `packages/shared/src/schemas/providers.ts`. Third-party response shapes were checked
against live answers (MARKEYE-74); each adapter's header lists what was confirmed and what is
still from the docs. Adapters parse leniently and store the raw body.

```ts
interface LinkedInProvider {
  lookupProfile(url: string, ctx: CallContext): Promise<LinkedInLookup>;
}
interface PersonResearchProvider {          // Parallel.ai Task API
  researchEmail(input: PersonResearchInput, ctx: CallContext): Promise<PersonResearchResult>;
}
interface EmailVerifier {                   // Bouncer, Emailable, Kickbox, ZeroBounce
  readonly name: VerifierName;
  verify(email: string, ctx: CallContext): Promise<VerifierOutcome>;
  creditsRemaining?(ctx: CallContext): Promise<number | null>;
}
type VerifierOutcome =
  | { kind: "verdict"; status: "safe" | "risky" | "invalid" | "catch_all" | "unknown"; raw: unknown; creditsUsed: number }
  | { kind: "unavailable"; reason: "rate_limited" | "server_error" | "timeout" | "auth" | "out_of_credits"; raw?: unknown };
interface ReviewSink {                      // Airtable
  upsertLeads(rows: AirtableLeadRow[], ctx: CallContext): Promise<SyncResult[]>;
}
```

`unavailable` triggers failover to the next verifier; `verdict` is final.
