# Open source audit (MARKEYE-98)

Checked before the repo goes public. The check prints file names and counts only, never values.

## How it was checked

1. Every value in `apps/worker/.dev.vars` (keys, tokens, URLs, ids; plain settings such as
   `RUN_MODE` left out) was searched for in the full git history of all branches: every added and
   removed line of every commit.
2. All 243 real leads were parsed from the git-ignored lead file. Their full names, LinkedIn
   links, full emails and company domains (731 values) were searched for in the same history and
   in every commit message.
3. Names that were corrected in the database (and so differ from the lead file) were searched for
   with `git log -S`.
4. Other identifiers: the Worker URL, the owner's email, the HeyReach account and campaign ids.
5. File names: whether `.dev.vars`, `.env` or any `data/*.csv` (other than the sample) was ever
   committed.
6. CI runs gitleaks over the full history on every push and pull request.

## Result

| Check | Result |
|---|---|
| Keys and tokens in history | None |
| `.dev.vars`, `.env` or real lead files ever committed | Never |
| Real lead names, links, emails or domains in history or commit messages | None from the lead file |
| Worker URL, owner email, HeyReach account id | None |
| Airtable base id, Bright Data dataset id | In `.kiro/steering/build-queue.md` (removed from the current file) |
| HeyReach campaign id | In an old version of `tasks/HANDOVER.md` (not in the current file) |
| Three corrected lead names | In an old version of `.kiro/steering/build-queue.md` (removed from the current file) |

None of the items found is a credential. An Airtable base id, a Bright Data dataset id or a
HeyReach campaign id cannot be used without the matching key. They still name the owner's
accounts, and three lead names are personal data.

## Before going public (MARKEYE-101)

These items remain in older commits. Two ways to handle them, owner decision:

- **Rewrite history** with `git filter-repo --replace-text` for the listed values, then force-push
  every branch. This removes them for good but changes every commit id, so it must happen before
  anyone else clones the repo.
- **Publish a fresh history:** a new repository with one starting commit of the current files.

Also decide whether `.kiro/steering/` and `tasks/` (the owner's working notes) should be public at
all. If not, remove them in the same step.

Rerun this audit right before the repo goes public.
