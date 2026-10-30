<div align="center">

# Lead Hygiene

### Turn a messy lead list into people you can actually reach.

[![CI](https://github.com/niihhhall/hygiene-v/actions/workflows/ci.yml/badge.svg)](https://github.com/niihhhall/hygiene-v/actions/workflows/ci.yml)
![Version](https://img.shields.io/badge/version-0.1.0-2563eb)
![Status](https://img.shields.io/badge/status-Phase%201-16a34a)
![Sends email](https://img.shields.io/badge/sends%20email-never-dc2626)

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

## Who it is for

Teams that sell to small professional firms and want to start conversations with the right
people. The first list it was built for holds 243 finance leaders in the United States:

- Fractional CFOs
- Owners and partners of CPA firms
- Owners of bookkeeping firms

## The problem it solves

Lead lists look complete, but most of them are not ready to use.

- **Emails are hidden.** Many lists show only the first letter, such as `j****@firm.com`.
- **Contacts go stale.** People change jobs, and old profiles stay online.
- **Bad emails cost you.** Messages that bounce hurt your reputation and waste your time.
- **Checking by hand is slow.** Looking up hundreds of people one by one takes days.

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

## How it helps you

- **Reach real people.** You only contact leads the tool could confirm.
- **Protect your reputation.** Fewer bounced emails keep your messages out of spam folders.
- **Save hours.** Work that took days of manual checking now happens on its own.
- **Spend less.** It tests what works on a small group first, then uses that on the rest.
- **Stay in control.** Anything uncertain goes to a person. Nothing is guessed in silence.

## Promises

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

## Get started

The [developer guide](docs/DEVELOPMENT.md) has the setup steps, the settings and a 10-lead
practice run that needs no accounts at all.

## Where it is today

- [x] **Clean and verify.** Tidy the list, confirm people, find and check emails.
- [x] Practice run on 10 leads, then a real run on those same 10.
- [x] First 40 leads checked by hand and by the tool.
- [x] LinkedIn connection requests, live at up to 20 a day.
- [ ] Daily LinkedIn check of new leads, and Airtable edits copied back automatically.
- [ ] The rest of the list, using what the first leads taught us.
- [ ] **Find the best fits.** Score each lead by how well they match who you want to reach.

## Contributing and help

Questions and bug reports are welcome in
[GitHub Issues](https://github.com/niihhhall/hygiene-v/issues). If you want to change the code,
read the [developer guide](docs/DEVELOPMENT.md) first.

Found a security problem? Do not open a public issue. Report it privately through
[GitHub Security Advisories](https://github.com/niihhhall/hygiene-v/security/advisories/new).

## License

No license has been chosen yet. Until a `LICENSE` file is added, all rights are reserved.

## Credits

The list of first names and nicknames comes from
[carltonnorthern/nicknames](https://github.com/carltonnorthern/nicknames), under the Apache 2.0
license. See [its license notice](apps/worker/src/data/NICKNAMES_LICENSE.txt).

<div align="center">

**Clean lists. Real people. Better conversations.**

</div>
