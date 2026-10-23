# Phase 2 Notes — ICP Scoring (deferred)

Deferred from Phase 1 by owner decision on 2026-10-23. Phase 1 leaves every score/tier
column `null`. This file preserves the master prompt's rules and the issues already found
in them, so Phase 2 starts from a known position.

## Rules as specified in the master prompt

**fit_score (0–60):** fractional/virtual CFO +20 · CPA or accounting firm owner/partner +20 ·
bookkeeping firm owner +15 · founder/owner/CEO/managing partner +15 · firm serves multiple
clients +10 · US-based +5.

**intent_score (0–40, capped):** hiring finance/bookkeeping/reporting staff +15 · website
mentions client reporting/dashboards/month-end close/advisory +10 · offers CFO/advisory
services +10 · uses QuickBooks/Xero/Karbon/TaxDome/Canopy +10 · prior positive reply +20 ·
active relevant LinkedIn signal +5.

**total = fit + intent.** Tier A 80–100 · B 60–79 · C 0–59.

Derived fields: `campaign_track` (fractional_cfo, cpa_firm, bookkeeping_firm, unclear),
`signal_type` (hiring, client_reporting, advisory_services, tech_stack, prior_reply, none),
`signal_strength` (strong, medium, weak, none).

## Open questions to settle in Phase 2

1. **Do the role bonuses stack?** If only the highest role applies, fit max = 50 and the
   60 cap is unreachable. If they stack, a CPA who also offers fractional CFO work gets 40.
2. **Where do intent signals come from?** Hiring, website content and tech stack need a
   research step (website crawl, job boards, or Parallel). LinkedIn alone covers little.
3. **Data reality (2026-10-23 CSV):** only 77 of 243 leads say CFO/CPA/bookkeeping in title
   or company name; 166 say only Founder/Owner. Without enrichment most leads land in tier C.
4. **Prior positive reply:** `campaign_status = hot_lead` (2 leads) is the only usable signal
   without reply classification.
