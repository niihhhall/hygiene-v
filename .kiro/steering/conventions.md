# Conventions and hard rules

## Rules that never bend

- Nothing sends email: no SMTP and no send API. If anything looks like sending, stop and report it.
- `dry_run` is the default. Never run `live` without the owner's approval for that exact step.
- Never commit, print or paste `data/*.csv`, `.dev.vars` or `.env`. They hold PII and secrets.
  Refer to secrets by key name only.
- Quality bar is `docs/CONSTRAINTS.md`. Never lower a threshold or add `@ts-ignore`, `as any`,
  `.skip`/`.only`, or an `eslint-disable` without an inline reason.
- Parse every external input and output with Zod at the boundary. Unknown provider shapes are
  `TODO(confirm-schema)` with lenient parsing, never stubs.

## Workflow

- One branch per Linear issue: `markeye-<num>-<slug>`. Land changes through a PR into `main`
  and never push to main directly. The PR template pre-fills `Fixes MARKEYE-`.
- Commits use conventional style with a scope and the issue id:
  `feat(agents): … (MARKEYE-54)`. Scopes in use: agents, services, pipeline, api, db,
  inngest, scripts, test, ci, docs, chore.
- Run `pnpm check` before every commit. If behavior changed, also run the 10-lead dry run.
- Move Linear issues with `scripts/linear-status.ps1` or the Linear MCP, and keep
  `build-queue.md` in step with Linear.

## Code style

- Agents hold the decision logic and get their dependencies injected (repo, chain, ctx, clock).
  Put I/O in services.
- Upsert everywhere. Steps must be safe to rerun. Pipeline step outputs are small JSON
  values, because Inngest serializes them.
- Tests assert observable behavior (outputs, stored rows, events), not internals.
- Use the injected `Clock`, not `Date.now()`, in code that tests drive.
