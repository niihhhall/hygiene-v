# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-10-23

First release: **Phase 1, lead hygiene and verification.** Takes a cleaned lead CSV to a
verified, review-ready list. Nothing in this release sends email. ICP scoring is deferred
to Phase 2.

### Added

- **Pipeline:** a runtime-agnostic lead hygiene pipeline shared by Inngest and the CLI,
  with idempotent steps (MARKEYE-58, MARKEYE-59, MARKEYE-69).
- **CSV import:** an RFC 4180 parser and per-row validation that reports spreadsheet row
  numbers (MARKEYE-45).
- **Normalizer:** field normalization and deduplication, plus a PII-free `hygiene:inspect`
  script (MARKEYE-46, MARKEYE-47).
- **LinkedIn validation:** a Bright Data adapter with snapshot polling and conservative
  classification. Rate limits, auth walls and timeouts are classed as `linkedin_unknown`
  (MARKEYE-48, MARKEYE-49).
- **Email reconstruction:** pattern candidates with a first-initial filter, role-address
  flags and domain ranking (MARKEYE-50).
- **Email verification:** Bouncer, Emailable, Kickbox and ZeroBounce adapters
  (MARKEYE-52), a failover chain with provider benching and a hard credit budget
  (MARKEYE-53), and the verification agent with the promotion rule, catch-all
  short-circuit, and `exhaustive` / `learned_order` modes (MARKEYE-54, MARKEYE-55).
- **Parallel.ai fallback** for email research, disabled by default (MARKEYE-51).
- **Hygiene outcome:** `next_action` rules and a Phase 2 scoring placeholder that is not
  wired in (MARKEYE-56).
- **Workflows:** an Inngest client, `leadHygieneWorkflow`, `csvImportWorkflow`, and an
  Airtable retry sweep (MARKEYE-57–59).
- **Airtable:** upsert sync of system-owned fields only. Sync failures never fail the
  workflow (MARKEYE-64, MARKEYE-65).
- **API:** an authenticated Hono API for import, rerun, manual email, lead queries and
  health. It fails closed without `API_TOKEN` (MARKEYE-60–63).
- **Provider gateway:** response logging, a request-hash cache, dry-run fixtures in each
  provider's native format, retries and timeouts (MARKEYE-43, MARKEYE-66).
- **Database:** a Drizzle schema of 7 tables with indexes, the initial migration, a Neon
  client, and Drizzle and in-memory repositories (MARKEYE-41, MARKEYE-42).
- **Foundations:** environment validation, a redacting logger, retry with backoff, and a
  token bucket (MARKEYE-37–39).
- **Scripts:** `hygiene:sample` with a summary table and `hygiene:patterns` with a pattern
  report (MARKEYE-67, MARKEYE-68).
- **CI:** typecheck, lint, format, tests with enforced coverage thresholds, and a gitleaks
  secret scan (MARKEYE-44, MARKEYE-70).
- **Docs:** README, Phase 1 spec, API contracts, database schema, runbook, constraints,
  and ADRs 0001 (verifier chain replaces Reacher) and 0002 (Airtable field ownership)
  (MARKEYE-72).

### Security

- Logs redact API keys and mask email addresses. Provider URLs and headers are never
  persisted.
- Every API route except a minimal `/api/health` requires a bearer token.

[Unreleased]: https://github.com/niihhhall/hygiene-v/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/niihhhall/hygiene-v/releases/tag/v0.1.0
