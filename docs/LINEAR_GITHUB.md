# Linking GitHub PRs to Linear

Goal: every PR shows up on its Linear issue (MARKEYE team), and the issue moves through
its states automatically as the PR is opened and merged.

## 1. Connect the integration (one time, needs a Linear admin)

1. In Linear, open **Settings → Integrations → GitHub → Connect** (or Enable).
2. Authorize the **Linear** GitHub app and give it access to `niihhhall/hygiene-v`. You can
   limit it to only this repository.
3. Under the integration's **Pull request automations**, map the states for the MARKEYE
   team. A typical mapping:
   - Draft PR opened → _In Progress_
   - PR opened or ready for review → _In Review_
   - PR merged → _Done_
4. Turn on the option for the Linear bot to post a comment on the PR with the issue link.

## 2. How a PR gets linked

Linear links a PR to an issue when the issue id appears in any of these places:

| Where | Example |
|---|---|
| Branch name (best) | `markeye-123-learned-order-run` |
| PR title | `feat(agents): learned order run (MARKEYE-123)` |
| PR description | `Fixes MARKEYE-123` |

- On a Linear issue, press **Ctrl/Cmd + Shift + .** ("Copy git branch name") to get a
  correctly named branch.
- Writing `Fixes`, `Closes` or `Resolves MARKEYE-123` in the PR description closes the
  issue on merge. Writing `Ref MARKEYE-123` links the PR without closing the issue.
- `.github/pull_request_template.md` pre-fills `Fixes MARKEYE-` so the id is never forgotten.

## 3. Make ids clickable inside GitHub (optional)

GitHub autolinks turn `MARKEYE-123` in commits and PR text into a link to Linear. This
needs repo admin rights, and private repos need a paid GitHub plan.

```bash
gh api repos/niihhhall/hygiene-v/autolinks \
  -f key_prefix='MARKEYE-' \
  -f url_template='https://linear.app/<workspace>/issue/MARKEYE-<num>' \
  -F is_alphanumeric=false
```

Replace `<workspace>` with your Linear workspace slug, the part after `linear.app/`.

## 4. Check that it works

Open a PR from a `markeye-…` branch. Within a few seconds:

- the Linear bot comments on the PR with the issue link;
- the Linear issue shows the PR under _Links_ and moves to _In Review_.

If nothing happens, check that the GitHub app can access this repo (**GitHub → Settings →
Applications → Linear → Repository access**) and that the id prefix matches the team key.
