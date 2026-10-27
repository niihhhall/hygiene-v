/**
 * Last email steps (MARKEYE-102) for a lead the guesses, the checkers and Parallel could not
 * settle (no_valid_email, multiple_valid, catch_all):
 *
 * 1. Published search (yc-outreach rules): the firm's own pages and Google "@domain". Uses
 *    Bright Data credits only.
 * 2. Prospeo, then Hunter (Hunter only if Prospeo gave nothing usable, or as a second opinion
 *    on a catch-all domain). Each lookup takes one unit of `finders.allowance`.
 * 3. Decide: a new address becomes a pending candidate and goes through the checkers; a finder
 *    or published address may break a tie between safe addresses; a catch-all address is
 *    promoted only by `confirmCatchAll` (own site, or two independent sources agree).
 *
 * Decisions live in agents/email-finder.agent.ts and agents/published-email.agent.ts.
 */
import type { EmailStatus } from "@hygiene/shared";
import {
  finderCandidateDrafts,
  rejectFinderEmail,
  resolveWithFinders,
} from "../agents/email-finder.agent";
import {
  verifyLeadEmails,
  type VerificationDeps,
  type VerificationSummary,
} from "../agents/email-verification.agent";
import { normalizeLinkedInUrl } from "../agents/normalizer.agent";
import {
  confirmCatchAll,
  matchPublished,
  type EmailEvidence,
} from "../agents/published-email.agent";
import type { LeadRow } from "../db/schema";
import {
  hunterFindEmail,
  prospeoFindEmail,
  type FinderLookup,
  type FinderPerson,
} from "../services/email-finders.service";
import { searchPublishedEmails } from "../services/published-email.service";
import type { HygieneServices } from "./services";

