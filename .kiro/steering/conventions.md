# Conventions and hard rules

## Rules that never bend

- Nothing sends email: no SMTP and no send API. If anything looks like sending, stop and report it.
- The only outreach is the LinkedIn outreach phase (M9): plain connection requests through
  HeyReach, paced by Inngest on the Cloudflare Worker, at most 20 per day, dry run by default, each live step approved
  by the owner. No messages, no notes, no InMail, and never a logged-in LinkedIn session of
  our own (no cookies, no browser automation).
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
- **Every PR gets reviewed by the bots, then by the agent (owner rule).** Review bots on the
  repo: **CodeRabbit** (`coderabbitai`) and **Macroscope** (the owner calls it "Microscope").
  After opening a PR:
  0. Both bots must review. If Macroscope has not posted within about 5 minutes of opening
     the PR, comment `@macroscope-app please review this PR.` (it may be set to manual
     invocation). If it still does not answer, tell the owner it may not be installed on the
     repo: macroscope.com > GitHub app > repository access > hygiene-v, and Settings > Repos >
     Correctness = Always run. Never merge a code PR that no bot has reviewed.
  1. Wait for CI and both bots to finish (`gh pr checks <n> --watch`, then
     `gh pr view <n> --comments` and `gh api repos/niihhhall/hygiene-v/pulls/<n>/comments`).
  2. Read every bot finding. Fix the valid ones on the same branch with `pnpm check` green.
     For any you disagree with, reply on the thread with a one-line reason. Never ignore one.
  3. Do your own review of the diff as well (correctness, CONSTRAINTS.md, no secrets, no PII).
  4. Push fixes, wait for CI and the bots again, and repeat until nothing valid is left.
  5. Tell the owner in plain words what the bots found and what was fixed. Merge when the
     owner has asked for it, then update Linear and `build-queue.md`.
- Commits use conventional style with a scope and the issue id:
  `feat(agents): … (MARKEYE-54)`. Scopes in use: agents, services, pipeline, api, db,
  inngest, scripts, test, ci, docs, chore.
- Run `pnpm check` before every commit. If behavior changed, also run the 10-lead dry run.
- **Always keep `build-queue.md` and Linear up to date (owner rule).** Whenever work starts,
  finishes, merges, gets blocked or changes plan:
  1. Move the Linear issue to the right state (Todo, In Progress, In Review, Done) and add a
     short comment saying what changed, with the PR link. Use the Linear MCP or
     `scripts/linear-status.ps1`. If there is no issue for the work, comment on the closest one.
  2. Update `.kiro/steering/build-queue.md` (State, Next, Waiting on owner) once per finished
     piece of work, not once per status change. Code work: in the same PR. Ops or setup work
     (keys, imports, live tests): one commit to main when that piece is done, for example a
     single `Airtable connected and 243 leads loaded`, not one commit per sub-step.
  3. Do this before reporting the task as done. Mention both updates in the reply.
- **Commit size (owner rule, 2026-10-27).** Code: small commits and small PRs, as before. Docs and
  `build-queue.md`: batch related edits into one commit per finished piece of work. Linear is
  still updated right away at every step, so progress is visible in real time without noisy
  commits.

## Code style

- Agents hold the decision logic and get their dependencies injected (repo, chain, ctx, clock).
  Put I/O in services.
- Upsert everywhere. Steps must be safe to rerun. Pipeline step outputs are small JSON
  values, because Inngest serializes them.
- Tests assert observable behavior (outputs, stored rows, events), not internals.
- Use the injected `Clock`, not `Date.now()`, in code that tests drive.
