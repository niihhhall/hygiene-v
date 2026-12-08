## Issue

<!-- Use the issue id; Linear links this PR automatically. "Fixes" closes the issue on merge. -->

Fixes MARKEYE-

<!-- Outside contributors: leave this out, or write "Fixes #<GitHub issue number>". -->

## Summary

<!-- What changed and why, in 1 to 3 sentences. -->

## Testing

- [ ] `pnpm check` passes
- [ ] Dry run checked, if pipeline behavior changed (`pnpm hygiene:sample -- --limit 10 --mode dry_run`)

## Safety

- [ ] No email-sending code, no real secrets, and no `data/*.csv` in the diff
