# Project Conventions (read by all Kiro agents)

These conventions apply to every Kiro agent working on `hygiene-v`, whether in the
Kiro IDE (laptop) or Kiro Web. Follow them so work stays consistent across agents.

## Project shape

- pnpm monorepo (`pnpm@10.33.0`), Node `>=20.19`, ESM (`"type": "module"`).
- Strict TypeScript, ESLint, Prettier, Vitest.
- Packages live under `packages/*`; apps under `apps/*` (currently `apps/worker`).

## Before committing

Run the full gate and make sure it passes:

```bash
pnpm check   # typecheck + lint + format:check + test
```

Individual scripts: `pnpm typecheck`, `pnpm lint` (`pnpm lint:fix` to autofix),
`pnpm format` / `pnpm format:check`, `pnpm test`.

## Commit messages

- Conventional-commit style with a scope: `feat(agents): ...`, `fix(agents): ...`,
  `feat(services): ...`, `feat(db): ...`, `ci: ...`, `docs: ...`, `chore: ...`.
- Reference the Linear issue id(s) in parentheses at the end:
  `feat(agents): email verification ... (MARKEYE-54, MARKEYE-55)`.

## Branches & PRs

- One branch per task, named from the Linear id and a short slug:
  `markeye-57-some-slug`.
- Keep `main` clean and releasable; land work through PRs.

## Secrets & data

- `data/*.csv` holds real lead PII and is git-ignored — never commit it.
- Secret scanning runs in CI (gitleaks). Keep test keys obviously fake so they don't
  resemble real credentials.

## Scope reminder (Phase 1)

In scope: normalize → LinkedIn validation → email reconstruction → email verification →
next action. ICP scoring and tiers are deferred to Phase 2 (`docs/PHASE_2_SCORING_NOTES.md`). Neon Postgres is source of truth; Airtable is the
review dashboard. Out of scope: sending email, sequences, copywriting, reply
classification, CRM sync, meeting booking.
