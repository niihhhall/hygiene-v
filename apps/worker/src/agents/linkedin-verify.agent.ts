/**
 * Daily LinkedIn check decisions (MARKEYE-152). Pure rules, no I/O: does a live profile
 * belong to the lead, what status follows from a Bright Data answer, and the Slack line.
 *
 * The match rule is the one the owner approved for the first 40 rows (MARKEYE-102): name
 * score at least 0.5 and the firm named in the current company or title, or in the About
 * text (founders often list another job as their current company).
 */
import type { LinkedInProfile, LinkedInStatus } from "@hygiene/shared";
import { companyMatch, nameScore } from "./founder-search.agent";

export const NAME_MATCH_MIN = 0.5;

export interface VerifyLeadView {
  fullName: string | null;
  companyName: string | null;
  companyDomain: string | null;
}

export type ProfileMatch = "match" | "name_mismatch" | "company_mismatch";

export function matchProfile(lead: VerifyLeadView, profile: LinkedInProfile): ProfileMatch {
  if (nameScore(lead.fullName, profile.fullName) < NAME_MATCH_MIN) return "name_mismatch";
  const top = companyMatch(
    lead.companyName,
    lead.companyDomain,
    `${profile.currentCompany ?? ""} ${profile.currentTitle ?? ""}`,
  );
  if (top) return "match";
  const about = profile.intentSignals
    .filter((s) => s.type === "about")
    .map((s) => s.text)
    .join(" ");
  return companyMatch(lead.companyName, lead.companyDomain, about) ? "match" : "company_mismatch";
}

/** Final outcome of one daily check, as the owner sees it. */
export type VerifyOutcome = "live" | "review" | "not_found" | "retry";

export interface VerifyDecision {
  outcome: VerifyOutcome;
  /** Status to store; null keeps `present_needs_existence_check` so the lead is retried. */
  status: LinkedInStatus | null;
  /** Short reason for notes, no personal data. */
  note: string | null;
}

/**
 * From a classified Bright Data answer to a stored status. A live profile that does not match
 * the lead is `linkedin_unknown` (never sent; the owner reviews it). A provider problem keeps
 * the lead unchecked for one more day; the second failure in a row stores `linkedin_unknown`
 * so one stuck lead can never block the queue.
 */
export function decideVerification(
  status: LinkedInStatus,
  match: ProfileMatch | null,
  failedBefore: boolean,
): VerifyDecision {
  if (status === "linkedin_live") {
    if (match === "match") return { outcome: "live", status: "linkedin_live", note: null };
    const why = match === "name_mismatch" ? "name" : "company";
    return {
      outcome: "review",
      status: "linkedin_unknown",
      note: `linkedin: profile opens but the ${why} does not match, owner review`,
    };
  }
  if (status === "linkedin_not_found")
    return { outcome: "not_found", status: "linkedin_not_found", note: null };
  if (!failedBefore) return { outcome: "retry", status: null, note: null };
  return {
    outcome: "review",
    status: status === "linkedin_error" ? "linkedin_error" : "linkedin_unknown",
    note: "linkedin: Bright Data could not read the profile twice, owner review",
  };
}

export interface VerifyCounts {
  checked: number;
  live: number;
  review: number;
  notFound: number;
  retry: number;
}

export function verifySummaryMessage(
  date: string,
  counts: VerifyCounts,
  reviewNames: readonly string[],
  live: boolean,
): string {
  const prefix = live ? "" : "[DRY RUN] ";
  if (counts.checked === 0) return `${prefix}LinkedIn check ${date}: no unchecked leads left.`;
  const parts = [
    `${String(counts.live)} live`,
    `${String(counts.review)} for your review`,
    `${String(counts.notFound)} not found`,
    ...(counts.retry ? [`${String(counts.retry)} retried tomorrow`] : []),
  ];
  const names = reviewNames.length ? ` Review in Airtable: ${reviewNames.join(", ")}.` : "";
  return `${prefix}LinkedIn check ${date}: ${String(counts.checked)} checked, ${parts.join(", ")}.${names}`;
}
