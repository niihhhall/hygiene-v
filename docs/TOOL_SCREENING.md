# Tool screening: open-source tools for LinkedIn and email

Checklist for deciding whether an open-source tool is worth adding to hygiene-v.
Run `pnpm tools:screen -- owner/repo[:code|:data|:port] ...` for the automatic gates, then
answer the manual ones. `:code` (default) means we install it, `:data` means we copy only a data
file, `:port` means we rewrite its rules in TypeScript. Private repos need `GITHUB_TOKEN`.
Screened on 2026-10-27 (MARKEYE-102). Numbers from GitHub on that date.

## What we need (from the 40-lead run)

| Bottleneck | Size |
|---|---|
| Catch-all domains: checkers cannot tell which address is real | 12 of 40 leads |
| Name forms: nicknames (Bob = Robert), credentials ("CPA") | fixed with a 50-name map |
| Contact is not the founder, or the LinkedIn current job is another firm | about 1 in 10 |
| Email domain differs from the company domain | 38 of 243 leads |
| Free or disposable email domains | 0 of 243 leads today |

## Gates (one "no" rejects the tool)

Automatic (`pnpm tools:screen`):

- [ ] G1 License lets a public MIT repo use it: MIT, ISC, Apache-2.0, BSD, CC0, Unlicense.
      GPL, AGPL, LGPL, no license: reject for code (a data file may still pass, read its terms).
- [ ] G2 Maintained: a push in the last 12 months and not archived.
- [ ] G3 Language we can run: TypeScript or JavaScript, or a plain data file (CSV, JSON, TXT).

Manual:

- [ ] G4 Never sends email. No SMTP send, no "send a test message".
- [ ] G5 No logged-in LinkedIn: no `li_at` cookie, no Sales Navigator session, no browser login
      (account ban risk). Public pages through Bright Data only.
- [ ] G6 Runs where we run: in a Cloudflare Worker (no raw TCP, no port 25, no child processes)
      or as a local CLI step with the owner's OK.
- [ ] G7 Sends no lead data to a new third party unless the owner agreed (Parallel, Prospeo and
      Hunter are agreed).
- [ ] G8 Small: one pinned package or a vendored data file, no native build step.

## Score (only for tools that pass every gate)

| Question | Points |
|---|---|
| Fixes a measured bottleneck above | 0 to 3 |
| Saves paid credits or makes a result more certain | 0 to 2 |
| Effort under 1 day, with tests | 0 to 2 |
| Popular and active (stars, recent commits) | 0 to 1 |

Adopt at 6 or more. Keep on a watch list at 4 or 5. Skip below 4.

## Results

| Tool | Gates | Score | Verdict | Why |
|---|---|---|---|---|
| niihhhall/yc-outreach email waterfall (own repo, MIT) | pass (port Python rules to TS) | 3+2+1+1 = 7 | ADOPT | "Published address" step: read the firm's site and Google "@domain" for addresses; a name pattern is trusted only if a published address on that domain uses it. Catch-all is promoted only with a published source. Directly solves the 12 catch-all leads. |
| carltonnorthern/nicknames (Apache-2.0, CSV, 330 stars) | pass (data file) | 2+1+2+1 = 6 | ADOPT | About 1,000 US first names and nicknames, replacing our 50-name map for name matching and email guesses. Vendor the CSV with its license notice. |
| remusao/tldts (MIT, TypeScript, 772 stars) | pass | 1+1+2+1 = 5 | WATCH | Correct registrable domain (sub.firm.com, co.uk). Helps the 38 leads whose email and company domains differ; current `normalizeDomain` covers most cases. |
| Kikobeats/free-email-domains (MIT, updated daily) | pass (data file) | 0+2+2+1 = 5 | WATCH | Skip checker credits on gmail and similar domains. 0 such leads today; worth it for the next list. |
| Yomguithereal/talisman (MIT, JS) | pass | 1+1+1+0 = 3 | SKIP | Jaro-Winkler for name typos. Word overlap plus nicknames works on every lead tested so far. |
| niihhhall/signal-harvester founder pass (own repo) | pass | 0 | SKIP | Same LinkedIn-against-company check we already built. |
| reacherhq/check-if-email-exists (MIT, Rust, 10k stars) | fail G6 | | REJECT | Needs a server with port 25 and clean IPs; cannot run in a Worker. SMTP checks also cannot settle catch-all domains, the actual gap. |
| AfterShip/email-verifier (MIT, Go) | fail G3, G6 | | REJECT | Same SMTP limit, Go. |
| mfbx9da4/deep-email-validator (MIT, TS) | fail G6 | | REJECT | SMTP step needs Node sockets; the rest our paid checkers already do. |
| disposable-email-domains/disposable-email-domains (5.6k stars) | pass (data) | 0+1+2+1 = 4 | WATCH | No disposable domains in this list; Kikobeats list covers both. |
| mailcheck/mailcheck (MIT) | pass | 0+0+2+1 = 3 | SKIP | Typo suggestions for consumer domains; not our problem. |
| niihhhall/amento.x LinkedIn modules | fail G5 | | REJECT | Logged-in Playwright and Sales Navigator session. |
| joeyism/linkedin_scraper, josephlimtech/linkedin-profile-scraper-api | fail G1 or G5 | | REJECT | GPL, or needs a logged-in LinkedIn cookie. |
| laramies/theHarvester, Josue87/EmailFinder, emeth-/Email-Permutator | fail G1 | | REJECT | GPL. The "@domain" search idea is already covered by Bright Data SERP. |
| derek73/python-nameparser, dschnelldavis/parse-full-name, Christopher-Thornton/hmni | fail G1 or G3 | | REJECT | Python or no license; our normalizer already strips credentials. |

## Next

1. Port the "published address" step from yc-outreach (owner OK needed, it is the catch-all
   rule): firm pages through the Bright Data unlocker and Google "@domain" through the SERP zone;
   promote a catch-all address only when it is published or follows a published pattern.
2. Vendor the nicknames CSV.
