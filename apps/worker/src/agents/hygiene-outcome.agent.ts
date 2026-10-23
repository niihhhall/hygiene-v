/**
 * Hygiene outcome (spec §6.5, MARKEYE-56). Phase 1 decides `next_action` from hygiene
 * results only — no ICP score. Rules are evaluated in order; the first match wins, and the
 * matching rule is returned so every decision is explainable.
 */
import type { EmailStatus, LinkedInStatus, NextAction, VerificationStatus } from "@hygiene/shared";

export interface HygieneOutcomeInput {
  campaignStatus: string | null;
  linkedinStatus: LinkedInStatus;
  emailStatus: EmailStatus;
  candidateStatuses: readonly VerificationStatus[];
}

export interface HygieneOutcome {
  nextAction: NextAction;
  rule: string;
}

export function decideNextAction(input: HygieneOutcomeInput): HygieneOutcome {
  const { campaignStatus, linkedinStatus, emailStatus, candidateStatuses } = input;
  const inconclusive = candidateStatuses.some((s) => s === "risky" || s === "unknown");

  if (campaignStatus === "not_interested")
    return { nextAction: "exclude", rule: "prior reply: not interested" };

  if (emailStatus === "multiple_valid_manual_review")
    return { nextAction: "manual_review", rule: "more than one verified address" };
  if (emailStatus === "catch_all_manual_review")
    return { nextAction: "manual_review", rule: "catch-all domain; address cannot be confirmed" };
  if (campaignStatus === "email_changed")
    return { nextAction: "manual_review", rule: "prior campaign reported the email changed" };
  if (linkedinStatus === "linkedin_not_found")
    return { nextAction: "manual_review", rule: "LinkedIn profile not found" };

  if (emailStatus === "no_valid_email" && !inconclusive)
    return { nextAction: "no_valid_email", rule: "no candidate verified" };

  if (emailStatus === "verification_deferred")
    return {
      nextAction: "needs_enrichment",
      rule: "verification deferred (budget or providers unavailable)",
    };
  if (emailStatus === "no_valid_email")
    return { nextAction: "needs_enrichment", rule: "only risky or unknown results" };
  if (linkedinStatus === "linkedin_unknown")
    return { nextAction: "needs_enrichment", rule: "LinkedIn existence unknown" };

  if (emailStatus === "verified" && linkedinStatus === "linkedin_live")
    return { nextAction: "ready_for_phase_2", rule: "verified email and live LinkedIn" };

  return { nextAction: "manual_review", rule: "incomplete hygiene result" };
}
