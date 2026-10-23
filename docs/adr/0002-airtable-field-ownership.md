# ADR 0002 — Airtable field ownership

Date: 2026-10-23 · Status: Accepted

## Context

Airtable is the review dashboard. The master prompt requires upsert on `lead_id`, never
overwriting manual Airtable edits blindly, and non-fatal sync failures. Without a rule,
"don't overwrite manual edits" is untestable.

## Decision

Split fields by owner:

- **System-owned** (written by sync, never edited by reviewers): `lead_id, full_name,
  job_title, company_name, company_domain, linkedin_url, linkedin_status, email_status,
  verified_email, fit_score, intent_score, total_score, tier, campaign_track, signal_type,
  signal_strength, next_action, notes, last_synced_at`.
- **Reviewer-owned** (never written by sync): `reviewer_notes, review_status,
  override_email`.

Sync is one-way Neon → Airtable, upserting system-owned fields only, so reviewer edits are
never touched. If a reviewer edits a system-owned field anyway, the next sync restores the
system value — Neon is the source of truth. Reviewer decisions flow back through the API
(`manual-email`, `rerun`), not by editing Airtable cells.

Pulling `override_email` / `review_status` back into Neon is deferred to Phase 2.

## Consequences

- Behavior is deterministic and testable.
- The Airtable base must have the reviewer-owned fields created manually; the runbook lists
  them.
- Failed syncs set `airtable_sync_status = failed` and are retried by a 30-minute sweep.
