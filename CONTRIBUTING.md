# Contributing

Thanks for helping. This guide covers how to propose a change and what every change must pass.

## Ground rules

- **Never send email.** Pull requests that add SMTP, a send API or any way to email a lead are
  closed.
- **No real lead data.** Never commit a real lead file, real names, emails, LinkedIn links,
  account ids or keys. Use the synthetic file `data/sample_leads.csv` and made-up values in tests
  (domains ending in `.example`).
- **Dry run first.** Code must work in `dry_run` mode without any account.
- **Quality bar.** Read [docs/CONSTRAINTS.md](docs/CONSTRAINTS.md). Do not lower a threshold or
  add `@ts-ignore`, `as any`, `.skip`, `.only` or `eslint-disable` without an inline reason.

## Set up

You need Node 20.19 or newer and pnpm 10 (`corepack enable`).

```bash
git clone https://github.com/niihhhall/hygiene-v.git
cd hygiene-v
pnpm install
pnpm check
pnpm hygiene:sample -- --csv ../../data/sample_leads.csv --limit 12 --mode dry_run
```

The [developer guide](docs/DEVELOPMENT.md) explains the code layout, the settings and the deploy.

## Make a change

1. Open an issue first for anything bigger than a small fix, so we can agree on the approach.
2. Create a branch from `main`.
3. Keep the change small and focused. Add or update tests that check what the code does (its
   outputs, stored rows and alerts), not how it does it.
4. Run `pnpm check` (type check, lint, format check and all tests). It must pass.
5. If you changed behavior, also run the practice run above.
6. Use a conventional commit message with a scope, for example
   `fix(services): handle an empty Airtable answer`. Scopes in use: agents, services, pipeline,
   api, db, inngest, scripts, test, ci, docs, chore.
7. Open a pull request into `main` and fill in the template.

## Reviews

Every pull request runs the tests and a secret scan on GitHub. Review bots (CodeRabbit and
Macroscope) comment on the code. Answer every finding: fix it, or reply with a one-line reason.
A maintainer merges once the checks pass and the findings are handled.

## Questions and bugs

Use [GitHub Issues](https://github.com/niihhhall/hygiene-v/issues). For security problems, follow
[SECURITY.md](SECURITY.md) instead.

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). By contributing you agree
that your contribution is licensed under the [MIT License](LICENSE).
