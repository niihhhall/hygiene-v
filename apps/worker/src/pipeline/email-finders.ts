/**
 * Email finder step (MARKEYE-102): Prospeo, then Hunter, for a lead the guesses, the
 * checkers and Parallel could not settle. Decisions live in agents/email-finder.agent.ts.
 *
 * Credits: Hunter is asked only when Prospeo gave no usable answer, or as a second opinion
 * on a catch-all domain. Every lookup takes one unit of `finders.allowance`, so a run can
 * never spend more than EMAIL_FINDER_MAX_LOOKUPS.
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
import type { LeadRow } from "../db/schema";
import {
  hunterFindEmail,
  prospeoFindEmail,
  type FinderLookup,
  type FinderPerson,
} from "../services/email-finders.service";
import type { EmailFinders, HygieneServices } from "./services";

export async function runEmailFinders(
  s: HygieneServices,
  finders: EmailFinders,
  lead: LeadRow,
  summary: VerificationSummary,
  deps: VerificationDeps,
): Promise<VerificationSummary> {
  const li = await s.repo.latestLinkedInResult(lead.id);
  const person: FinderPerson = {
    firstName: lead.firstName,
    lastName: lead.lastName,
    domain: lead.emailDomain ?? lead.companyDomain,
    linkedinUrl:
      li?.status === "linkedin_live" ? (normalizeLinkedInUrl(lead.linkedinUrl)?.url ?? null) : null,
  };
  const lookups: FinderLookup[] = [];
  const notes: string[] = [];
  const usable = (l: FinderLookup) =>
    l.kind === "found" && rejectFinderEmail(l.email, lead) === null;
  const ask = async (
    provider: "prospeo" | "hunter",
    find: () => Promise<FinderLookup>,
  ): Promise<void> => {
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

  const candidates = await s.repo.listCandidates(lead.id);
  const resolution = resolveWithFinders(lead, summary.emailStatus, candidates, lookups);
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
