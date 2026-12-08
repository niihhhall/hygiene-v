<div align="center">

# Lead Hygiene

### Turn a messy lead list into people you can actually reach.

[![CI](https://github.com/niihhhall/hygiene-v/actions/workflows/ci.yml/badge.svg)](https://github.com/niihhhall/hygiene-v/actions/workflows/ci.yml)
![Version](https://img.shields.io/badge/version-0.1.0-2563eb)
![Status](https://img.shields.io/badge/status-Phase%201-16a34a)
![Tests](https://img.shields.io/badge/tests-760%2B-16a34a)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)
![Sends email](https://img.shields.io/badge/sends%20email-never-dc2626)
[![License: MIT](https://img.shields.io/badge/license-MIT-2563eb)](LICENSE)

</div>

---

Lead Hygiene takes a list of business leads and cleans it up before anyone reaches out. It
checks that each person is real, finds their correct work email, confirms that the email works,
and gives every lead one clear label that says what to do next.

You run your own copy, with your own accounts. Your lead data never leaves the services you
choose.

> [!WARNING]
> This tool can send LinkedIn connection requests from your own LinkedIn account. LinkedIn
> limits automated activity and can restrict accounts that send too many requests. The tool
> sends at most 20 a day, but you use it at your own risk.

## Table of contents

- [About the project](#about-the-project)
- [Features](#features)
- [How it works](#how-it-works)
- [What you get](#what-you-get)
- [What you need](#what-you-need)
- [How to install and run](#how-to-install-and-run)
- [How to use it](#how-to-use-it)
- [Tests](#tests)
- [Where it is today](#where-it-is-today)
- [How to contribute](#how-to-contribute)
- [Credits](#credits)
- [License](#license)

## About the project

### Who it is for

Teams that sell to small professional firms and want to start conversations with the right
people. The first list it was built for holds 243 finance leaders in the United States:

- Fractional CFOs
- Owners and partners of CPA firms
- Owners of bookkeeping firms

### The problem it solves

Lead lists look complete, but most of them are not ready to use.

- **Emails are hidden.** Many lists show only the first letter, such as `j****@firm.com`.
- **Contacts go stale.** People change jobs, and old profiles stay online.
- **Bad emails cost you.** Messages that bounce hurt your reputation and waste your time.
- **Checking by hand is slow.** Looking up hundreds of people one by one takes days.

### Why it was built this way

- **Caution over speed.** Anything the tool cannot confirm goes to a person. A wrong
  "verified" label costs more than a lead left for review.
- **Free plans first.** It runs on the free plans of its services. It checks a small group
  first, learns which email patterns work, then uses that order on the rest to save credits.
- **Runs without your computer.** The work runs online on a schedule, so your laptop can be
  off.
- **One source of truth.** Every lead and every result is stored in one database. The review
  table is a copy that your team can correct.

### Challenges along the way

- **Hidden emails.** Only the first letter is known, so the tool builds likely addresses from
  the name and keeps only those that start with that letter.
- **Servers that accept every address.** Some firms' email servers say yes to everything, so a
  checker cannot tell if one address is real. The tool reads the firm's own website instead.
- **LinkedIn is easy to misread.** A blocked or slow page is not a missing profile. The tool
  only says "not found" when LinkedIn clearly says so.
- **Credentials in names.** A name such as "Jane Doe, CPA" must not turn "CPA" into the last
  name, or every email guess is wrong.
- **Free plan limits.** The online runner allows a small number of outside calls per step, so
  the work is split into many small steps.

### Future plans

- Check the rest of the list, using what the first leads taught us.
- Score each lead by how well it matches who you want to reach.
- Copy reviewed leads into a CRM.

## Features

- **Confirms the person.** Opens each LinkedIn profile and checks that name and company match.
  When a profile is out of date, it searches Google and the firm's team page for the current
  founder.
- **Finds hidden emails.** Builds likely addresses, such as `jane@` or `jane.doe@`, including
  nicknames (Bob for Robert).
- **Checks every email.** Uses several email checking services. If one is down or out of
  credits, the next one takes over.
- **Handles hard cases.** For servers that accept every address, it accepts an address only if
  the firm publishes it or two separate sources name it.
- **One clear label per lead.** Ready, needs a closer look, needs more research, no working
  email, checked later, or do not email.
- **Two-way review table.** Results appear in Airtable. Your team's corrections are copied back
  into the tool every 30 minutes.
- **Daily LinkedIn check.** Every morning it checks the next 20 new leads, before the send
  window opens.
- **Optional LinkedIn requests.** One plain connection request per confirmed lead, at most 20 a
  day, with no note and no message.
- **Alerts.** Slack posts the daily plan, each send, each failure and each stop. Errors also go
  to Sentry.

## How it works

```mermaid
flowchart LR
    A[Your lead list] --> B[Tidy up<br/>every record]
    B --> C[Confirm the<br/>right person]
    C --> D[Find their<br/>work email]
    D --> E[Check the<br/>email works]
    E --> F[Label the<br/>next step]
    F --> G[Your review<br/>table]
    G --> H[LinkedIn<br/>request]
```

1. **Tidy up.** Names, companies and links are cleaned so every record looks the same.
   Duplicates are removed.
2. **Confirm the right person.** The tool opens each LinkedIn profile and checks that the name
   and company match. If the profile is out of date, it searches Google and the firm's own
   team page for the current founder. If it cannot tell for sure, it says so instead of
   guessing.
3. **Find the email.** When the email is hidden, the tool builds the likely addresses from the
   person's name and company, such as `jane@` or `jane.doe@`. It keeps only the ones that start
   with the known first letter. Email finding services can add more suggestions.
4. **Check the email works.** Each address goes through email checking services. If one
   service is down or out of credits, the next one takes over.
5. **Handle the hard cases.** Some company email servers accept every address, so a checker
   cannot tell if one person's address is real. For these, the tool reads the firm's own
   website. It accepts an address only if the firm publishes it, or if two separate sources
   name it.
6. **Label the next step.** Every lead gets one clear outcome.
7. **Review.** Results appear in an Airtable table where your team can check them and correct
   them. Your corrections are copied back into the tool every 30 minutes.
8. **LinkedIn request (optional).** Each lead with a confirmed LinkedIn profile gets one plain
   connection request: no note and no message. The tool checks first that you are not already
   connected or already invited, so nobody gets two requests.

## What you get

| Label | What it means for you |
|---|---|
| **Ready** | Real person, one working email. Good to go. |
| **Needs a closer look** | More than one email works, or the company accepts every email. A person decides. |
| **Needs more research** | The tool could not confirm enough yet. Worth a second pass. |
| **No working email** | Every address it found failed. Saves you a bounce. |
| **Checked later** | The checking services ran out of credits. The lead waits for the next run. |
| **Do not email** | They already said they are not interested. They are never emailed. |

**How it helps you**

- **Reach real people.** You only contact leads the tool could confirm.
- **Protect your reputation.** Fewer bounced emails keep your messages out of spam folders.
- **Save hours.** Work that took days of manual checking now happens on its own.
- **Spend less.** It tests what works on a small group first, then uses that on the rest.
- **Stay in control.** Anything uncertain goes to a person. Nothing is guessed in silence.

**Promises**

- **It never sends email.** There is no email sending anywhere in the code. Your email
  outreach stays in your hands.
- **LinkedIn stays light.** Only plain connection requests, at most 20 a day, inside a set
  time window. No notes, no messages, no InMail.
- **You can stop any lead.** Change a lead's LinkedIn status in Airtable and the tool will not
  send to it, even after it was queued.
- **Small steps first.** Every new step runs on a few leads before the full list.
- **Your data stays private.** Lead files and keys are never stored in this repository. Logs
  hide email addresses and keys.

## What you need

Each of these is an online service with its own account. Most have a free plan that is enough
for a few hundred leads.

| Need | Used for |
|---|---|
| **Cloudflare** | Runs the tool online, so it works when your computer is off |
| **Neon** | The database that stores every lead and every result |
| **Inngest** | Runs the steps in order and on a schedule |
| **Airtable** | The review table your team works in |
| **Bright Data** | Opens LinkedIn profiles and runs Google searches |
| **Email checkers** | Emailable, Kickbox, Bouncer or ZeroBounce (at least one) |
| **HeyReach** (optional) | Sends the LinkedIn connection requests |
| **Slack and Sentry** (optional) | Alerts when something is sent, stops or fails |

## How to install and run

You need **Node 20.19 or newer** and **pnpm 10** (run `corepack enable`). Docker is not needed.

```bash
git clone https://github.com/niihhhall/hygiene-v.git
cd hygiene-v
pnpm install
pnpm check
```

Then try a practice run on the made-up sample list in `data/sample_leads.csv` (12 fake leads,
including a duplicate, a past "not interested" reply and a lead with no LinkedIn link). It needs
no accounts and no keys, makes no outside calls and stores nothing:

```bash
pnpm hygiene:inspect ../../data/sample_leads.csv
pnpm hygiene:sample -- --csv ../../data/sample_leads.csv --limit 12 --mode dry_run
```

To use your own list, put it at `data/cfo_leads_cleaned.csv` (the default path) with the same
columns as the sample. Every other file in `data/` is git-ignored, so your leads are never
committed.

> [!NOTE]
> Practice run results come from built-in sample answers. They show how the tool behaves,
> not whether your leads' emails work.

To run it for real, put your keys in `apps/worker/.dev.vars` (start from `.env.example`) and
follow the [developer guide](docs/DEVELOPMENT.md). It covers the database, every setting, the
local runner and putting the tool online.

## How to use it

1. **Load your leads.** Import the lead file. Every lead is stored in the database and copied
   to the Airtable review table.
2. **Start small.** Run the checks on 10 leads first and look at the results.
3. **Review in Airtable.** Open the leads marked "Needs a closer look" and decide. Fix a name,
   company or LinkedIn link right in the table. The tool copies your change back within 30
   minutes and checks a new LinkedIn link again the next morning.
4. **Run the rest.** When the first results look right, run the remaining leads.
5. **LinkedIn requests (optional).** Each morning the tool plans up to 20 requests and sends
   them at random times inside the send window. Slack tells you what was planned, sent or
   stopped.
6. **Stop a lead any time.** Change its LinkedIn status in Airtable. If you sent a request by
   hand, set its request status to "sent manually" so the tool never sends a second one.

## Tests

The project has more than 760 automated tests. They run without any accounts, using a database
that lives in memory.

```bash
pnpm check           # type check, lint, format check and all tests
pnpm test:coverage   # the same tests with a coverage report (what CI runs)
```

The tests check what the tool does, not how it does it: the labels it gives, the rows it
stores and the alerts it posts. One test counts the outside calls in every step, so the tool
stays inside the free plan limits. Every pull request runs the tests and a secret scan on
GitHub.

## Where it is today

- [x] **Clean and verify.** Tidy the list, confirm people, find and check emails.
- [x] Practice run on 10 leads, then a real run on those same 10.
- [x] First 40 leads checked by hand and by the tool.
- [x] LinkedIn connection requests, live at up to 20 a day.
- [x] Daily LinkedIn check of new leads, and Airtable edits copied back automatically.
- [ ] The rest of the list, using what the first leads taught us.
- [ ] **Find the best fits.** Score each lead by how well they match who you want to reach.

## How to contribute

Questions and bug reports are welcome in
[GitHub Issues](https://github.com/niihhhall/hygiene-v/issues). If you want to change the code,
read the [contributing guide](CONTRIBUTING.md) and the [developer guide](docs/DEVELOPMENT.md)
first. Changes go through a pull request, and `pnpm check` must pass before you open one. See
the [changelog](CHANGELOG.md) for what changed. Everyone taking part follows the
[Code of Conduct](CODE_OF_CONDUCT.md).

Found a security problem? Do not open a public issue. Follow the [security policy](SECURITY.md)
and report it privately through
[GitHub Security Advisories](https://github.com/niihhhall/hygiene-v/security/advisories/new).

## Credits

The list of first names and nicknames comes from
[carltonnorthern/nicknames](https://github.com/carltonnorthern/nicknames), under the Apache 2.0
license. See [its license notice](apps/worker/src/data/NICKNAMES_LICENSE.txt).

Built by [Nihal Mishra](https://github.com/niihhhall).

## License

[MIT](LICENSE). The vendored nickname list stays under Apache 2.0 (see Credits).

<div align="center">

**Clean lists. Real people. Better conversations.**

</div>
