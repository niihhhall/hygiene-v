# Dual-Agent Tracking Workflow

This repo is worked on by more than one Kiro agent — the **Kiro IDE** on a laptop and
**Kiro Web** in the browser. They do **not** share a live session; there is no
real-time mirror between them. **Git/GitHub is the shared source of truth**, and that is
how work is tracked and coordinated across both.

## How the two stay in sync

```
Kiro IDE (laptop)                 GitHub                 Kiro Web (browser)
      |                             |                           |
      |  commit + push branch  -->  |                           |
      |                             |  <-- git fetch / pull      |
      |                             |      review / continue     |
      |                             |  <-- push branch / open PR  |
      |  <-- git pull               |                           |
```

- Whichever agent does work **commits and pushes** to a branch.
- The other agent **fetches/pulls** to see, review, or continue it.
- `main` stays clean; changes land through PRs.

## From the laptop (Kiro IDE)

1. Branch per task: `git checkout -b markeye-57-some-slug`
2. Run the gate: `pnpm check`
3. Commit (conventional + Linear id) and push: `git push -u origin markeye-57-some-slug`
4. Open a PR into `main`.

## From the browser (Kiro Web)

To track or pick up the laptop's work, ask things like:

- "Fetch and show what's new on `main` / branch X" → it runs `git fetch` + shows the diff
- "Summarize the latest commits" → explains what changed and why
- "Review the open PR" → walks through the changes

## Conventions

Shared conventions for both agents live in `.kiro/steering/conventions.md`, which every
Kiro agent reads automatically. See also `docs/` for the Phase 1 spec, schema, API
contracts and runbook.
