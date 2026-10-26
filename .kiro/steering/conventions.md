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

- **Docs go straight to main, code goes through a PR (owner rule).**
  - Only `.md` files or other documents changed (README, docs/, tasks/, `.kiro/steering/`):
    commit and push directly to `main`. No branch, no PR.
  - Any code changed (`.ts`, `.js`, `.ps1`, `.sql`, config such as `package.json`,
    `wrangler.toml`, CI files): use a branch `markeye-<num>-<slug>` and open a PR into `main`.
    The PR template pre-fills `Fixes MARKEYE-`.
  - A change that touches both: push the doc part to `main`, put the code part in a PR.
- Commits use conventional style with a scope and the issue id:
  `feat(agents): … (MARKEYE-54)`. Scopes in use: agents, services, pipeline, api, db,
  inngest, scripts, test, ci, docs, chore.
- Run `pnpm check` before every commit. If behavior changed, also run the 10-lead dry run.
- **Always keep `build-queue.md` and Linear up to date (owner rule).** Whenever work starts,
  finishes, merges, gets blocked or changes plan:
  1. Move the Linear issue to the right state (Todo, In Progress, In Review, Done) and add a
     short comment saying what changed, with the PR link. Use the Linear MCP or
     `scripts/linear-status.ps1`. If there is no issue for the work, comment on the closest one.
  2. Update `.kiro/steering/build-queue.md` (State, Next, Waiting on owner) in the same PR as
     the work, so the repo always matches Linear.
  3. Do this before reporting the task as done. Mention both updates in the reply.

## Code style

- Agents hold the decision logic and get their dependencies injected (repo, chain, ctx, clock).
  Put I/O in services.
- Upsert everywhere. Steps must be safe to rerun. Pipeline step outputs are small JSON
  values, because Inngest serializes them.
- Tests assert observable behavior (outputs, stored rows, events), not internals.
- Use the injected `Clock`, not `Date.now()`, in code that tests drive.