export async function runEmailFinders(
  s: HygieneServices,
  lead: LeadRow,
  summary: VerificationSummary,
  deps: VerificationDeps,
): Promise<VerificationSummary> {
  const domain = lead.emailDomain ?? lead.companyDomain;
  const notes: string[] = [];
  const evidence: EmailEvidence[] = [];
  const lookups: FinderLookup[] = [];

  // 1. Published search.
  if (s.published && domain) {
    const r = await searchPublishedEmails(
      domain,
      { first: lead.firstName, last: lead.lastName },
      s.published,
      deps.ctx,
    );
    notes.push(...r.notes);
    for (const own of [true, false]) {
      const emails = r.addresses.filter((a) => a.ownSite === own).map((a) => a.email);
      const mine = matchPublished(emails, lead.firstName, lead.lastName);
      if (mine && rejectFinderEmail(mine, lead) === null)
        evidence.push({
          email: mine,
          source: own ? "published" : "public_web",
          url: r.addresses.find((a) => a.email === mine)?.url ?? null,
        });
    }
    notes.push(
      evidence.length
        ? `published search: ${evidence.map((e) => `${e.source} ${e.url ?? ""}`).join("; ")}`
        : `published search: no address for this person (${String(r.pagesRead)} pages read)`,
    );
  }

  // 2. Email finders, unless the firm's own site already settled it.
  const finders = s.finders;
  if (finders && !evidence.some((e) => e.source === "published")) {
    const li = await s.repo.latestLinkedInResult(lead.id);
    const person: FinderPerson = {
      firstName: lead.firstName,
      lastName: lead.lastName,
      domain,
      linkedinUrl:
        li?.status === "linkedin_live"
          ? (normalizeLinkedInUrl(lead.linkedinUrl)?.url ?? null)
          : null,
    };
    const usable = (l: FinderLookup) =>
      l.kind === "found" && rejectFinderEmail(l.email, lead) === null;
    // A lookup without its required inputs makes no request, so it must not use the cap.
    const canAsk = {
      prospeo: person.linkedinUrl !== null,
      hunter: person.domain !== null && person.firstName !== null && person.lastName !== null,
    };
    const ask = async (provider: "prospeo" | "hunter", find: () => Promise<FinderLookup>) => {
      if (!canAsk[provider]) {
        notes.push(
          `${provider} not asked (missing ${provider === "prospeo" ? "live LinkedIn URL" : "name or domain"})`,
        );
        return;
      }
      if (!finders.allowance.take()) {
        notes.push(`email finder cap reached; ${provider} not asked`);
        return;
      }
      const r = await find();
      lookups.push(r);
      if (r.kind === "failed") notes.push(`${provider} unavailable (${r.reason})`);
    };
    if (finders.prospeo) {
      const cfg = finders.prospeo;
      await ask("prospeo", () => prospeoFindEmail(person, cfg, deps.ctx));
    }
    const secondOpinion = summary.emailStatus === "catch_all_manual_review";
    if (finders.hunter && (!lookups.some(usable) || secondOpinion)) {
      const cfg = finders.hunter;
      await ask("hunter", () => hunterFindEmail(person, cfg, deps.ctx));
    }
    for (const l of lookups) {
      if (l.kind !== "found" || rejectFinderEmail(l.email, lead) !== null) continue;
      // Prospeo checked the address itself; a Hunter address counts only if seen on public pages.
      if (l.provider === "prospeo" && l.verified)
        evidence.push({ email: l.email, source: "prospeo", url: null });
      if (l.provider === "hunter" && (l.publicSources ?? 0) > 0)
        evidence.push({ email: l.email, source: "hunter", url: null });
    }
  }

  // Published addresses behave like finder addresses for the tie-break and new candidates.
  const asLookups: FinderLookup[] = [
    ...evidence
      .filter((e) => e.source === "published" || e.source === "public_web")
      .map((e): FinderLookup => ({
        kind: "found",
        provider: e.source === "published" ? "website" : "public_web",
        email: e.email,
        verified: false,
        score: null,
        acceptAll: null,
        fromCache: true,
        publicSources: 1,
      })),
    ...lookups,
  ];
  const candidates = await s.repo.listCandidates(lead.id);

  // 3a. Catch-all: promote only with strong evidence.
  if (summary.emailStatus === "catch_all_manual_review") {
    const confirmed = confirmCatchAll(evidence);
    if (confirmed) {
      let chosen = candidates.find((c) => c.candidateEmail === confirmed.email);
      if (!chosen) {
        const source = evidence.some((e) => e.email === confirmed.email && e.source === "published")
          ? "website"
          : "public_web";
        await s.repo.upsertCandidates(lead.id, [
          {
            candidateEmail: confirmed.email,
            pattern: null,
            source,
            confidenceScore: 90,
            isRoleAddress: false,
          },
        ]);
        // A catch-all domain: the checker step marks it catch_all without spending credits.
        await verifyLeadEmails(lead, deps, { mode: "exhaustive" });
        chosen = (await s.repo.listCandidates(lead.id)).find(
          (c) => c.candidateEmail === confirmed.email,
        );
      }
      // Only a catch_all verdict may be promoted this way: an address a checker called
      // invalid or risky stays rejected whatever the evidence says.
      if (chosen?.verificationStatus === "catch_all" && !chosen.isRoleAddress) {
        await s.repo.selectCandidate(lead.id, chosen.id);
        const emailStatus: EmailStatus = "verified";
        return {
          ...summary,
          emailStatus,
          verifiedEmail: chosen.candidateEmail,
          selectedCandidateId: chosen.id,
          notes: [...summary.notes, ...notes, `catch-all address confirmed: ${confirmed.reason}`],
        };
      }
      if (chosen)
        notes.push(
          `catch-all evidence names an address a checker called ${chosen.verificationStatus}; not promoted`,
        );
    }
  }

  // 3b. Tie-break, new candidates, or a suggestion only.
  const resolution = resolveWithFinders(lead, summary.emailStatus, candidates, asLookups);
  switch (resolution.action) {
    case "tie_break": {
      const chosen = candidates.find((c) => c.candidateEmail === resolution.email);
      if (!chosen) return { ...summary, notes: [...summary.notes, ...notes] };
      await s.repo.selectCandidate(lead.id, chosen.id);
      const emailStatus: EmailStatus = "verified";
      return {
        ...summary,
        emailStatus,
        verifiedEmail: chosen.candidateEmail,
        selectedCandidateId: chosen.id,
        notes: [
          ...summary.notes.filter((n) => !n.includes("choose one manually")),
          ...notes,
          `several addresses verified safe; ${resolution.providers.join(" and ")} named this one`,
        ],
      };
    }
    case "add_candidates": {
      await s.repo.upsertCandidates(lead.id, finderCandidateDrafts(resolution.found));
      const again = await verifyLeadEmails(lead, deps, { mode: "exhaustive" });
      return {
        ...again,
        creditsUsed: summary.creditsUsed + again.creditsUsed,
        checked: summary.checked + again.checked,
        notes: [
          ...summary.notes,
          ...notes,
          `email finder added ${resolution.found.map((f) => f.provider).join(", ")} address`,
          ...again.notes,
        ],
      };
    }
    case "suggest":
    case "none":
      return { ...summary, notes: [...summary.notes, ...notes, resolution.note] };
  }
}
