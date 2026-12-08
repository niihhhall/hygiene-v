# Security policy

## Report a problem privately

Do not open a public issue for a security problem. Report it through
[GitHub Security Advisories](https://github.com/niihhhall/hygiene-v/security/advisories/new).

Please include:

- what the problem is and where it is (file, endpoint or setting)
- the steps to reproduce it
- what an attacker could do with it

Never include real keys or real lead data in a report. If you found a leaked key, tell us which
service it belongs to, not the key itself.

## What to expect

- We confirm we received the report within 7 days.
- We tell you whether we accept it and how we plan to fix it within 14 days.
- We credit you in the release notes when the fix ships, unless you ask us not to.

## Supported versions

Only the latest version on `main` gets security fixes.

## What counts

In scope:

- leaks of keys, tokens or lead data (in logs, API answers, stored provider answers or Airtable)
- ways to call the API without the bearer token
- ways to make the tool send email, or to send LinkedIn requests outside its limits
- injection through lead files, Airtable rows or provider answers

Out of scope:

- problems in the outside services themselves (Cloudflare, Neon, Inngest, Airtable, Bright Data,
  HeyReach and the email checkers); report those to the service
- LinkedIn restricting an account. This tool automates LinkedIn requests, and that risk is stated
  in the README.

## For people running their own copy

- Keep keys in `apps/worker/.dev.vars` (never committed) and in Cloudflare Worker secrets.
- Keep lead files in `data/`. Only `data/sample_leads.csv` is allowed in git.
- Set a long random `API_TOKEN`. The API refuses every call without it.
