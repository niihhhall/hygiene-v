<div align="center">

# Markeye Lead Hygiene

### Turn a messy lead list into people you can actually reach.

![Version](https://img.shields.io/badge/version-0.1.0-2563eb)
![Status](https://img.shields.io/badge/status-Phase%201-16a34a)
![Sends email](https://img.shields.io/badge/sends%20email-never-dc2626)

</div>

---

## What this is

Markeye Lead Hygiene takes a list of business leads and cleans it up before anyone reaches out.

It checks that each person is real, finds their correct work email, and confirms that the email
works. Then it gives every lead one clear label that tells you what to do next.

You start with a list full of guesses. You finish with a list you can trust.

## Who it is for

Teams that sell to small professional firms and want to start conversations with the right
people. Our first list is 243 finance leaders in the United States:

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
    B --> C[Confirm the<br/>person is real]
    C --> D[Find their<br/>work email]
    D --> E[Check the<br/>email works]
    E --> F[Label the<br/>next step]
    F --> G[Your review<br/>dashboard]
```

1. **Tidy up.** Names, companies and links are cleaned so every record looks the same.
   Duplicates are removed.
2. **Confirm the person is real.** We check that their LinkedIn profile exists. If we cannot
   tell for sure, we say so instead of guessing.
3. **Find the email.** When the email is hidden, we work out the likely addresses from the
   person's name and company, such as `jane@` or `jane.doe@`.
4. **Check the email works.** Each address is checked by trusted email checking services. If
   one service is busy, the next one takes over.
5. **Label the next step.** Every lead gets one clear outcome.
6. **Review.** Results appear in a simple dashboard where your team can look them over.

## What you get

| Label | What it means for you |
|---|---|
| **Ready** | Real person, one working email. Good to go. |
| **Needs a closer look** | More than one email works, or the company accepts every email. A person decides. |
| **Needs more research** | We could not confirm enough yet. Worth a second pass. |
| **No working email** | Every address we found failed. Saves you a bounce. |
| **Do not contact** | They already said they are not interested. We respect that. |

## How it helps you

- **Reach real people.** You only contact leads we could confirm.
- **Protect your reputation.** Fewer bounced emails keep your messages out of spam folders.
- **Save hours.** Work that took days of manual checking now happens on its own.
- **Spend less.** We test what works on a small group first, then use that on the rest.
- **Stay in control.** Anything uncertain goes to a person. Nothing is guessed in silence.

## Our promises

- **It never sends email.** This product only checks. Your outreach stays in your hands.
- **Small steps first.** We always try 10 leads before the full list, and each step needs
  approval.
- **Your data stays private.** Lead details are never shared in public or stored in the open.
- **Respect for past replies.** People who said no are left alone.

## Where we are

- [x] **Phase 1: Clean and verify.** Tidy the list, confirm people, find and check emails.
- [ ] Practice run on 10 leads, then a real run on those same 10.
- [ ] Run the rest of the list using what the first 10 taught us.
- [ ] **Phase 2: Find the best fits.** Score each lead by how well they match who we want to
      reach.

## Learn more

Building or running this project? See the [developer guide](docs/DEVELOPMENT.md).

<div align="center">

**Markeye** · Clean lists. Real people. Better conversations.

</div>
