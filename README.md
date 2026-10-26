<div align="center">

# hygiene-v

**Turn a messy B2B lead list into verified, review-ready contacts without sending a single email.**

Normalize → validate LinkedIn → reconstruct masked emails → verify through a four-provider failover chain → decide the next action.
Runs on Cloudflare Workers with durable Inngest workflows, Neon Postgres as the source of truth, and Airtable as the review dashboard.

[![CI](https://github.com/niihhhall/hygiene-v/actions/workflows/ci.yml/badge.svg)](https://github.com/niihhhall/hygiene-v/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![Inngest](https://img.shields.io/badge/Inngest-workflows-111827)
![Neon](https://img.shields.io/badge/Neon-Postgres-00E599?logo=postgresql&logoColor=white)
![Node](https://img.shields.io/badge/node-%E2%89%A520.19-339933?logo=node.js&logoColor=white)
![pnpm](https://img.shields.io/badge/pnpm-10-F69220?logo=pnpm&logoColor=white)

[Quick start](#-quick-start) · [How it works](#-how-it-works) · [Configuration](#-configuration) · [Deploy](#-deploy) · [Docs](#-documentation) · [Roadmap](#-roadmap)

</div>

---

## ✨ Highlights

- **Never sends email.** There is no SMTP and no send API anywhere in the dependency tree. Verification goes only through provider APIs.
- **Dry run by default.** Deterministic fixtures in each provider's native response format, with no network calls, no credits spent and nothing stored. You can try the whole pipeline without a single secret.
- **Four-provider verification chain.** Bouncer → Emailable → Kickbox → ZeroBounce. Failover happens only when a provider is unavailable; a verdict is never re-asked of a second provider ([ADR 0001](docs/adr/0001-email-verification-provider-chain.md)).
- **Strict promotion rule.** A lead gets a `verified_email` only when exactly one candidate is `safe`, is not a role address, and matches the masked first initial. Everything else goes to manual review.
- **Credit aware.** A hard credit budget, provider benching with cooldowns, a request-hash response cache and cross-lead verdict reuse mean reruns don't pay twice.
- **Idempotent and durable.** Every step is a retryable Inngest step; candidate upserts and event-id dedup make reruns safe.
- **Conservative LinkedIn checks.** `linkedin_not_found` is set only on explicit not-found codes. Rate limits, auth walls and timeouts become `linkedin_unknown`, never a false negative.
- **Private by design.** Logs redact keys and mask email addresses. Provider URLs and headers, which can carry keys, are never stored. The API fails closed without a token.

## 🧭 How it works

```mermaid
flowchart LR
    CSV[(Lead CSV)] --> N[Normalize<br/>+ dedupe]
    N --> L[LinkedIn check<br/>Bright Data]
    L --> R[Reconstruct<br/>masked emails]
    R --> V{Verify chain}
    V -->|1| B[Bouncer]
    V -->|failover| E[Emailable]
    V -->|failover| K[Kickbox]
    V -->|failover| Z[ZeroBounce]
    R -. optional .-> P[Parallel.ai<br/>research]
    V --> O[next_action]
    O --> DB[(Neon Postgres<br/>source of truth)]
    DB --> AT[Airtable<br/>review dashboard]
```

Each lead ends with one of these outcomes:

| `email_status` | Meaning |
|---|---|
| `verified` | Exactly one safe, non-role, initial-matching candidate |
| `multiple_valid_manual_review` | More than one candidate came back safe |
| `catch_all_manual_review` | The domain accepts everything, so it can't be verified |
| `no_valid_email` | Every candidate was invalid |
| `verification_deferred` | Stopped by the budget or a provider outage; rerun later |

| `next_action` | What happens next |
|---|---|
| `ready_for_phase_2` | Clean; hand off to scoring and outreach planning |
| `needs_enrichment` | Risky or unknown; needs more research |
| `manual_review` | A human decides (multiple valid, catch-all, changed email) |
| `no_valid_email` | No deliverable address found |
| `exclude` | Do not contact (for example, not interested) |

## 🚀 Quick start

Requires **Node ≥ 20.19** and **pnpm 10** (`corepack enable`). Docker is not needed; the tests use in-process Postgres via PGlite.

```bash
pnpm install
pnpm check          # typecheck + lint + format + 400+ tests
```

Put a lead CSV at `data/cfo_leads_cleaned.csv` (git-ignored). These commands need no secrets:

```bash
pnpm hygiene:inspect                                   # counts only: rows, invalid, duplicates
pnpm hygiene:sample -- --limit 10 --mode dry_run       # full pipeline on 10 leads with fixtures
pnpm hygiene:sample -- --limit 10 --masked-only --details
```

> [!NOTE]
> Dry-run verification results come from fixtures and are **not real**. They show the
> behavior of the pipeline, not the deliverability of your leads.

### Run the Worker locally

```bash
cp .env.example apps/worker/.dev.vars    # PowerShell: Copy-Item .env.example apps/worker/.dev.vars
# set DATABASE_URL (use a Neon *branch*), API_TOKEN (random), INNGEST_DEV=1
pnpm db:migrate
pnpm dev                                                          # wrangler dev on :8787
npx inngest-cli@latest dev -u http://localhost:8787/api/inngest   # second terminal
```

`GET /api/health` returns only `{status}` without a token. With `Authorization: Bearer <API_TOKEN>` it adds which providers are configured, their cooldowns, and credits used. It never returns secret values.

## ⚙️ Configuration

All settings are environment variables; see [`.env.example`](.env.example) for every key.

| Group | Keys | Notes |
|---|---|---|
| Mode | `RUN_MODE`, `LOG_LEVEL` | `dry_run` (default) or `live` |
| Core | `API_TOKEN`, `DATABASE_URL`, `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY` | Required in live mode |
| LinkedIn | `BRIGHTDATA_API_TOKEN`, `BRIGHTDATA_DATASET_ID`, `BRIGHTDATA_RPS` | LinkedIn people-profiles dataset |
| Verification | `VERIFIER_CHAIN`, `*_API_KEY`, `VERIFY_MODE`, `VERIFICATION_CREDIT_BUDGET`, `PROVIDER_COOLDOWN_MINUTES` | Verifiers without a key are skipped |
| Research | `PARALLEL_ENABLED`, `PARALLEL_API_KEY` | Off by default |
| Review | `AIRTABLE_API_TOKEN`, `AIRTABLE_BASE_ID`, `AIRTABLE_TABLE_NAME` | Optional; sync is skipped if unset |
| Tuning | `HYGIENE_CONCURRENCY`, `LINKEDIN_RESULT_TTL_DAYS` | |

**Verification modes:** `exhaustive` verifies every candidate (used to calibrate on a small batch). `learned_order` tries patterns in the order that calibration proved and stops at the first safe result.

## ☁️ Deploy

```bash
cd apps/worker
npx wrangler secret put API_TOKEN          # repeat for every secret in .env.example
npx wrangler secret put DATABASE_URL
npx wrangler secret put INNGEST_EVENT_KEY
npx wrangler secret put INNGEST_SIGNING_KEY
npx wrangler deploy
```

Register `https://<worker>.workers.dev/api/inngest` as an app in Inngest Cloud. Switch `RUN_MODE` to `live` only after reviewing a 10-lead batch; see the [runbook](docs/RUNBOOK.md).

## 🗂️ Project layout

```
apps/worker/            Cloudflare Worker (Hono API + Inngest functions)
  src/agents/           normalizer, linkedin, email-reconstruction, email-verification, hygiene-outcome
  src/services/         provider gateway + adapters (Bright Data, Parallel, 4 verifiers, Airtable)
  src/pipeline/         runtime-agnostic workflow cores (shared by Inngest and the CLI)
  src/inngest/          Inngest client and functions
  src/api/              authenticated HTTP API
  src/db/               Drizzle schema, Neon client, Drizzle + in-memory repositories
  drizzle/              SQL migrations
  scripts/              hygiene:inspect, hygiene:sample, hygiene:patterns
packages/shared/        Zod schemas, status constants, utilities
docs/                   spec, API contracts, schema, runbook, constraints, ADRs
```

## 🔒 Security & privacy

- Every API route except a minimal `/api/health` requires `Authorization: Bearer <API_TOKEN>`. Without `API_TOKEN`, all requests are refused. `/api/inngest` is verified with the Inngest signing key.
- Secrets live only in Wrangler secrets or `.dev.vars`. CI runs a gitleaks secret scan on every push.
- Lead data is personal data. `data/` is git-ignored. Every verifier receives candidate email addresses, and enabling Parallel sends name, company and LinkedIn URL to Parallel.ai. Keep `PARALLEL_ENABLED=false` unless that is acceptable for your data.
- You are responsible for having a lawful basis to process the leads you load, for example under GDPR or CAN-SPAM.

Found a vulnerability? Please report it privately through GitHub Security Advisories rather than in a public issue.

## 📚 Documentation

| Doc | What it covers |
|---|---|
| [PHASE_1_SPEC.md](docs/PHASE_1_SPEC.md) | Behavior of every agent and workflow |
| [API_CONTRACTS.md](docs/API_CONTRACTS.md) | HTTP API and Inngest events |
| [DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md) | Tables and indexes |
| [RUNBOOK.md](docs/RUNBOOK.md) | Import, 10-lead runs, failures, reruns, deploy |
| [CONSTRAINTS.md](docs/CONSTRAINTS.md) | Quality bar enforced in CI |
| [adr/](docs/adr/) | Architecture decisions |
| [LINEAR_GITHUB.md](docs/LINEAR_GITHUB.md) | How PRs link to Linear issues |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |

## 🛣️ Roadmap

- [x] **Phase 1: Hygiene & verification.** Normalize, LinkedIn check, email reconstruction, verifier chain, next action, Airtable review.
- [ ] Live calibration on 10 leads, then learned-order verification on the rest.
- [ ] **Phase 2: ICP scoring.** fit and intent scores, tiers, campaign track ([notes](docs/PHASE_2_SCORING_NOTES.md)).

## 🤝 Contributing

1. Branch from `main`, named after the Linear issue: `markeye-123-short-slug`.
2. Run `pnpm check` until it passes.
3. Use conventional commits with the issue id, for example `feat(agents): … (MARKEYE-123)`.
4. Open a PR; the template asks for the Linear issue and what you tested.

## 📄 License

No license has been chosen yet. Until a `LICENSE` file is added, all rights are reserved.
