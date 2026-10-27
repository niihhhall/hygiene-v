/**
 * Email finder agent (MARKEYE-102): what Prospeo and Hunter results may do for a lead.
 * Pure logic, no I/O. Runs only after the guesses, the checkers and Parallel, for leads that
 * ended `no_valid_email`, `multiple_valid_manual_review` or `catch_all_manual_review`.
 *
 * Rules, so a campaign only goes to the right inbox:
 * - A finder address must be on the lead's email domain (or company domain when the email
 *   domain is unknown), start with the masked first initial, and not be a role address.
 * - no_valid_email: new finder addresses become `pending` candidates and go through the
 *   normal checkers. An address a checker already called invalid stays invalid.
 * - multiple_valid: a finder may pick one of the addresses the checkers called safe (a tie
 *   break). Two finders naming different safe addresses settle nothing.
 * - catch_all: the checkers cannot tell, so a finder address is only a suggestion for the
 *   reviewer. It is never promoted on its own (a verifier verdict is final).
 */
import { isRoleAddress, type EmailStatus } from "@hygiene/shared";
import type { EmailCandidateRow, LeadRow } from "../db/schema";
import type { FinderLookup, FinderProvider } from "../services/email-finders.service";
import { isPromotable } from "./email-verification.agent";

export type FoundLookup = Extract<FinderLookup, { kind: "found" }>;

export const FINDER_STATUSES: ReadonlySet<EmailStatus> = new Set([
  "no_valid_email",
  "multiple_valid_manual_review",
  "catch_all_manual_review",
]);

export type FinderResolution =
  | { action: "tie_break"; email: string; providers: FinderProvider[] }
  | { action: "add_candidates"; found: FoundLookup[] }
  | { action: "suggest"; email: string; note: string }
  | { action: "none"; note: string };

type LeadEmailFacts = Pick<
  LeadRow,
  "emailDomain" | "companyDomain" | "emailMasked" | "emailFirstInitial"
>;

/** Why a finder address cannot be used for this lead, or null when it can. */
export function rejectFinderEmail(email: string, lead: LeadEmailFacts): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1) return "not an email address";
  const domain = email.slice(at + 1);
  const allowed = lead.emailDomain ?? lead.companyDomain;
  if (!allowed || domain !== allowed) return "different domain";
  if (lead.emailMasked && lead.emailFirstInitial && !email.startsWith(lead.emailFirstInitial))
    return "does not start with the masked first initial";
  if (isRoleAddress(email)) return "role address";
  return null;
}

const describe = (f: FoundLookup) =>
  `${f.provider} ${f.verified ? "verified" : "unverified"}${f.score !== null ? `, score ${String(f.score)}` : ""}`;

export function resolveWithFinders(
  lead: LeadEmailFacts,
  emailStatus: EmailStatus,
  candidates: readonly Pick<
    EmailCandidateRow,
    "candidateEmail" | "verificationStatus" | "isRoleAddress"
  >[],
  lookups: readonly FinderLookup[],
): FinderResolution {
  const found = lookups.filter((l): l is FoundLookup => l.kind === "found");
  const usable = found.filter((f) => rejectFinderEmail(f.email, lead) === null);
  if (!usable.length) {
    const why = found.map((f) => `${f.provider}: ${rejectFinderEmail(f.email, lead) ?? "?"}`);
    return {
      action: "none",
      note: found.length
        ? `email finders gave no usable address (${why.join("; ")})`
        : "email finders found no address",
    };
  }

  if (emailStatus === "multiple_valid_manual_review") {
    const safe = new Set(
      candidates.filter((c) => isPromotable(c, lead)).map((c) => c.candidateEmail),
    );
    const picks = [...new Set(usable.map((f) => f.email).filter((e) => safe.has(e)))];
    if (picks.length === 1 && picks[0]) {
      const email = picks[0];
      return {
        action: "tie_break",
        email,
        providers: usable.filter((f) => f.email === email).map((f) => f.provider),
      };
    }
    return {
      action: "none",
      note: picks.length
        ? `email finders disagree between safe addresses (${picks.join(", ")})`
        : "email finders named none of the safe addresses",
    };
  }

  if (emailStatus === "catch_all_manual_review") {
    // Prefer the address most finders agree on, then a provider-verified one.
    const byEmail = new Map<string, FoundLookup[]>();
    for (const f of usable) byEmail.set(f.email, [...(byEmail.get(f.email) ?? []), f]);
    const [email, sources] = [...byEmail].sort(
      ([, a], [, b]) =>
        b.length - a.length ||
        Number(b.some((f) => f.verified)) - Number(a.some((f) => f.verified)),
    )[0] ?? ["", []];
    return {
      action: "suggest",
      email,
      note: `catch-all domain; email finder suggestion ${email} (${sources.map(describe).join("; ")}); not promoted`,
    };
  }

  // no_valid_email: only addresses no checker has already rejected.
  const known = new Map(candidates.map((c) => [c.candidateEmail, c.verificationStatus]));
  const fresh = usable.filter(
    (f, i) =>
      usable.findIndex((g) => g.email === f.email) === i &&
      !["invalid", "risky", "catch_all"].includes(known.get(f.email) ?? ""),
  );
  if (!fresh.length)
    return {
      action: "none",
      note: `email finder address was already checked and rejected (${usable.map((f) => f.email).join(", ")})`,
    };
  return { action: "add_candidates", found: fresh };
}

/** Pending candidate drafts for finder addresses (pattern null: not a name guess). */
export function finderCandidateDrafts(found: readonly FoundLookup[]) {
  return found.map((f) => ({
    candidateEmail: f.email,
    pattern: null,
    source: f.provider,
    confidenceScore: f.verified ? 80 : Math.min(70, f.score ?? 50),
    isRoleAddress: false,
  }));
}
