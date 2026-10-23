# hygiene-v — Markeye Lead Hygiene & Verification (Phase 1)

Phase 1 pipeline that turns a cleaned CSV of fractional-CFO / CPA / bookkeeping leads into a
hygiene-ready list: normalize → LinkedIn validation → email reconstruction → email
verification → ICP scoring → tier + next action. Neon Postgres is the source of truth;
Airtable is the review dashboard.

Out of scope for Phase 1: sending email, sequences, copywriting, reply classification,
CRM sync, meeting booking.

## Status

Scaffolding in progress. Setup and deployment instructions will be added here as the
system is implemented. See `docs/` for the spec, API contracts, schema and runbook.

## Data

`data/cfo_leads_cleaned.csv` holds real lead PII and is git-ignored. Place it locally in
`data/` before running an import.
