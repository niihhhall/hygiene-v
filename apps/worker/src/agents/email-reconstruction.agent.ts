/**
 * Email reconstruction agent (spec §6.3, MARKEYE-50). Pure: lead → candidate drafts.
 * Never verifies, never sends. Every candidate starts as `pending`.
 */
import {
  EMAIL_PATTERNS,
  isRoleAddress,
  type CandidateDraft,
  type EmailPattern,
} from "@hygiene/shared";

/**
 * Prior likelihood (0–100) of each pattern at small professional-services firms, used only
 * to order verification. Calibration (§6.4) replaces these with observed safe-rates.
 */
export const PATTERN_PRIOR: Readonly<Record<EmailPattern, number>> = {
  first: 80,
  "first.last": 70,
  flast: 65,
  firstlast: 50,
  first_last: 30,
  last: 25,
  lastfirst: 20,
};

/** The secondary (company) domain is less likely than the domain shown in the masked email. */
export const SECONDARY_DOMAIN_FACTOR = 0.6;
/** Confidence given to an address supplied in full by the source list. */
export const SUPPLIED_EMAIL_CONFIDENCE = 90;

export interface ReconstructionInput {
  firstName: string | null;
  lastName: string | null;
  emailRaw: string | null;
  emailMasked: boolean;
  emailDomain: string | null;
  emailFirstInitial: string | null;
  companyDomain: string | null;
}

export interface ReconstructionResult {
  candidates: CandidateDraft[];
  /** Why no (or few) candidates were produced — surfaced in notes. */
  warnings: string[];
}

/** "José-María O'Neil" → "josemariaoneil". Letters a–z only. */
export function asciiNamePart(value: string | null): string | null {
  if (!value) return null;
  const v = value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  return v === "" ? null : v;
}

export function buildLocalPart(
  pattern: EmailPattern,
  first: string,
  last: string | null,
): string | null {
  switch (pattern) {
    case "first":
      return first;
    case "firstlast":
      return last && first + last;
    case "first.last":
      return last && `${first}.${last}`;
    case "flast":
      return last && first.charAt(0) + last;
    case "first_last":
      return last && `${first}_${last}`;
    case "lastfirst":
      return last && last + first;
    case "last":
      return last;
  }
}

export function reconstructEmails(input: ReconstructionInput): ReconstructionResult {
  const warnings: string[] = [];

  // A full address from the source list is the only candidate; it still needs verification.
  if (input.emailRaw && !input.emailMasked) {
    const email = input.emailRaw.toLowerCase();
    return {
      candidates: [
        {
          candidateEmail: email,
          pattern: null,
          source: "manual",
          confidenceScore: SUPPLIED_EMAIL_CONFIDENCE,
          isRoleAddress: isRoleAddress(email),
        },
      ],
      warnings: isRoleAddress(email)
        ? ["supplied email is a generic role address; it will not be promoted"]
        : [],
    };
  }

  const first = asciiNamePart(input.firstName);
  const last = asciiNamePart(input.lastName);
  if (!first)
    return {
      candidates: [],
      warnings: ["no usable first name; cannot generate pattern candidates"],
    };
  if (!last) warnings.push("no last name, so only the first-name pattern can be generated");

  const domains: { domain: string; factor: number }[] = [];
  if (input.emailDomain) domains.push({ domain: input.emailDomain, factor: 1 });
  if (input.companyDomain && input.companyDomain !== input.emailDomain) {
    domains.push({
      domain: input.companyDomain,
      factor: input.emailDomain ? SECONDARY_DOMAIN_FACTOR : 1,
    });
  }
  if (!domains.length)
    return { candidates: [], warnings: [...warnings, "no email or company domain"] };

  const initial = input.emailFirstInitial?.toLowerCase() ?? null;
  const byEmail = new Map<string, CandidateDraft>();
  let filteredByInitial = 0;

  for (const { domain, factor } of domains) {
    for (const pattern of EMAIL_PATTERNS) {
      const local = buildLocalPart(pattern, first, last);
      if (!local) continue;
      if (initial && !local.startsWith(initial)) {
        filteredByInitial++;
        continue;
      }
      const email = `${local}@${domain}`;
      const draft: CandidateDraft = {
        candidateEmail: email,
        pattern,
        source: "pattern",
        confidenceScore: Math.round(PATTERN_PRIOR[pattern] * factor),
        isRoleAddress: isRoleAddress(email),
      };
      // Different patterns can produce the same address (e.g. first === last); keep the likeliest.
      const prev = byEmail.get(email);
      if (!prev || prev.confidenceScore < draft.confidenceScore) byEmail.set(email, draft);
    }
  }

  const candidates = [...byEmail.values()].sort(
    (a, b) =>
      b.confidenceScore - a.confidenceScore || a.candidateEmail.localeCompare(b.candidateEmail),
  );
  if (!candidates.length && filteredByInitial > 0) {
    warnings.push(`masked initial "${initial ?? ""}" matches neither the first nor the last name`);
  }
  return { candidates, warnings };
}
