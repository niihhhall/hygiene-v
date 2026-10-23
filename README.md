# hygiene-v — Markeye Lead Hygiene & Verification (Phase 1)

Turns a cleaned CSV of fractional-CFO / CPA / bookkeeping leads into a hygiene-ready list:

```
normalize → LinkedIn check (Bright Data) → reconstruct masked emails → verify
(Bouncer → Emailable → Kickbox → ZeroBounce failover) → next_action → Neon → Airtable
```

Neon Postgres is the source of truth; Airtable is the review dashboard. **Nothing in this repo
sends email.** ICP scoring/tiers are deferred to Phase 2 (`docs/PHASE_2_SCORING_NOTES.md`).

| Doc | What it covers |
|---|---|
| [docs/PHASE_1_SPEC.md](docs/PHASE_1_SPEC.md) | Behavior of every agent and workflow |
| [docs/API_CONTRACTS.md](docs/API_CONTRACTS.md) | HTTP API and Inngest events |
| [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md) | Tables and indexes |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | Import, 10-lead runs, failures, reruns, deploy |
| [docs/CONSTRAINTS.md](docs/CONSTRAINTS.md) | Quality bar enforced in CI |
| [docs/adr/](docs/adr/) | Why the verifier chain replaced Reacher; Airtable field ownership |

## Repository layout

```
apps/worker/            Cloudflare Worker (API + Inngest functions)
  src/agents/           normalizer, linkedin, email-reconstruction, email-verification, hygiene-outcome
  src/services/         provider gateway + adapters (Bright Data, Parallel, 4 verifiers, Airtable), CSV
  src/pipeline/         runtime-agnostic workflow cores (used by Inngest and the CLI)
  src/inngest/          Inngest client and functions
  src/api/              Hono API
  src/db/               Drizzle schema, Neon client, repository (Drizzle + in-memory)
  drizzle/              SQL migrations
  scripts/              hygiene:sample, hygiene:inspect, hygiene:patterns
packages/shared/        Zod schemas, status constants, small utils
data/                   lead CSV (git-ignored — real PII)
```

## Requirements

- Node.js ≥ 20.19 (developed on 24), pnpm 10 (`corepack enable`)
- For live runs: a Neon project, Inngest account, Bright Data token + LinkedIn people dataset
  id, at least one verifier key (Bouncer / Emailable / Kickbox / ZeroBounce), optionally
  Airtable and Parallel. Docker is **not** required (tests use in-process Postgres via PGlite).

## Local setup

```powershell
pnpm install
pnpm check                      # typecheck + lint + format + 400+ tests
```

Put the lead CSV at `data/cfo_leads_cleaned.csv`, then — no secrets needed:

```powershell
pnpm hygiene:inspect                                  # counts only: rows, invalid, duplicates, statuses
pnpm hygiene:sample -- --limit 10 --mode dry_run      # full pipeline on 10 leads with fixtures
pnpm hygiene:sample -- --limit 10 --masked-only --details
```

Dry run uses deterministic fixtures in each provider's native response format, makes no network
calls, spends no credits and stores nothing. **Its verification results are not real.**

### Running the Worker locally

```powershell
Copy-Item .env.example apps/worker/.dev.vars          # fill in what you have; git-ignored
# set DATABASE_URL to a Neon *branch*, API_TOKEN to a random value, INNGEST_DEV=1
pnpm db:migrate                                       # needs $env:DATABASE_URL
pnpm dev                                              # wrangler dev on :8787
npx inngest-cli@latest dev -u http://localhost:8787/api/inngest   # second terminal
```

`GET http://localhost:8787/api/health` with `Authorization: Bearer <API_TOKEN>` shows which
providers are configured (booleans only — never values).

## Deployment

```powershell
cd apps/worker
npx wrangler secret put API_TOKEN            # repeat for each secret in .env.example
npx wrangler secret put DATABASE_URL
npx wrangler secret put INNGEST_EVENT_KEY
npx wrangler secret put INNGEST_SIGNING_KEY
# …provider keys…
npx wrangler deploy
```

Then add the app in Inngest Cloud with URL `https://<worker>.workers.dev/api/inngest`, set
`RUN_MODE` to `live` only after the 10-lead review (see the runbook), and confirm
`/api/health` reports `status: ok`.

## Security notes

- Every API route except the minimal `/api/health` requires `Authorization: Bearer <API_TOKEN>`;
  without `API_TOKEN` configured the API refuses all requests. `/api/inngest` is verified with
  the Inngest signing key.
- Secrets live only in Wrangler secrets / `.dev.vars`. Logs redact keys and mask email
  addresses; provider URLs and headers (which can carry keys) are never stored.
- Enabling Parallel sends lead name, company and LinkedIn URL to Parallel.ai; all verifiers
  receive candidate email addresses. Keep `PARALLEL_ENABLED=false` unless that is acceptable.
